import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { DatabaseError, Pool } from "pg";
import { z } from "zod";
import { PostgresCoordinationStore } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { controlOutcomeLookupV2Query } from "../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const commandId = "33333333-3333-4333-8333-333333333333";
const credential = "a".repeat(64);
const credentialHash = createHash("sha256").update(credential).digest("hex");
const hash = "b".repeat(64);
const lookup = { generation, commandId, hash, requiresActive: true };
const receipt = { generation, sourceId: "data", operationId: "request:authorization" };
const querySchema = z.object({
  text: z.string(),
  values: z.array(z.unknown()).optional(),
  name: z.string().optional(),
});

function latch() {
  let release = () => {
    // The promise installs its resolver synchronously before this latch is returned.
  };
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { promise, release };
}

async function fixture(
  t: TestContext,
  options: { verify?: boolean; isolation?: string; qualified?: unknown } = {},
) {
  const queries: { text: string; values: readonly unknown[] }[] = [];
  const releases: boolean[] = [];
  const failures = new Map<string, Error>();
  const entered = latch();
  let gate: Promise<void> | undefined;
  let reply: readonly Record<string, unknown>[] = [{ state: "found", value: receipt }];
  let command = "SELECT";
  let rowCount: number | undefined;
  let checkouts = 0;
  const client = Object.assign(new BoundedPostgresClient(), {
    release(destroy?: boolean) {
      releases.push(destroy ?? false);
    },
  });
  const result = (
    rows: readonly Record<string, unknown>[],
    kind = "SELECT",
    count = rows.length,
  ) => ({
    rows,
    command: kind,
    rowCount: count,
    fields: [],
    oid: 0,
  });
  t.mock.method(Pool.prototype, "connect", async () => {
    checkouts++;

    return client;
  });
  t.mock.method(client, "query", async (input: unknown) => {
    const query =
      typeof input === "string" ? { text: input, values: [] } : querySchema.parse(input);
    const values = query.values ?? [];
    queries.push({ text: query.text, values });
    const failure = failures.get(query.text);
    if (failure !== undefined) {
      throw failure;
    }

    if (query.text.startsWith("SELECT current_database()")) {
      return result([
        {
          database: "owned_control",
          role: "owned_writer",
          version: 170000,
          isolation: options.isolation ?? "read committed",
          marker: serverId,
          rolconnlimit: 2,
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          fsync: "on",
          fullPageWrites: "on",
          synchronousCommit: "on",
        },
      ]);
    }

    if (
      query.name === "pqe_control_operations_v8_attestation" ||
      query.name === "pqe_control_registered_session_borrow_v2_attestation"
    ) {
      return result([{ qualified: true }]);
    }

    if (query.name === "pqe_control_outcome_lookup_v2_attestation") {
      return result([{ qualified: options.qualified === undefined ? true : options.qualified }]);
    }

    if (query.text === "ROLLBACK") {
      return result([], "ROLLBACK");
    }

    if (query.name === "pqe_control_outcome_lookup_v2") {
      entered.release();
      await gate;

      return result(reply, command, rowCount ?? reply.length);
    }

    throw new Error("UNEXPECTED_LOOKUP_SQL");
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
    await store.close();
    client.connection.stream.destroy();
  });

  if (options.verify !== false) {
    await store.verify();
    queries.length = 0;
    releases.length = 0;
    checkouts = 0;
  }

  return {
    store,
    queries,
    releases,
    failures,
    entered,
    checkouts: () => checkouts,
    lock: (value: Promise<void>) => {
      gate = value;
    },
    reply: (rows: readonly Record<string, unknown>[], kind = "SELECT", count?: number) => {
      reply = rows;
      command = kind;
      rowCount = count;
    },
  };
}

void test("lookup validates one autocommit response before releasing its original physical lease", async (t) => {
  const value = await fixture(t);
  assert.deepEqual(await value.store.scopedAuthenticatedOutcome(lookup, credential), receipt);
  assert.equal(value.checkouts(), 1);
  assert.deepEqual(value.releases, [false]);
  assert.deepEqual(value.queries, [
    {
      text: controlOutcomeLookupV2Query.text,
      values: [generation, commandId, hash, true, credentialHash],
    },
  ]);
  assert.equal(JSON.stringify(value.queries).includes(credential), false);
});

void test("found metadata is copied before ownership is returned to the caller", async (t) => {
  const value = await fixture(t);
  const raw = { nested: { label: "original" } };
  value.reply([{ state: "found", value: raw }]);
  const result = await value.store.scopedAuthenticatedOutcome(lookup, credential);
  raw.nested.label = "changed";
  assert.deepEqual(result, { nested: { label: "original" } });
  assert.equal(Object.isFrozen(result), true);
});

void test("a pending lookup response retains its lease without extra SQL statements or early missing outcome", async (t) => {
  const value = await fixture(t);
  const gate = latch();
  value.lock(gate.promise);
  const pending = value.store.scopedAuthenticatedOutcome(lookup, credential);
  await value.entered.promise;
  assert.deepEqual(value.releases, []);
  assert.equal(value.queries.length, 1);
  gate.release();
  assert.deepEqual(await pending, receipt);
  assert.deepEqual(value.releases, [false]);
});

for (const state of ["forbidden", "conflict", "argument_rejected", "isolation_unsupported"]) {
  void test(`server lookup rejection ${state} carries no outcome and leaves confirmed capacity healthy`, async (t) => {
    const value = await fixture(t);
    value.reply([{ state, value: null }]);
    await assert.rejects(value.store.scopedAuthenticatedOutcome(lookup, credential), (error) => {
      if (state === "conflict") {
        return error instanceof Error && error.message === "IDEMPOTENCY_BODY_CONFLICT";
      }

      return (
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === (state === "forbidden" ? "GENERATION_FENCED" : "CONTROL_REJECTED")
      );
    });
    assert.equal(value.store.healthy, true);
    assert.deepEqual(value.releases, [false]);
    assert.equal(value.queries.length, 1);
  });
}

void test("missing outcome stays nullable without replaying business or metadata mutations", async (t) => {
  const value = await fixture(t);
  value.reply([{ state: "missing", value: null }]);
  assert.equal(await value.store.scopedAuthenticatedOutcome(lookup, credential), null);
  assert.equal(value.queries.length, 1);
});

void test("trusted scoped lookup binds the same scope with an explicit absent credential", async (t) => {
  const value = await fixture(t);
  assert.deepEqual(await value.store.scopedOutcome(commandId, hash, generation, false), receipt);
  assert.deepEqual(value.queries[0]?.values, [generation, commandId, hash, false, null]);
});

for (const invalid of ["private-invalid", "A".repeat(64), "a".repeat(65)]) {
  void test(`invalid credential length ${invalid.length} rejects before checkout`, async (t) => {
    const value = await fixture(t);
    await assert.rejects(
      value.store.scopedAuthenticatedOutcome(lookup, invalid),
      /GENERATION_FENCED/u,
    );
    assert.equal(value.checkouts(), 0);
  });
}

void test("invalid scope and unknown host context reject before metadata I/O", async (t) => {
  const value = await fixture(t);
  await assert.rejects(
    value.store.scopedAuthenticatedOutcome({ ...lookup, generation: "foreign" }, credential),
  );
  const extra = { ...lookup, privateContext: "must-not-pass" };
  await assert.rejects(value.store.scopedAuthenticatedOutcome(extra, credential));
  assert.equal(value.checkouts(), 0);
});

void test("a finite server abort retains the same client until its rollback barrier acknowledges cleanup", async (t) => {
  const value = await fixture(t);
  const failure = new DatabaseError("opaque server abort", 1, "error");
  failure.code = "57014";
  value.failures.set(controlOutcomeLookupV2Query.text, failure);
  await assert.rejects(
    value.store.scopedAuthenticatedOutcome(lookup, credential),
    (error) => error instanceof AuthorityError && error.disposition === "not_started",
  );
  assert.deepEqual(
    value.queries.map(({ text }) => text),
    [controlOutcomeLookupV2Query.text, "ROLLBACK"],
  );
  assert.equal(value.checkouts(), 1);
  assert.equal(value.store.healthy, true);
  assert.deepEqual(value.releases, [false]);
});

for (const failure of [new Error("Query read timeout"), new Error("opaque network failure")]) {
  void test(`unconfirmed lookup ${failure.message} fences capacity without a rollback-based commit claim`, async (t) => {
    const value = await fixture(t);
    value.failures.set(controlOutcomeLookupV2Query.text, failure);
    await assert.rejects(
      value.store.scopedAuthenticatedOutcome(lookup, credential),
      (error) => error instanceof AuthorityError && error.disposition === "uncertain",
    );
    assert.equal(value.store.healthy, false);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.queries.length, 1);
    await assert.rejects(value.store.scopedAuthenticatedOutcome(lookup, credential));
    assert.equal(value.checkouts(), 1);
  });
}

void test("an unconfirmed same-client rollback cannot release a lookup lease as settled", async (t) => {
  const value = await fixture(t);
  const failure = new DatabaseError("opaque server abort", 1, "error");
  failure.code = "55P03";
  value.failures.set(controlOutcomeLookupV2Query.text, failure);
  value.failures.set("ROLLBACK", new Error("opaque transport failure"));
  await assert.rejects(
    value.store.scopedAuthenticatedOutcome(lookup, credential),
    (error) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.equal(value.store.healthy, false);
  assert.deepEqual(value.releases, [true]);
});

for (const [name, rows] of [
  ["empty batch", []],
  ["missing receipt", [{ state: "found" }]],
  [
    "multiple outcomes",
    [
      { state: "found", value: receipt },
      { state: "missing", value: null },
    ],
  ],
  ["foreign state", [{ state: "forbidden", value: receipt }]],
  ["unknown field", [{ state: "missing", value: null, credential: "must-not-pass" }]],
  ["unrecognized state", [{ state: "unknown", value: null }]],
  ["oversized receipt", [{ state: "found", value: "x".repeat(16385) }]],
] as const) {
  void test(`malformed lookup ${name} fails closed before lease release`, async (t) => {
    const value = await fixture(t);
    value.reply(rows);
    await assert.rejects(
      value.store.scopedAuthenticatedOutcome(lookup, credential),
      (error) => error instanceof AuthorityError && error.disposition === "uncertain",
    );
    assert.equal(value.store.healthy, false);
    assert.deepEqual(value.releases, [true]);
  });
}

for (const [command, count] of [
  ["UPDATE", 1],
  ["SELECT", 0],
  ["SELECT", 2],
] as const) {
  void test(`lookup rejects command/count ${command}/${count} despite a valid-looking row`, async (t) => {
    const value = await fixture(t);
    value.reply([{ state: "found", value: receipt }], command, count);
    await assert.rejects(value.store.scopedAuthenticatedOutcome(lookup, credential));
    assert.equal(value.store.healthy, false);
  });
}

for (const qualified of [false, null]) {
  void test(`startup rejects unverified lookup metadata ${String(qualified)} before business admission`, async (t) => {
    const value = await fixture(t, { verify: false, qualified });
    await assert.rejects(value.store.verify(), /CONTROL_OUTCOME_LOOKUP_CONTRACT_UNVERIFIED/u);
    assert.equal(value.store.healthy, false);
    assert.equal(
      value.queries.some(({ text }) => text === controlOutcomeLookupV2Query.text),
      false,
    );
  });
}

void test("startup rejects unsupported default isolation instead of changing it silently", async (t) => {
  const value = await fixture(t, { verify: false, isolation: "repeatable read" });
  await assert.rejects(value.store.verify());
  assert.equal(value.store.healthy, false);
  assert.equal(value.queries.length, 1);
});
