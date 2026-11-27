import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { PostgresCoordinationStore } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresProviderStore } from "../src/reference-provider/infrastructure/postgres-store.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { postgresDurabilityIsValid } from "../src/shared/infrastructure/postgres-durability.ts";

const serverId = "22222222-2222-4222-8222-222222222222";
const generation = "11111111-1111-4111-8111-111111111111";
const safeSettings = { fsync: "on", fullPageWrites: "on", synchronousCommit: "on" };

type StoreKind = "control" | "provider";

async function fixture(
  t: TestContext,
  kind: StoreKind,
  settings: Readonly<Record<string, unknown>>,
) {
  const options: (string | undefined)[] = [];
  const calls: string[] = [];
  let releases = 0;
  const client = Object.assign(new BoundedPostgresClient(), {
    release() {
      releases++;
    },
  });
  t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
    options.push(this.options.options);
    return client;
  });
  const rows = (values: readonly Record<string, unknown>[]) => ({
    rows: values,
    command: "SELECT",
    rowCount: values.length,
    fields: [],
    oid: 0,
  });
  t.mock.method(client, "query", async (input: unknown) => {
    if (typeof input === "string") {
      assert.ok(input.startsWith("SELECT current_database()"));
      assert.ok(input.includes("current_setting('fsync')"));
      assert.ok(input.includes("current_setting('full_page_writes')"));
      assert.ok(input.includes("current_setting('synchronous_commit')"));
      calls.push("identity_and_durability");
      return rows([
        {
          database: "owned_control",
          role: "owned_writer",
          marker: serverId,
          version: 170011,
          rolconnlimit: 2,
          isolation: "read committed",
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          ...settings,
        },
      ]);
    }
    const query = z.object({ name: z.string(), text: z.string() }).parse(input);
    assert.ok(
      [
        "pqe_control_operations_v8_attestation",
        "pqe_control_outcome_lookup_v2_attestation",
        "pqe_control_registered_session_borrow_v2_attestation",
      ].includes(query.name),
    );
    const phase: Readonly<Record<string, string>> = {
      pqe_control_operations_v8_attestation: "attestation",
      pqe_control_outcome_lookup_v2_attestation: "lookup_attestation",
      pqe_control_registered_session_borrow_v2_attestation: "registered_session_attestation",
    };
    const phaseName = phase[query.name];
    assert.ok(phaseName);
    calls.push(phaseName);
    return rows([{ qualified: true }]);
  });
  const common = {
    host: "127.0.0.1",
    port: 1,
    database: "owned_control",
    user: "owned_writer",
    password: "unused",
    ca: "unused".repeat(16),
    servername: "localhost",
    serverId,
  };
  const verifier = { verify: async () => false };
  const store =
    kind === "control"
      ? new PostgresCoordinationStore(
          {
            ...common,
            leaseMs: 5000,
            maxGenerations: 4,
            maxActiveGenerations: 3,
            maxOperationsPerSource: 6,
          },
          verifier,
          { healthy: true, verify: async () => false, verifyAll: async () => false },
        )
      : new PostgresProviderStore(
          {
            ...common,
            providerId: "33333333-3333-4333-8333-333333333333",
            owner: {
              generation,
              runtimeId: "owned-runtime",
              containerId: "a".repeat(64),
              artifactHash: "b".repeat(64),
            },
          },
          verifier,
        );
  t.after(async () => {
    await store.close();
    client.connection.stream.destroy();
  });
  return { store, calls, options, releases: () => releases };
}

void test("durability facts require all three exact guarantees without coercion", () => {
  assert.equal(postgresDurabilityIsValid({ ...safeSettings, database: "owned_control" }), true);
  for (const value of [
    undefined,
    null,
    [],
    {},
    { ...safeSettings, fsync: true },
    { ...safeSettings, synchronousCommit: "local" },
  ]) {
    assert.equal(postgresDurabilityIsValid(value), false);
  }
});

for (const kind of ["control", "provider"] as const) {
  void test(`${kind}: every physical pool checkout receives synchronous commit startup options`, async (t) => {
    const f = await fixture(t, kind, safeSettings);
    await f.store.verify();
    assert.equal(f.store.diagnostics().pool.fenced, false);
    assert.ok(f.options.length > 0);
    for (const options of f.options) {
      assert.match(options ?? "", /(?:^| )-c synchronous_commit=on(?: |$)/u);
    }
    assert.deepEqual(
      f.calls,
      kind === "control"
        ? [
            "identity_and_durability",
            "attestation",
            "lookup_attestation",
            "registered_session_attestation",
          ]
        : ["identity_and_durability"],
    );
    assert.equal(f.releases(), f.calls.length);
  });

  for (const [label, settings] of [
    ["fsync off", { ...safeSettings, fsync: "off" }],
    ["full page writes off", { ...safeSettings, fullPageWrites: "off" }],
    ["asynchronous commit", { ...safeSettings, synchronousCommit: "off" }],
    ["missing durability", {}],
    ["coerced durability", { ...safeSettings, fsync: true }],
  ] as const) {
    void test(`${kind}: ${label} permanently fences before mutation or startup attestation`, async (t) => {
      const f = await fixture(t, kind, settings);
      await assert.rejects(
        f.store.verify(),
        new RegExp(`${kind.toUpperCase()}_STORE_DURABILITY_GUARD`, "u"),
      );
      assert.equal(f.store.diagnostics().pool.fenced, true);
      assert.equal(f.store.diagnostics().ready, false);
      assert.deepEqual(f.calls, ["identity_and_durability"]);
      assert.equal(f.releases(), 1);
      await assert.rejects(f.store.verify(), /PERMANENTLY_FENCED/u);
      assert.deepEqual(f.calls, ["identity_and_durability"]);
    });
  }
}
