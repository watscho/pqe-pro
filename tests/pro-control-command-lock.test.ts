import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { PostgresCoordinationStore } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { controlCommandLockQuery } from "../src/execution/infrastructure/coordination/command-lock.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";

const serverId = "11111111-1111-4111-8111-111111111111";
const generation = "22222222-2222-4222-8222-222222222222";
const commandId = "33333333-3333-4333-8333-333333333333";
const token = { owner: "44444444-4444-4444-8444-444444444444", epoch: "1" };
const querySchema = z.object({
  text: z.string(),
  values: z.array(z.unknown()).optional(),
  name: z.string().optional(),
});

function latch() {
  let release = () => {
    // The promise installs its resolver synchronously.
  };
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { promise, release };
}

async function fixture(
  t: TestContext,
  options: {
    block?: boolean;
    blockAuthority?: boolean;
    expireAtRenewalUpdate?: boolean;
    transitionRowCount?: number | null;
    failRollback?: boolean;
    lockRows?: readonly Record<string, unknown>[];
  } = {},
) {
  const entered = latch();
  const gate = latch();
  const authorityEntered = latch();
  const lockModes: string[] = [];
  const calls: string[] = [];
  const originals = new Set<Promise<void>>();
  let authorityValid = true;
  const client = Object.assign(new BoundedPostgresClient(), {
    release() {
      // This driver double has no connected PostgreSQL session.
    },
  });
  const result = (rows: readonly Record<string, unknown>[], command = "SELECT") => ({
    rows,
    command,
    rowCount: command === "UPDATE" ? 1 : rows.length,
    fields: [],
    oid: 0,
  });

  t.mock.method(Pool.prototype, "connect", async () => client);
  t.mock.method(client, "query", async (input: unknown) => {
    const query =
      typeof input === "string" ? { text: input, values: [] } : querySchema.parse(input);

    if (query.text.startsWith("SELECT current_database()")) {
      return result([
        {
          database: "owned_control",
          role: "owned_writer",
          version: 170011,
          marker: serverId,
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

    if (
      query.name === "pqe_control_operations_v8_attestation" ||
      query.name === "pqe_control_outcome_lookup_v2_attestation" ||
      query.name === "pqe_control_registered_session_borrow_v2_attestation"
    ) {
      return result([{ qualified: true }]);
    }

    if (query.name === controlCommandLockQuery.name) {
      assert.equal(query.text, controlCommandLockQuery.text);
      assert.deepEqual(query.values, [commandId]);
      calls.push("command_lock");
      entered.release();

      if (options.block) {
        await gate.promise;
      }

      return result(options.lockRows ?? [{ locked: true }]);
    }

    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query.text)) {
      calls.push(query.text);
      if (query.text === "ROLLBACK" && options.failRollback) {
        throw new Error("TEST_ROLLBACK_FAILED");
      }
      return result([], query.text);
    }

    if (query.text.startsWith("SELECT singleton FROM pqe_control.authority")) {
      calls.push("authority_lock");
      lockModes.push(query.text);
      authorityEntered.release();
      if (options.blockAuthority) {
        await gate.promise;
      }
      return result([{ singleton: true }]);
    }

    if (query.text.startsWith("SELECT owner::text,epoch::text,lease_until")) {
      calls.push("authority");
      return result([{ ...token, valid: authorityValid }]);
    }

    if (query.text.startsWith("UPDATE pqe_control.authority SET lease_until=")) {
      calls.push("renew_lease");
      assert.ok(
        query.text.includes("AND owner=$1 AND epoch=$2::bigint AND lease_until>clock_timestamp()"),
      );
      assert.deepEqual(query.values, [token.owner, token.epoch, 5000]);
      if (options.expireAtRenewalUpdate) {
        return { ...result([], "UPDATE"), rowCount: 0 };
      }
      return result([{ committed: true }], "UPDATE");
    }

    if (query.text.startsWith("SELECT command_hash,outcome")) {
      calls.push("prior_outcome");
      return result([]);
    }

    if (query.text.startsWith("SELECT state,runtime_id,container_id")) {
      calls.push("generation");
      return result([{ state: "active" }]);
    }

    if (query.text.startsWith("SELECT b.server_id")) {
      calls.push("budgets");
      return result([]);
    }

    if (query.text.startsWith("UPDATE pqe_control.generations SET state")) {
      calls.push("transition");
      assert.deepEqual(query.values, [generation, "draining"]);
      const { transitionRowCount = 1 } = options;
      return { ...result([], "UPDATE"), rowCount: transitionRowCount };
    }

    if (query.text.startsWith("INSERT INTO pqe_control.outcomes")) {
      calls.push("save_outcome");
      return result([], "INSERT");
    }

    throw new Error("UNEXPECTED_COMMAND_SQL");
  });

  const store = new PostgresCoordinationStore(
    {
      host: "127.0.0.1",
      port: 1,
      database: "owned_control",
      user: "owned_writer",
      password: "unused",
      ca: "unused".repeat(16),
      servername: "localhost",
      serverId,
      leaseMs: 5000,
      maxGenerations: 4,
      maxActiveGenerations: 3,
      maxOperationsPerSource: 6,
    },
    { verify: async () => false },
    { healthy: true, verify: async () => false, verifyAll: async () => false },
  );
  t.after(async () => {
    gate.release();
    await Promise.allSettled(originals);
    await store.close();
    client.connection.stream.destroy();
  });
  await store.verify();

  return {
    calls,
    entered: entered.promise,
    authorityEntered: authorityEntered.promise,
    lockModes,
    release: gate.release,
    startRenew() {
      const original = store.renew(token);
      originals.add(original);
      void original.catch(() => undefined);
      return original;
    },
    expireAuthority() {
      authorityValid = false;
    },
    start() {
      const original = store.transition(token, commandId, generation, "draining");
      originals.add(original);
      void original.catch(() => undefined);
      return original;
    },
  };
}

void test("administrative mutation obtains the canonical command mutex before authority or generation access", async (t) => {
  const value = await fixture(t, { block: true });
  const original = value.start();
  await value.entered;
  assert.deepEqual(value.calls, ["BEGIN", "command_lock"]);

  value.release();
  await original;
  assert.deepEqual(value.calls, [
    "BEGIN",
    "command_lock",
    "authority_lock",
    "authority",
    "prior_outcome",
    "generation",
    "budgets",
    "transition",
    "save_outcome",
    "COMMIT",
  ]);
});

for (const [rowCount, failRollback, disposition, code] of [
  [0, false, "not_started", "GENERATION_FENCED"],
  [2, false, "not_started", "GENERATION_FENCED"],
  [null, false, "not_started", "GENERATION_FENCED"],
  [0, true, "uncertain", "CONTROL_UNAVAILABLE"],
] as const) {
  void test(`transition with row count ${rowCount} and ${failRollback ? "failed" : "completed"} rollback is ${disposition}`, async (t) => {
    const value = await fixture(t, { transitionRowCount: rowCount, failRollback });
    await assert.rejects(value.start(), (error: unknown) => {
      assert.ok(error instanceof AuthorityError);
      assert.equal(error.disposition, disposition);
      assert.equal(error.code, code);
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "GENERATION_TRANSITION_REJECTED");
      return true;
    });
    assert.deepEqual(value.calls, [
      "BEGIN",
      "command_lock",
      "authority_lock",
      "authority",
      "prior_outcome",
      "generation",
      "budgets",
      "transition",
      "ROLLBACK",
    ]);
  });
}

void test("authority is checked fresh after the administrative command mutex wait", async (t) => {
  const value = await fixture(t, { block: true });
  const original = value.start();
  await value.entered;
  value.expireAuthority();
  value.release();

  await assert.rejects(original, /STALE_AUTHORITY_EPOCH/u);
  assert.deepEqual(value.calls, [
    "BEGIN",
    "command_lock",
    "authority_lock",
    "authority",
    "ROLLBACK",
  ]);
});

const unconfirmedLocks: readonly {
  readonly label: string;
  readonly rows: readonly Record<string, unknown>[];
}[] = [
  { label: "missing acknowledgement", rows: [] },
  { label: "false acknowledgement", rows: [{ locked: false }] },
  { label: "unknown acknowledgement field", rows: [{ locked: true, extra: "untrusted" }] },
];

for (const sample of unconfirmedLocks) {
  void test(`${sample.label} rolls back before any authority or mutation`, async (t) => {
    const value = await fixture(t, { lockRows: sample.rows });

    await assert.rejects(value.start(), (error: unknown) => {
      assert.ok(error instanceof AuthorityError);
      assert.equal(error.disposition, "not_started");
      assert.equal(error.code, "CONTROL_REJECTED");
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "CONTROL_COMMAND_LOCK_UNCONFIRMED");
      return true;
    });
    assert.deepEqual(value.calls, ["BEGIN", "command_lock", "ROLLBACK"]);
  });
}

void test("renewal rechecks lease validity after its NO KEY UPDATE wait and cannot resurrect expired authority", async (t) => {
  const value = await fixture(t, { blockAuthority: true });
  const original = value.startRenew();
  await value.authorityEntered;
  assert.deepEqual(value.calls, ["BEGIN", "authority_lock"]);
  assert.ok(value.lockModes[0]?.endsWith("FOR NO KEY UPDATE"));
  value.expireAuthority();
  value.release();
  await assert.rejects(original, /STALE_AUTHORITY_EPOCH/u);
  assert.deepEqual(value.calls, ["BEGIN", "authority_lock", "authority", "ROLLBACK"]);
});

void test("conditional renewal cannot extend a lease that expires after the fresh fence read", async (t) => {
  const value = await fixture(t, { expireAtRenewalUpdate: true });
  await assert.rejects(value.startRenew(), /STALE_AUTHORITY_EPOCH/u);
  assert.deepEqual(value.calls, [
    "BEGIN",
    "authority_lock",
    "authority",
    "renew_lease",
    "ROLLBACK",
  ]);
});
