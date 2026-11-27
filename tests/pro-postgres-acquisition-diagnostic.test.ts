import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { Pool } from "pg";
import { z } from "zod";
import {
  PostgresSource,
  createPostgresAcquisitionFailure,
  postgresAcquisitionFailureMaxBytes,
  postgresAcquisitionFailureSchema,
} from "../src/execution/infrastructure/postgres/source.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import { callContext, deferred, TaskFailure } from "../src/execution/application/task-boundary.ts";
import type {
  OperationAuthority,
  SourceContext,
} from "../src/execution/application/generic-contracts.ts";
import type { Clock } from "../src/execution/application/ports.ts";
import { postgresStartupSession } from "./postgres-startup-fixture.ts";

function facts(error: unknown) {
  return {
    requestId: "acquisition-diagnostic",
    operationId: "acquisition-diagnostic:labels:1",
    stage: "metadata" as const,
    error,
    elapsedMs: 41.25,
    remainingMs: -1.25,
    clientKnown: true,
    identityKnown: false,
    cancelled: false,
    cleanupForced: false,
  };
}

void test("PostgreSQL acquisition classification emits only finite categories and allowlisted SQLSTATEs", () => {
  const invalid = z.strictObject({ pid: z.number() }).safeParse({ pid: "PRIVATE_INVALID_VALUE" });
  assert.equal(invalid.success, false);
  const cases = [
    [
      Object.assign(new Error("PRIVATE transport detail"), { code: "ECONNRESET" }),
      "transport",
      null,
    ],
    [new Error("timeout exceeded when trying to connect"), "pool_timeout", null],
    [new Error("Connection terminated due to connection timeout"), "pool_timeout", null],
    [new Error("DIRECT_POSTGRES_BACKEND_REQUIRED"), "protocol", null],
    [new Error("POSTGRES_SESSION_CHANGED"), "protocol", null],
    [new Error("POSTGRES_SESSION_UNVERIFIED"), "protocol", null],
    [new TaskFailure("UPSTREAM_TIMEOUT"), "deadline", null],
    [new TaskFailure("CANCELLED"), "cancelled", null],
    [new AuthorityError("not_started", "OVERLOADED"), "authority", null],
    [invalid.error, "validation", null],
    [Object.assign(new Error("PRIVATE SQL text"), { code: "53300" }), "postgres", "53300"],
    [Object.assign(new Error("PRIVATE body"), { code: "ZZZZZ" }), "unknown", null],
    [Object.assign(new Error("PRIVATE body"), { code: "SECRET_CODE" }), "unknown", null],
    ["PRIVATE arbitrary thrown text", "unknown", null],
  ] as const;
  for (const [error, category, sqlState] of cases) {
    const record = createPostgresAcquisitionFailure(facts(error));
    assert.equal(record.category, category);
    assert.equal(record.sqlState, sqlState);
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE|SECRET|SQL text|POSTGRES_SESSION/u);
  }
});

void test("PostgreSQL acquisition diagnostics never execute error getters or inherit error fields", () => {
  let getters = 0;
  const error = {};
  for (const key of ["code", "message", "name", "stack", "cause"]) {
    Object.defineProperty(error, key, {
      get() {
        getters++;
        throw new Error("PRIVATE_GETTER");
      },
    });
  }
  const getterRecord = createPostgresAcquisitionFailure(facts(error));
  assert.equal(getterRecord.category, "unknown");
  assert.equal(getters, 0);
  const inherited: unknown = Object.create({
    code: "53300",
    message: "DIRECT_POSTGRES_BACKEND_REQUIRED",
    name: "ZodError",
  });
  assert.equal(createPostgresAcquisitionFailure(facts(inherited)).category, "unknown");
  const proxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error("PRIVATE_PROXY");
      },
    },
  );
  assert.equal(createPostgresAcquisitionFailure(facts(proxy)).category, "unknown");
});

void test("PostgreSQL acquisition witnesses are immutable copies with strict ID, numeric, enum and byte bounds", () => {
  const input = facts({ code: "SECRET", password: "PRIVATE_CREDENTIAL", query: "PRIVATE_SQL" });
  const record = createPostgresAcquisitionFailure(input);
  input.elapsedMs = 90;
  input.requestId = "changed";
  assert.equal(record.elapsedMs, 41.25);
  assert.equal(record.requestId, "acquisition-diagnostic");
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Reflect.set(record, "elapsedMs", 90), false);
  assert.equal(record.elapsedMs, 41.25);
  assert.doesNotMatch(JSON.stringify(record), /SECRET|PRIVATE|password|query/u);
  assert.equal(
    Buffer.byteLength(JSON.stringify(record)) <= postgresAcquisitionFailureMaxBytes,
    true,
  );
  const maximal = createPostgresAcquisitionFailure({
    ...facts(null),
    requestId: "r".repeat(64),
    operationId: "o".repeat(256),
    elapsedMs: Number.MAX_SAFE_INTEGER,
    remainingMs: -Number.MAX_SAFE_INTEGER,
  });
  assert.equal(
    Buffer.byteLength(JSON.stringify(maximal)) <= postgresAcquisitionFailureMaxBytes,
    true,
  );
  for (const change of [
    { requestId: "r".repeat(65) },
    { operationId: "o".repeat(257) },
    { requestId: "PRIVATE body with spaces" },
    { elapsedMs: -1 },
    { elapsedMs: Infinity },
    { remainingMs: NaN },
    { sqlState: "ZZZZZ" },
    { stage: "SECRET_STAGE" },
    { category: "SECRET_CATEGORY" },
    { rawError: "PRIVATE" },
    { identityKnown: true, clientKnown: false },
  ]) {
    assert.equal(
      postgresAcquisitionFailureSchema.safeParse({ ...record, ...change }).success,
      false,
    );
  }
});

async function sourceFixture(t: TestContext) {
  const generation = "11111111-1111-4111-8111-111111111111";
  const serverId = "22222222-2222-4222-8222-222222222222";
  let now = 0;
  const timers = new Set<() => void>();
  const clock: Clock = {
    now: () => now,
    schedule(callback) {
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      return { generation, operationId: context.operationId, sourceId };
    },
    async acquired() {
      /* No external authority is used by this adapter unit fixture. */
    },
    async settle() {
      /* No external authority is used by this adapter unit fixture. */
    },
  };
  const socket = new TLSSocket(new Socket());
  socket.authorized = true;
  const startup = Object.assign(new BoundedPostgresClient(), {
    processID: 101,
    secretKey: 17,
    release() {
      /* The client is never connected. */
    },
  });
  const originalSocket = startup.connection.stream;
  Reflect.set(startup.connection, "stream", socket);
  const result = (rows: readonly Record<string, unknown>[]) => ({
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  });
  t.mock.method(startup, "query", (input: unknown) =>
    Promise.resolve(
      result(
        typeof input === "string"
          ? [
              {
                pid: 101,
                backendStart: "2026-10-27 00:00:00+00",
                database: "owned_test",
                role: "owned_reader",
                version: 170011,
                serverVersion: "17.11",
                readonly: "on",
                marker: serverId,
                rolsuper: false,
                rolbypassrls: false,
                rolcreatedb: false,
                rolcreaterole: false,
              },
            ]
          : [{ qualified: true }],
      ),
    ),
  );
  const gates = [deferred<undefined>(), deferred<undefined>()];
  const entered = [deferred<undefined>(), deferred<undefined>()];
  const warm = [
    startup,
    ...Array.from(
      { length: 6 },
      (_, index) =>
        postgresStartupSession(t, {
          pid: 110 + index,
          backendStart: "2026-10-27 00:00:00+00",
          database: "owned_test",
          role: "owned_reader",
          serverId,
          major: 17,
          serverVersion: "17.11",
          rlsRelations: ["work.items"],
        }).client,
    ),
  ];
  let checkouts = 0;
  let businessCheckouts = 0;
  const probe = warm.at(-1);
  assert.ok(probe);
  const businessWarm = warm.slice(0, 6);
  t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
    checkouts++;
    if (z.string().parse(this.options.application_name).startsWith("pqe.probe.")) {
      return probe;
    }

    const index = businessCheckouts++;
    const ready = businessWarm[index];
    if (ready) {
      return ready;
    }
    const gate = gates[index - businessWarm.length];
    const arrival = entered[index - businessWarm.length];
    assert.ok(gate && arrival);
    arrival.resolve(undefined);
    await gate.promise;
    throw Object.assign(new Error("PRIVATE_CONNECT_FAILURE"), {
      code: index === businessWarm.length ? "ECONNREFUSED" : "ETIMEDOUT",
    });
  });
  const source = new PostgresSource(
    {
      id: "data",
      serverId,
      host: "127.0.0.1",
      port: 1,
      database: "owned_test",
      user: "owned_reader",
      password: "PRIVATE_PASSWORD",
      servername: "localhost",
      ca: "unused".repeat(16),
      expectedMajor: 17,
      rlsRelations: ["work.items"],
      generation,
      capacity: 6,
      rootReserve: 2,
      maxQueuedTasks: 32,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    },
    [
      {
        id: "work.test",
        text: "SELECT id FROM work.items",
        parameters: z.tuple([]),
        row: z.strictObject({ id: z.string() }),
        maxRows: 18,
        maxBytes: 4096,
      },
    ],
    new PhysicalOperations(authority, clock, generation),
  );
  t.after(async () => {
    for (const gate of gates) {
      gate.resolve(undefined);
    }
    socket.destroy();
    originalSocket.destroy();
    const debt = source.snapshot().debt;
    await source.close();
    assert.equal(source.snapshot().debt, debt);
  });
  await source.verify();
  t.mock.method(probe, "query", (input: unknown) => {
    const query = z.object({ text: z.string() }).parse(input);
    assert.ok(query.text.includes("NOT EXISTS(SELECT 1 FROM pg_stat_activity"));
    return Promise.resolve(result([{ marker: serverId, absent: true }]));
  });
  for (let index = 0; index < 2; index++) {
    const operation = source.start(
      { variant: "work.test", parameters: [] },
      {
        ...callContext({
          requestId: "vacate",
          operationId: `vacate:root:${index}`,
          tenantId: "control",
          kind: "root",
          deadlineAtMs: 100,
          signal: new AbortController().signal,
          clock,
        }),
        async acquired() {
          throw new TaskFailure("CANCELLED");
        },
      },
    );
    const rejected = assert.rejects(operation.result, /CANCELLED/u);
    assert.equal((await operation.settled).state, "settled");
    await rejected;
  }
  const held = await Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      source.reserve(
        callContext({
          requestId: "held",
          operationId: `held:root:${index}`,
          tenantId: "control",
          kind: "root",
          deadlineAtMs: 100,
          signal: new AbortController().signal,
          clock,
        }),
      ),
    ),
  );
  t.after(() => {
    for (const ticket of held) {
      ticket.release();
    }
  });
  assert.deepEqual(source.snapshot().pool, { total: 4, idle: 0, queued: 0 });
  const beforeAttempts = checkouts;
  const context = (operationId: string): SourceContext => ({
    ...callContext({
      requestId: "acquisition-diagnostic",
      operationId,
      tenantId: "tenant-1",
      kind: "group",
      deadlineAtMs: 100,
      signal: new AbortController().signal,
      clock,
    }),
    async acquired() {
      assert.fail("Failed checkout must never register an acquired identity");
    },
  });
  return {
    source,
    client: startup,
    timers,
    gates,
    entered,
    context,
    at(value: number) {
      now = value;
    },
    checkouts: () => checkouts,
    beforeAttempts,
  };
}

void test("actual PostgreSQL source retains only the first unidentified checkout debt witness without inventing identity", async (t) => {
  const fixture = await sourceFixture(t);
  assert.equal(fixture.source.snapshot().firstAcquisitionFailure, null);
  const first = fixture.source.start(
    { variant: "work.test", parameters: [] },
    fixture.context("acquisition-diagnostic:labels:1"),
  );
  const second = fixture.source.start(
    { variant: "work.test", parameters: [] },
    fixture.context("acquisition-diagnostic:owners:2"),
  );
  const firstResult = assert.rejects(first.result, /UPSTREAM_ERROR/u);
  const secondResult = assert.rejects(second.result, /UPSTREAM_ERROR/u);
  await Promise.all(fixture.entered.map((value) => value.promise));
  const [firstGate, secondGate] = fixture.gates;
  assert.ok(firstGate && secondGate);
  fixture.at(40);
  firstGate.resolve(undefined);
  assert.deepEqual(await first.settled, { state: "debt", unknownRemoteOutcomes: 0 });
  await firstResult;
  const witness = fixture.source.snapshot().firstAcquisitionFailure;
  assert.deepEqual(witness, {
    version: 1,
    requestId: "acquisition-diagnostic",
    operationId: "acquisition-diagnostic:labels:1",
    stage: "pool_checkout",
    category: "transport",
    sqlState: null,
    elapsedMs: 40,
    remainingMs: 60,
    clientKnown: false,
    identityKnown: false,
    cancelled: false,
    cleanupForced: false,
  });
  assert.equal(Object.isFrozen(witness), true);
  fixture.at(80);
  secondGate.resolve(undefined);
  assert.deepEqual(await second.settled, { state: "debt", unknownRemoteOutcomes: 0 });
  await secondResult;
  assert.equal(fixture.source.snapshot().firstAcquisitionFailure, witness);
  assert.equal(fixture.source.snapshot().debt, 2);
  assert.equal(fixture.source.snapshot().active, 0);
  assert.equal(fixture.source.snapshot().businessStatements, 0);
  assert.equal(fixture.checkouts(), fixture.beforeAttempts + 2);
  assert.equal(fixture.timers.size, 0);
  assert.doesNotMatch(JSON.stringify(witness), /PRIVATE/u);
});

void test("acquisition witness timing records the original failure before delayed rollback cleanup", async (t) => {
  const fixture = await sourceFixture(t);
  const rollbackEntered = deferred<undefined>();
  const releaseRollback = deferred<undefined>();
  // A new session must still execute metadata; the verified startup client is reusable.
  const socket = new TLSSocket(new Socket());
  socket.authorized = true;
  const client = Object.assign(new BoundedPostgresClient(), {
    processID: 202,
    secretKey: 17,
    release() {
      /* The cold client never connects to a native database. */
    },
  });
  const originalSocket = client.connection.stream;
  Reflect.set(client.connection, "stream", socket);
  t.after(() => {
    socket.destroy();
    originalSocket.destroy();
  });
  t.mock.method(Pool.prototype, "connect", async () => client);
  t.mock.method(client, "query", async (input: unknown) => {
    if (input === "ROLLBACK") {
      rollbackEntered.resolve(undefined);
      await releaseRollback.promise;
      return { command: "ROLLBACK", rowCount: 0, oid: 0, fields: [], rows: [] };
    }
    const query = z
      .object({ text: z.string(), values: z.tuple([z.array(z.string())]) })
      .parse(input);
    assert.ok(query.text.includes("pg_backend_pid"));
    assert.deepEqual(query.values, [["work.items"]]);
    fixture.at(40);
    throw Object.assign(new Error("PRIVATE_METADATA_FAILURE"), { code: "53300" });
  });
  const operation = fixture.source.start(
    { variant: "work.test", parameters: [] },
    fixture.context("acquisition-diagnostic:labels:1"),
  );
  const result = assert.rejects(operation.result, /UPSTREAM_ERROR/u);
  try {
    await rollbackEntered.promise;
    assert.equal(fixture.source.snapshot().firstAcquisitionFailure, null);
    fixture.at(400);
  } finally {
    releaseRollback.resolve(undefined);
  }
  assert.deepEqual(await operation.settled, { state: "debt", unknownRemoteOutcomes: 0 });
  await result;
  const witness = fixture.source.snapshot().firstAcquisitionFailure;
  assert.ok(witness);
  assert.equal(witness.stage, "metadata");
  assert.equal(witness.category, "postgres");
  assert.equal(witness.sqlState, "53300");
  assert.equal(witness.elapsedMs, 40);
  assert.equal(witness.remainingMs, 60);
  assert.equal(witness.clientKnown, true);
  assert.equal(witness.identityKnown, false);
  assert.equal(fixture.source.snapshot().businessStatements, 0);
  assert.equal(fixture.source.snapshot().debt, 1);
  assert.equal(fixture.source.snapshot().active, 0);
  assert.equal(fixture.timers.size, 0);
});
