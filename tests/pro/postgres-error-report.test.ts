import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ErrorReport } from "../../src/execution/application/error-report.ts";
import type { TaskContext } from "../../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../../src/execution/application/physical-operations.ts";
import { defineContract, defineQuery } from "../../src/execution/application/query-definition.ts";
import { executeSsr } from "../../src/execution/application/ssr.ts";
import {
  PostgresSource,
  type SqlVariant,
} from "../../src/execution/infrastructure/postgres/source.ts";
import { createPqe } from "../../src/execution/presentation/node/create-pqe.ts";
import { sourceConfig } from "./config.ts";
import { guardProfile, qualificationSet } from "./profiles.mjs";

const variant = (id: string, text: string): SqlVariant => ({
  id,
  text,
  parameters: z.tuple([]),
  row: z.strictObject({ value: z.literal(1) }),
  maxRows: 1,
  maxBytes: 64,
});
const variants = [
  variant("good", "SELECT 1 AS value"),
  variant("wrong_column", "SELECT prise AS value FROM catalog.products"),
  variant("wrong_row", "SELECT 2 AS value"),
];
const cell = z.strictObject({ count: z.number() });
const contract = defineContract({
  id: "errors.v1",
  mode: "card",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string() }),
  groups: { good: cell, wrong_column: cell, wrong_row: cell },
});
const group = (name: string) => ({
  source: "catalog",
  async load({ ids }: { readonly ids: readonly string[] }, context: TaskContext<null>) {
    await context.call("catalog", { variant: name, parameters: [] }, z.array(z.unknown()));
    return ids.map((id) => ({ id, result: { status: "ready" as const, value: { count: 1 } } }));
  },
});
const query = defineQuery({
  contract,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
  root: {
    source: "catalog",
    async load(_input, context) {
      await context.call("catalog", { variant: "good", parameters: [] }, z.array(z.unknown()));
      return { items: [{ id: "item" }], pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: {
    good: group("good"),
    wrong_column: group("wrong_column"),
    wrong_row: group("wrong_row"),
  },
});

for (const profile of ["pg17", "pg18"] as const) {
  void test(`${profile}: wrong SQL and a wrong row schema reach the host with their reason`, async (t) => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const config = {
      ...(await sourceConfig(profile, "catalog", randomUUID())),
      rlsRelations: ["catalog.products"],
    };
    const reports: ErrorReport[] = [];
    const pqe = await createPqe({
      queries: [query],
      sources: ({ authority, clock, generation }) => [
        new PostgresSource(
          { ...config, generation },
          variants,
          new PhysicalOperations(authority, clock, generation),
        ),
      ],
      // A fixture; real verification has its own suite.
      identity: {
        sources: [],
        maxBusinessCalls: 0,
        resolve: async () => ({
          tenantId: "tenant-1",
          principalId: null,
          authScopeVersion: "v1",
          context: null,
        }),
      },
      memoryBytes: 64 * 1024 * 1024,
      onError: (report) => {
        reports.push(report);
      },
    });
    t.after(() => pqe.close());
    const names = ["good", "wrong_column", "wrong_row"] as const;
    const snapshot = await executeSsr(pqe.engine, contract, names, {
      requestId: "errors-1",
      readRequest: async () => ({
        protocolVersion: 1,
        query: contract.id,
        input: {},
        defer: names,
      }),
    });
    const results = snapshot.patches.map(({ group: name, items }) => [name, items[0]?.result]);
    assert.deepEqual(Object.fromEntries(results), {
      good: { status: "ready", value: { count: 1 } },
      wrong_column: { status: "error", code: "UPSTREAM_ERROR" },
      wrong_row: { status: "error", code: "INVALID_RESULT" },
    });
    const reasons = new Map<string | null, string>();
    for (const { error, group: name, requestId, stage } of reports) {
      assert.deepEqual([requestId, stage], ["errors-1", "group"]);
      assert.ok(error instanceof Error && error.cause instanceof Error);
      reasons.set(name, error.cause.message);
    }
    assert.equal(reasons.get("wrong_column"), 'SQLSTATE 42703: column "prise" does not exist');
    assert.match(reasons.get("wrong_row") ?? "", /"value"/u);
    assert.equal(reports.length, 2);
    assert.equal(pqe.ready, true);
  });
}
