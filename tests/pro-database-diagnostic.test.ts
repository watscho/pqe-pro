import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { PostgresCoordinationStore } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresProviderStore } from "../src/reference-provider/infrastructure/postgres-store.ts";
import { Pool } from "pg";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { FencedPostgresPool } from "../src/execution/infrastructure/postgres/fenced-pool.ts";
import {
  createDatabaseFailure,
  FirstDatabaseFailure,
  databaseFailureMaxBytes,
  databaseFailureSchema,
} from "../src/shared/infrastructure/database-diagnostic.ts";

void test("database diagnostics retain only fixed facts and at most two own-data cause links", () => {
  const sql = Object.assign(new Error("PRIVATE_SQL_PASSWORD"), { code: "57014" });
  const nested = new Error("PRIVATE_WRAPPER", {
    cause: new Error("PRIVATE_WRAPPER", { cause: sql }),
  });
  const record = createDatabaseFailure("commit", nested, 12.5, 1700000000000);
  assert.equal(record.stage, "commit");
  assert.deepEqual(record.causes, [
    { category: "unknown", sqlState: null },
    { category: "postgres", sqlState: "57014" },
  ]);
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Object.isFrozen(record.causes), true);
  assert.equal(Object.isFrozen(record.causes[0]), true);
  assert.equal(Buffer.byteLength(JSON.stringify(record)) <= databaseFailureMaxBytes, true);
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE|PASSWORD|WRAPPER/u);
  const tooDeep = new Error("PRIVATE", { cause: nested });
  assert.equal(
    createDatabaseFailure("work", tooDeep, 0, 1700000000000).causes.some(
      (cause) => cause.sqlState === "57014",
    ),
    false,
  );
  const cyclic = new Error("PRIVATE");
  Object.defineProperty(cyclic, "cause", { value: cyclic });
  assert.deepEqual(createDatabaseFailure("query", cyclic, null, 1700000000000).causes, []);
});

void test("diagnostics never invoke getters or inherited cause properties and never replace a first fault", () => {
  let reads = 0;
  const hostile = {};
  for (const key of ["message", "code", "name", "cause"]) {
    Object.defineProperty(hostile, key, {
      get() {
        reads++;
        throw new Error("PRIVATE_GETTER");
      },
    });
  }
  assert.equal(createDatabaseFailure("query", hostile, 0, 1700000000000).category, "unknown");
  assert.equal(reads, 0);
  const proxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        reads++;
        throw new Error("PRIVATE_PROXY_TRAP");
      },
    },
  );
  assert.equal(createDatabaseFailure("query", proxy, 0, 1700000000000).category, "unknown");
  assert.equal(reads, 0);
  const inherited: unknown = Object.create({ code: "53300", cause: new Error("PRIVATE") });
  assert.equal(createDatabaseFailure("query", inherited, 0, 1700000000000).category, "unknown");
  const first = new FirstDatabaseFailure();
  first.record("work", new Error("IDEMPOTENCY_BODY_CONFLICT"));
  assert.equal(first.snapshot(), null);
  first.record("commit", Object.assign(new Error("PRIVATE_COMMIT"), { code: "08006" }));
  const captured = first.snapshot();
  assert.ok(captured);
  first.record("rollback", Object.assign(new Error("PRIVATE_ROLLBACK"), { code: "57014" }));
  assert.equal(first.snapshot(), captured);
  assert.equal(captured.stage, "commit");
  assert.equal(captured.sqlState, "08006");
  const withCause = new FirstDatabaseFailure();
  withCause.record(
    "work",
    new Error("IDEMPOTENCY_BODY_CONFLICT", {
      cause: Object.assign(new Error("PRIVATE"), { code: "53300" }),
    }),
  );
  assert.ok(withCause.snapshot());
});

void test("database diagnostic schema rejects arbitrary facts and unbounded time or cause payloads", () => {
  const record = createDatabaseFailure("work", new Error("PRIVATE"), 1, 1700000000000);
  for (const patch of [
    { sqlState: "ZZZZZ" },
    { category: "PRIVATE" },
    { stage: "PRIVATE" },
    { elapsedMs: -1 },
    { elapsedMs: Infinity },
    { observedAtUnixMs: Infinity },
    { causes: Array.from({ length: 3 }, () => ({ category: "unknown", sqlState: null })) },
    { query: "PRIVATE_SQL" },
  ]) {
    assert.equal(databaseFailureSchema.safeParse({ ...record, ...patch }).success, false);
  }
});

for (const phase of ["checkout", "query"] as const) {
  void test(`actual fenced pool preserves the first ${phase} fault after permanent fencing`, async (t) => {
    const failure = Object.assign(new Error("PRIVATE_DATABASE_ERROR"), { code: "53300" });
    const client = Object.assign(new BoundedPostgresClient(), {
      release() {
        /* No actual session is connected. */
      },
    });
    t.mock.method(Pool.prototype, "connect", async () => {
      if (phase === "checkout") {
        throw failure;
      }
      return client;
    });
    t.mock.method(client, "query", async () => {
      throw failure;
    });
    const pool = new FencedPostgresPool({ max: 2 });
    t.after(async () => {
      await pool.close();
      client.connection.stream.destroy();
    });
    await assert.rejects(pool.query("SELECT PRIVATE_SQL"), (error) => error === failure);
    assert.equal(pool.isUsable(), false);
    const record = pool.diagnostics().firstFailure;
    assert.ok(record);
    assert.equal(record.stage, phase);
    assert.equal(record.sqlState, "53300");
    assert.doesNotMatch(JSON.stringify(pool.diagnostics()), /PRIVATE/u);
    await assert.rejects(pool.connect(), /POSTGRES_POOL_FENCED/u);
    assert.equal(pool.diagnostics().firstFailure, record);
  });
}

async function actualStoreFailure(
  t: TestContext,
  kind: "control" | "provider",
  phase: "begin" | "work" | "commit",
  zeroRowFinish = false,
) {
  const serverId = "11111111-1111-4111-8111-111111111111";
  const providerId = "22222222-2222-4222-8222-222222222222";
  const generation = "33333333-3333-4333-8333-333333333333";
  const owner = "44444444-4444-4444-8444-444444444444";
  let now = 0;
  let wall = 1700000000000;
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => wall);
  let enterRollback: () => void = () => {
    throw new Error("LATCH_NOT_INITIALIZED");
  };
  let releaseRollback: () => void = () => {
    throw new Error("LATCH_NOT_INITIALIZED");
  };
  const rollbackEntered = new Promise<void>((resolve) => {
    enterRollback = resolve;
  });
  const rollbackRelease = new Promise<void>((resolve) => {
    releaseRollback = resolve;
  });
  const original = new Error("PRIVATE_PRIMARY", {
    cause: Object.assign(new Error("PRIVATE_SQL"), { code: "57014" }),
  });
  const rollbackError = Object.assign(new Error("PRIVATE_ROLLBACK"), { code: "08006" });
  const client = Object.assign(new BoundedPostgresClient(), {
    release() {
      /* The driver double has no connected session. */
    },
  });
  const rows = (values: readonly Record<string, unknown>[]) => ({
    rows: values,
    command: "SELECT",
    rowCount: values.length,
    fields: [],
    oid: 0,
  });
  let armed = false;
  let priming = false;
  let rollbackCalls = 0;
  let completionCalls = 0;
  t.mock.method(Pool.prototype, "connect", async () => client);
  t.mock.method(client, "query", async (input: unknown) => {
    const query =
      typeof input === "string"
        ? { text: input, name: undefined }
        : z.object({ text: z.string(), name: z.string().optional() }).parse(input);
    const text = query.text;
    if (
      query.name === "pqe_control_operations_v8_attestation" ||
      query.name === "pqe_control_outcome_lookup_v2_attestation" ||
      query.name === "pqe_control_registered_session_borrow_v2_attestation"
    ) {
      return rows([{ qualified: true }]);
    }
    if (!armed && !priming) {
      assert.ok(text.startsWith("SELECT current_database()"));
      return rows([
        {
          database: "owned_control",
          role: "owned_writer",
          marker: serverId,
          version: 170011,
          rolconnlimit: 2,
          isolation: "read committed",
          fsync: "on",
          fullPageWrites: "on",
          synchronousCommit: "on",
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
        },
      ]);
    }
    if (text === "ROLLBACK") {
      rollbackCalls++;
      enterRollback();
      await rollbackRelease;
      throw rollbackError;
    }
    if (text === "BEGIN") {
      if (phase === "begin") {
        now = 10;
        wall = 1700000000100;
        throw original;
      }
      now = 20;
      return rows([]);
    }
    if (text === "COMMIT") {
      if (priming) {
        return rows([]);
      }
      assert.equal(phase, "commit");
      now = 80;
      wall = 1700000000100;
      throw original;
    }
    if (zeroRowFinish && armed) {
      assert.equal(query.name, "pqe_provider_completion_v1");
      completionCalls++;
      now = 35;
      wall = 1700000000100;

      // The locked owner is present, but no running operation matched the conditional UPDATE.
      return rows([
        {
          fence_provider_id: providerId,
          fence_epoch: "1",
          fence_generation: generation,
          fence_runtime: "owned-test-runtime",
          fence_container: "a".repeat(64),
          operation_id: null,
          generation: null,
          owner_generation: null,
          state: null,
          outcome: null,
          value: null,
          revision: null,
          input_hash: null,
        },
      ]);
    }
    if (phase === "work" && !priming) {
      now = 35;
      wall = 1700000000100;
      throw original;
    }
    now = 50;
    if (text.startsWith("SELECT epoch::text")) {
      return rows([{ epoch: "0", owner: null, expired: true }]);
    }
    if (text.startsWith("UPDATE pqe_control.authority")) {
      return rows([{ owner, epoch: "1" }]);
    }
    if (text.startsWith("SELECT provider_id::text")) {
      return rows([
        {
          provider_id: providerId,
          owner_epoch: "0",
          owner_generation: null,
          owner_runtime: null,
          owner_container: null,
        },
      ]);
    }
    if (text.startsWith("UPDATE pqe_control.provider_identity")) {
      return rows([{ owner_epoch: "1" }]);
    }
    return rows([]);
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
          { verify: async () => false },
          { healthy: true, verify: async () => false, verifyAll: async () => false },
        )
      : new PostgresProviderStore(
          {
            ...common,
            providerId,
            owner: {
              generation,
              runtimeId: "owned-test-runtime",
              containerId: "a".repeat(64),
              artifactHash: "b".repeat(64),
            },
          },
          { verify: async () => false },
        );
  t.after(async () => {
    releaseRollback();
    await store.close();
    client.connection.stream.destroy();
  });
  await store.verify();
  if (zeroRowFinish) {
    assert.ok(store instanceof PostgresProviderStore);
    priming = true;
    await store.claim();
    priming = false;
    now = 0;
    wall = 1700000000000;
  }
  armed = true;
  let operation: Promise<unknown>;
  if (zeroRowFinish) {
    assert.ok(store instanceof PostgresProviderStore);
    operation = store.finish("c".repeat(64), "ready", { value: true });
  } else {
    operation = store instanceof PostgresCoordinationStore ? store.elect(owner) : store.claim();
  }
  const rejected = assert.rejects(operation);
  try {
    await rollbackEntered;
    const captured = store.diagnostics().firstFailure;
    assert.ok(captured);
    assert.equal(completionCalls, zeroRowFinish ? 1 : 0);
    assert.equal(captured.stage, phase);
    assert.equal(captured.elapsedMs, { begin: 10, work: 15, commit: 30 }[phase]);
    assert.equal(captured.observedAtUnixMs, 1700000000100);
    assert.equal(captured.category, "unknown");
    assert.equal(captured.sqlState, null);
    assert.deepEqual(
      captured.causes,
      zeroRowFinish ? [] : [{ category: "postgres", sqlState: "57014" }],
    );
    now = 5000;
    wall = 1700000009999;
    releaseRollback();
    await rejected;
    assert.equal(store.diagnostics().firstFailure, captured);
    assert.equal(rollbackCalls, 1);
    assert.equal(store.diagnostics().pool.fenced, true);
    assert.equal(store.diagnostics().ready, false);
    assert.equal(store.diagnostics().ledger, "not_sampled");
    assert.doesNotMatch(JSON.stringify(store.diagnostics()), /PRIVATE/u);
  } finally {
    releaseRollback();
  }
}
for (const kind of ["control", "provider"] as const) {
  for (const phase of ["begin", "work", "commit"] as const) {
    void test(`actual ${kind} store retains original ${phase} failure before delayed failing rollback`, async (t) => {
      await actualStoreFailure(t, kind, phase);
    });
  }
}

void test("actual provider zero-row finish is actionable before delayed failing rollback", async (t) => {
  await actualStoreFailure(t, "provider", "work", true);
});
