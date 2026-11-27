import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import { referenceLimits, referencePolicy } from "../src/execution/domain/query-model.ts";

function definition(id = "independent.records.v1") {
  const authorizationSources: string[] = [];
  return {
    contract: defineContract({
      id,
      input: z.strictObject({ limit: z.number().int().min(1).max(50) }),
      base: z.strictObject({ id: z.string(), description: z.string() }),
      groups: { annotations: z.strictObject({ text: z.string() }) },
    }),
    policy: { ...referencePolicy },
    identityContext: z.strictObject({ team: z.string() }),
    authorizationOutput: z.strictObject({ board: z.string() }),
    authorizationSources,
    authorizationMaxBusinessCalls: 0 as const,
    async authorize() {
      return { board: "private-board" };
    },
    pageSize: (input: { readonly limit: number }) => input.limit,
    root: {
      source: "records",
      timeoutMs: 700,
      maxBusinessCalls: 1 as const,
      async load() {
        return {
          items: [{ id: "record:not-a-uuid", description: "Independent record schema" }],
          pageInfo: { endCursor: null, hasNextPage: false },
        };
      },
    },
    groups: {
      annotations: {
        source: "notes",
        timeoutMs: 900,
        maxBatchSize: 50,
        maxBusinessCalls: 1 as const,
        async load() {
          return [];
        },
      },
    },
  };
}

void test("registered definitions snapshot mutable configuration and expose only frozen public contract fields", () => {
  const input = definition();
  const query = defineQuery(input);
  input.root.source = "changed-records";
  input.root.timeoutMs = 1;
  input.groups.annotations.source = "changed-notes";
  input.groups.annotations.timeoutMs = 1;
  input.policy.requiredDeadlineMs = 1;
  input.authorizationSources.push("changed-auth");

  assert.deepEqual(query.root, { source: "records", timeoutMs: 700 });
  assert.deepEqual(query.groups.annotations, {
    source: "notes",
    timeoutMs: 900,
    maxBatchSize: 50,
  });
  assert.equal(query.policy.requiredDeadlineMs, referencePolicy.requiredDeadlineMs);
  assert.deepEqual(query.authorizationSources, []);
  for (const value of [
    query,
    query.root,
    query.groups,
    query.groups.annotations,
    query.policy,
    query.authorizationSources,
    query.contract,
    query.contract.groups,
    query.contract.limits,
  ]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.deepEqual(Object.keys(query.contract).sort(), ["base", "groups", "id", "input", "limits"]);
  assert.equal("authorize" in query.contract, false);
  assert.equal("source" in query.contract, false);
  assert.equal("authorizationOutput" in query.contract, false);
});

void test("registry rejects empty, oversized and duplicate definitions while detached enumeration cannot mutate it", () => {
  const query = defineQuery(definition());
  assert.throws(() => new QueryRegistry([]), /INVALID_QUERY_REGISTRY_SIZE/u);
  assert.throws(() => new QueryRegistry([query, query]), /DUPLICATE_QUERY_ID/u);
  const distinct = Array.from({ length: 65 }, (_, index) =>
    defineQuery(definition(`independent.records.${index}`)),
  );
  assert.throws(() => new QueryRegistry(distinct), /INVALID_QUERY_REGISTRY_SIZE/u);
  const registry = new QueryRegistry([query]);
  assert.equal(Reflect.deleteProperty(registry.values(), "0"), true);
  assert.equal(registry.get(query.id), query);
  assert.equal(registry.values().length, 1);
  assert.throws(() => registry.get("unregistered.query"), /QUERY_NOT_FOUND/u);
});

void test("registration rejects invalid deadlines, authorization declarations and business call counts before I/O", () => {
  for (const timeoutMs of [0, -1, 700.5, Number.NaN, Number.POSITIVE_INFINITY, 801]) {
    const input = definition();
    input.root.timeoutMs = timeoutMs;
    assert.throws(() => defineQuery(input), /INVALID_CALL_OR_DEADLINE_POLICY/u);
  }
  const inconsistentAuthorization = definition();
  inconsistentAuthorization.authorizationSources.push("membership");
  assert.throws(() => defineQuery(inconsistentAuthorization), /INVALID_AUTHORIZATION_SOURCES/u);
  const duplicateAuthorization = definition();
  assert.equal(Reflect.set(duplicateAuthorization, "authorizationMaxBusinessCalls", 1), true);
  duplicateAuthorization.authorizationSources.push("membership", "membership");
  assert.throws(() => defineQuery(duplicateAuthorization), /INVALID_AUTHORIZATION_SOURCES/u);
  for (const target of ["root", "group"] as const) {
    const input = definition();
    const loader = target === "root" ? input.root : input.groups.annotations;
    assert.equal(Reflect.set(loader, "maxBusinessCalls", 2), true);
    assert.throws(() => defineQuery(input));
  }
});

void test("registration rejects missing or extra groups and insufficient batch or publication budgets", () => {
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1501]) {
    const input = definition();
    input.groups.annotations.timeoutMs = timeoutMs;
    assert.throws(() => defineQuery(input), /INVALID_GROUP_DEFINITION/u);
  }
  const undersizedBatch = definition();
  undersizedBatch.groups.annotations.maxBatchSize = 49;
  assert.throws(() => defineQuery(undersizedBatch), /INVALID_GROUP_DEFINITION/u);
  const missing = definition();
  assert.equal(Reflect.deleteProperty(missing.groups, "annotations"), true);
  assert.throws(() => defineQuery(missing), /MISSING_GROUP_DEFINITION/u);
  const extra = definition();
  assert.equal(Reflect.set(extra.groups, "unregistered", extra.groups.annotations), true);
  assert.throws(() => defineQuery(extra), /INVALID_GROUP_DEFINITION/u);
  const input = definition();
  assert.throws(
    () =>
      defineContract({
        ...input.contract,
        limits: { ...referenceLimits, maxEventBytes: 16000 },
      }),
    /INSUFFICIENT_PUBLICATION_BUDGET/u,
  );
});

void test("public registration forbids prototype group names and a fifth independent group", () => {
  const input = definition();
  for (const name of ["constructor", "prototype", "__proto__", "Uppercase", "group-name"]) {
    assert.throws(() => defineContract({ ...input.contract, groups: { [name]: z.string() } }));
  }
  assert.throws(
    () =>
      defineContract({
        ...input.contract,
        groups: { a: z.string(), b: z.string(), c: z.string(), d: z.string(), e: z.string() },
      }),
    /TOO_MANY_GROUPS/u,
  );
  const rootOnly = defineContract({ ...input.contract, groups: {} });
  assert.deepEqual(Object.keys(rootOnly.groups), []);
});
