import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import type {
  GroupDefinition,
  RuntimeQuery,
} from "../src/execution/application/generic-contracts.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import { QueryRejection } from "../src/execution/application/query-rejection.ts";
import {
  limitsForMode,
  policyForMode,
  queryModes,
  restForMode,
  type QueryMode,
} from "../src/execution/domain/query-modes.ts";
import {
  referenceLimits,
  referencePolicy,
  streamedTogether,
  validatePublicationBudget,
  type ExecutionPolicy,
  type QueryLimits,
} from "../src/execution/domain/query-model.ts";
import { executionMemoryAllowance } from "../src/execution/application/memory-plan.ts";

const modes: readonly QueryMode[] = ["page", "card", "enrich", "search", "patient"];
const cell = z.strictObject({ text: z.string() });
const names = ["a", "b", "c", "d"] as const;
const groupsOf = <T>(count: number, value: (name: string) => T): Record<string, T> =>
  Object.fromEntries(names.slice(0, count).map((name) => [name, value(name)]));
interface Case {
  readonly mode?: QueryMode;
  readonly limits?: Partial<QueryLimits>;
  readonly policy?: Partial<ExecutionPolicy>;
  readonly groups?: number;
  readonly root?: boolean;
}
function contractOf({ mode, limits, groups = 4 }: Case) {
  const fields = {
    id: "modes.v1",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: groupsOf(groups, () => cell),
  };
  return mode === undefined
    ? defineContract({ ...fields, limits: { ...referenceLimits, ...limits } })
    : defineContract({ ...fields, mode, ...(limits ? { limits } : {}) });
}
function define(options: Case): RuntimeQuery {
  const { policy, groups = 4, root = true } = options;
  return defineQuery({
    contract: contractOf(options),
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorize: async () => null,
    ...(policy ? { policy } : {}),
    ...(root
      ? {
          root: {
            source: "data",
            load: async () => ({ items: [], pageInfo: { endCursor: null, hasNextPage: false } }),
          },
        }
      : { enrichment: true as const }),
    groups: groupsOf(groups, () => ({ source: "data", load: async () => [] })),
  });
}
const together = (query: RuntimeQuery) =>
  streamedTogether(query.contract.limits, query.policy, Object.keys(query.groups).length);

void test("each mode sets the sizes, the parallel groups and the deadlines of its screen", () => {
  const shapes = modes.map((mode) => {
    const { limits } = contractOf({ mode });
    const { policy } = define({ mode, root: mode !== "enrich" });
    return [
      mode,
      limits.maxPageSize,
      limits.maxBaseItemBytes,
      limits.maxGroupValueBytes,
      policy.maxConcurrentGroups,
      policy.requiredDeadlineMs,
      policy.maxDurationMs,
    ];
  });

  assert.deepEqual(shapes, [
    ["page", 18, 1024, 768, 2, 800, 1500],
    ["card", 1, 8192, 24576, 4, 800, 1500],
    ["enrich", 50, 1024, 768, 2, 800, 1500],
    ["search", 10, 1024, 768, 2, 800, 1500],
    ["patient", 1, 8192, 24576, 4, 800, 20_000],
  ]);
  assert.deepEqual(modes.map(restForMode), [0, 0, 0, 300, 0]);
  assert.equal(restForMode(undefined), 0);
  assert.ok(
    Object.isFrozen(queryModes) && modes.every((mode) => Object.isFrozen(queryModes[mode])),
  );
});

void test("the byte budgets of a mode hold its largest answer and follow every change", () => {
  for (const mode of modes) {
    for (const groups of [0, 1, 4]) {
      const limits = limitsForMode(mode, groups);
      assert.doesNotThrow(() => {
        validatePublicationBudget(limits, groups);
      }, `${mode} with ${groups} groups`);
      assert.equal(limits.maxGroups, groups);
    }
  }
  const larger = contractOf({ mode: "page", limits: { maxPageSize: 24, maxGroupValueBytes: 900 } });
  assert.equal(larger.limits.maxPageSize, 24);
  assert.equal(larger.limits.maxGroupValueBytes, 900);
  assert.ok(larger.limits.maxEventBytes > limitsForMode("page", 4).maxEventBytes);
  // One byte budget less than the calculated one no longer holds the answer.
  for (const field of ["maxEventBytes", "maxResponseBytes", "maxMaterializedBytes"] as const) {
    const limits = { ...larger.limits, [field]: larger.limits[field] - 1 };
    assert.throws(
      () => {
        validatePublicationBudget(limits, 4);
      },
      /INSUFFICIENT_PUBLICATION_BUDGET/u,
      field,
    );
  }
});

void test("a mode reserves less memory than the reference limits for the same screen", () => {
  const charge = (limits: Readonly<QueryLimits>, rows: number) =>
    executionMemoryAllowance(limits, rows, 4, false, 4);
  const page = limitsForMode("page", 4);
  const card = limitsForMode("card", 4);

  assert.ok(charge(page, 18) < charge(referenceLimits, 18));
  assert.ok(charge(card, 1) < charge(referenceLimits, 1) / 2);
});

void test("a mode accepts only known fields inside the bounds of the raw limits", () => {
  const limits = (changes: object) => () => limitsForMode("card", 4, changes);

  assert.throws(limits({ maxPagesize: 5 }), /unrecognized_keys/u);
  assert.throws(limits({ maxPageSize: 51 }), /maxPageSize/u);
  assert.throws(limits({ maxGroupValueBytes: 65536 }), /maxEventBytes/u);
  assert.throws(limits({ maxEventBytes: 9000 }), /Insufficient event/u);
  assert.throws(() => policyForMode("page", { requiredDeadlineMs: 2000 }), /deadline ordering/u);
  assert.throws(() => policyForMode("page", { maxConcurrentGroups: 5 }), /maxConcurrentGroups/u);
  for (const unknown of ["fast", "constructor", "__proto__"]) {
    assert.throws(() => limitsForMode(unknown as QueryMode, 1), /UNKNOWN_QUERY_MODE/u);
    assert.throws(() => policyForMode(unknown as QueryMode), /UNKNOWN_QUERY_MODE/u);
  }
});

void test("a contract without a mode keeps the reference limits and states all of them", () => {
  const plain = contractOf({});
  assert.deepEqual(plain.limits, referenceLimits);
  assert.equal(Object.hasOwn(plain, "mode"), false);
  assert.deepEqual(define({}).policy, referencePolicy);

  const partial = {
    id: "modes.v1",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: {},
    limits: { maxPageSize: 5 } as QueryLimits,
  };
  assert.throws(() => defineContract(partial), /maxEventBytes/u);
});

void test("a contract with a mode survives a second definition unchanged", () => {
  const first = contractOf({ mode: "card", limits: { maxGroupValueBytes: 20000 } });
  assert.deepEqual(defineContract(first).limits, first.limits);
  assert.equal(defineContract(first).mode, "card");
  assert.equal(define({ mode: "card" }).contract.mode, "card");
});

void test("defineQuery derives the repeated fields from the contract and the policy", () => {
  const query = define({ mode: "page", policy: { requiredDeadlineMs: 900 } });

  assert.deepEqual(query.policy, { ...referencePolicy, extraGroups: 2, requiredDeadlineMs: 900 });
  assert.deepEqual(query.root, { source: "data", timeoutMs: 900 });
  assert.deepEqual(query.groups.a, { source: "data", timeoutMs: 600, maxBatchSize: 18 });
  assert.equal(define({ mode: "patient" }).groups.a?.timeoutMs, 19_200);
  assert.deepEqual(query.authorizationSources, []);
  assert.equal(query.authorizationMaxBusinessCalls, 0);
});

void test("written fields win over the derived ones and are still checked", () => {
  const group: GroupDefinition<object, { readonly id: string }, { text: string }, null, null> = {
    source: "data",
    timeoutMs: 300,
    maxBatchSize: 50,
    maxBusinessCalls: 1,
    load: async () => [],
  };
  const page = { items: [], pageInfo: { endCursor: null, hasNextPage: false } };
  const base = {
    contract: contractOf({ mode: "page", groups: 1 }),
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorize: async () => null,
    root: { source: "data", timeoutMs: 100, load: async () => page },
    groups: { a: group },
  };
  const written = defineQuery({ ...base, authorizationSources: ["rights"] });
  assert.equal(written.root?.timeoutMs, 100);
  assert.deepEqual(written.groups.a, { source: "data", timeoutMs: 300, maxBatchSize: 50 });
  // A named authorization source implies the one call that it is allowed.
  assert.equal(written.authorizationMaxBusinessCalls, 1);

  assert.throws(
    () => defineQuery({ ...base, authorizationSources: ["r"], authorizationMaxBusinessCalls: 0 }),
    /INVALID_AUTHORIZATION_SOURCES/u,
  );
  assert.throws(
    () => defineQuery({ ...base, root: { ...base.root, timeoutMs: 801 } }),
    /INVALID_CALL_OR_DEADLINE_POLICY/u,
  );
  assert.throws(
    () => defineQuery({ ...base, groups: { a: { ...group, maxBatchSize: 17 } } }),
    /INVALID_GROUP_DEFINITION/u,
  );
  // With equal deadlines nothing remains for the groups, so their time must be written.
  assert.throws(
    () => define({ mode: "page", policy: { requiredDeadlineMs: 1500 } }),
    /INVALID_GROUP_DEFINITION/u,
  );
});

void test("the page size defaults to the largest page of the contract", async () => {
  const query = define({ mode: "page", limits: { maxPageSize: 12 } });
  const identity = { tenantId: "t", principalId: "p", authScopeVersion: "1", context: null };
  const controller = new AbortController();
  const context = {
    requestId: "r",
    operationId: "o",
    tenantId: "t",
    kind: "authorization" as const,
    signal: controller.signal,
    deadlineAtMs: 1,
    clock: { now: () => 0, schedule: () => () => undefined },
    remainingMs: () => 1,
    throwIfExpired: () => undefined,
    identity,
    authorized: null,
    call: () => Promise.reject(new Error("unused")),
  };
  assert.equal((await query.prepare({}, [], identity, context)).pageSize, 12);
});

void test("a mode refuses groups that the event buffer cannot hold together", () => {
  const accepted: readonly Case[] = [
    { mode: "page" },
    { mode: "card" },
    { mode: "page", limits: { maxPageSize: 49 } },
    { mode: "page", limits: { maxPageSize: 50 }, groups: 1 },
    { mode: "page", limits: { maxPageSize: 50 }, policy: { maxConcurrentGroups: 1 } },
    { mode: "page", limits: { maxPageSize: 50, maxGroupValueBytes: 700 } },
    { mode: "card", limits: { maxGroupValueBytes: 32768 }, groups: 3 },
    { mode: "enrich", root: false },
    { mode: "search" },
    { mode: "patient" },
  ];
  for (const options of accepted) {
    const query = define(options);
    const wanted = Math.min(Object.keys(query.groups).length, query.policy.maxConcurrentGroups);
    if (query.root) {
      assert.equal(together(query), wanted, JSON.stringify(options));
    }
  }
  const refused: readonly Case[] = [
    { mode: "page", limits: { maxPageSize: 50 } },
    { mode: "page", limits: { maxPageSize: 50 }, groups: 2 },
    { mode: "card", limits: { maxGroupValueBytes: 32768 } },
    { mode: "page", limits: { maxBufferedBytes: 40000 } },
  ];
  for (const options of refused) {
    assert.throws(() => define(options), /GROUPS_CANNOT_RUN_TOGETHER/u, JSON.stringify(options));
  }
  // The raw limits state the same combination and are accepted as before.
  assert.equal(together(define({ groups: 4 })), 1);
});

void test("only an enrichment query may leave out the root", async () => {
  const query = define({ mode: "enrich", root: false });
  assert.equal(query.enrichment, true);
  assert.equal(Object.hasOwn(query, "root"), false);
  await assert.rejects(
    async () => {
      // The loader refuses before it reads its context.
      await query.loadRoot({}, undefined as never);
    },
    (error) => error instanceof QueryRejection && error.code === "QUERY_NOT_FOUND",
  );

  assert.throws(
    () =>
      defineQuery({
        contract: contractOf({ mode: "enrich", groups: 0 }),
        identityContext: z.null(),
        authorizationOutput: z.null(),
        authorize: async () => null,
        groups: {},
      }),
    /MISSING_ROOT_DEFINITION/u,
  );
});
