import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { rootCertificates } from "node:tls";
import { z } from "zod";
import type { ErrorReport } from "../../src/execution/application/error-report.ts";
import type { TaskContext } from "../../src/execution/application/generic-contracts.ts";
import { defineContract, defineQuery } from "../../src/execution/application/query-definition.ts";
import { executeSsr } from "../../src/execution/application/ssr.ts";
import {
  PostgresSource,
  type PostgresSourceOptions,
} from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { createPqe, type PqeOptions } from "../../src/execution/presentation/node/create-pqe.ts";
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

// A fixture; real verification has its own suite.
const identity: PqeOptions["identity"] = {
  sources: [],
  maxBusinessCalls: 0,
  resolve: async () => ({
    tenantId: "tenant-1",
    principalId: null,
    authScopeVersion: "v1",
    context: null,
  }),
};
const memoryBytes = 64 * 1024 * 1024;
/** Only what a host has to say. `port` and `servername` are here because the test uses loopback. */
async function neededSettings(profile: "pg17" | "pg18", id: string) {
  const { serverId, host, port, servername, database, user, password, ca, expectedMajor } =
    await sourceConfig(profile, id);
  const address = { host, port, servername, database, user, password, ca };
  return { id, serverId, expectedMajor, ...address, rlsRelations: ["catalog.products"] };
}

for (const profile of ["pg17", "pg18"] as const) {
  void test(`${profile}: wrong SQL and a wrong row schema reach the host with their reason`, async (t) => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const config = await neededSettings(profile, "catalog");
    const reports: ErrorReport[] = [];
    const pqe = await createPqe({
      queries: [query],
      sources: (host) => [new PostgresSource(config, variants, host)],
      identity,
      memoryBytes,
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

  void test(`${profile}: a refused startup names the wrong setting`, async () => {
    await guardProfile(profile);
    const config = await neededSettings(profile, "catalog");
    const wrong: readonly (readonly [Partial<PostgresSourceOptions>, RegExp])[] = [
      [{ password: randomBytes(16).toString("hex") }, /^SQLSTATE 28P01: password authentication/u],
      [{ database: "pqe_absent" }, /^SQLSTATE (?:3D000|28000): .*pqe_absent/u],
      [{ serverId: randomUUID() }, /^POSTGRES_IDENTITY_OR_ROLE_GUARD: serverId$/u],
      [
        { expectedMajor: profile === "pg17" ? 18 : 17 },
        /^POSTGRES_IDENTITY_OR_ROLE_GUARD: expectedMajor$/u,
      ],
      [{ rlsRelations: ["pqe_meta.identity"] }, /^POSTGRES_FORCE_RLS_GUARD: one of pqe_meta/u],
      [{ servername: "other.invalid" }, /^ERR_TLS_CERT_ALTNAME_INVALID$/u],
      [{ ca: rootCertificates[0] ?? "" }, /^[A-Z_]*(?:CERT|SIGNATURE)[A-Z_]*$/u],
      // Port 1 of loopback has no listener.
      [{ port: 1 }, /^ECONNREFUSED$/u],
    ];
    for (const [setting, reason] of wrong) {
      const start = createPqe({
        queries: [query],
        sources: (host) => [new PostgresSource({ ...config, ...setting }, variants, host)],
        identity,
        memoryBytes,
      });
      await assert.rejects(start, (error) => {
        assert.ok(error instanceof Error && error.cause instanceof Error);
        assert.equal(error.message, "POSTGRES_STARTUP_UNCONFIRMED");
        assert.match(error.cause.message, reason, Object.keys(setting).join());
        return true;
      });
    }
  });

  void test(`${profile}: statements that run out of time open the breaker of a weak source`, async (t) => {
    await guardProfile(profile);
    const weakContract = defineContract({
      id: "weak.v1",
      mode: "card",
      input: z.strictObject({}),
      base: z.strictObject({ id: z.string() }),
      groups: { slow: cell },
    });
    const weakQuery = defineQuery({
      contract: weakContract,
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
        slow: {
          source: "weak",
          timeoutMs: 300,
          async load({ ids }, context) {
            await context.call("weak", { variant: "slow", parameters: [] }, z.array(z.unknown()));
            return ids.map((id) => ({
              id,
              result: { status: "ready" as const, value: { count: 1 } },
            }));
          },
        },
      },
    });
    const catalog = await neededSettings(profile, "catalog");
    const weak = await neededSettings(profile, "weak");
    const slow = variant("slow", "SELECT 1 AS value FROM pg_sleep(5)");
    const breaker = { samples: 2, failureRatio: 0.5, cooldownMs: 60_000 };
    const pqe = await createPqe({
      queries: [weakQuery],
      sources: (host) => [
        new PostgresSource(catalog, variants, host),
        new PostgresSource({ ...weak, profile: "scarce", breaker }, [slow], host),
      ],
      identity,
      memoryBytes,
    });
    t.after(() => pqe.close());
    const seen: unknown[] = [];
    for (let index = 0; index < 3; index++) {
      const snapshot = await executeSsr(pqe.engine, weakContract, ["slow"], {
        requestId: `weak-${String(index)}`,
        readRequest: async () => ({
          protocolVersion: 1,
          query: weakContract.id,
          input: {},
          defer: ["slow"],
        }),
      });
      seen.push(snapshot.patches[0]?.items[0]?.result);
    }
    assert.deepEqual(seen, [
      { status: "error", code: "GROUP_TIMEOUT" },
      { status: "error", code: "GROUP_TIMEOUT" },
      { status: "skipped", reason: "circuit_open" },
    ]);
    assert.equal(pqe.ready, true);
  });
}
