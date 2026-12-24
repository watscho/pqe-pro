import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import type {
  OperationAuthority,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { callContext, deferred, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { callerFailure, PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { flush, ManualClock } from "./helpers.ts";
import { postgresStartupSession } from "./postgres-startup-fixture.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const backendStart = "2026-10-28 00:00:00+00";

function fixture(t: TestContext, capacity = 6) {
  const clock = new ManualClock();
  const sessions = Array.from({ length: capacity + 1 }, (_, index) =>
    postgresStartupSession(t, {
      pid: 101 + index,
      backendStart,
      database: "owned_test",
      role: "owned_reader",
      serverId,
      major: 17,
      serverVersion: "17.11",
      rlsRelations: ["work.items"],
    }),
  );
  const receipts = new Map<string, number>();
  const events: { stage: "begin" | "acquired" | "settle"; index: number }[] = [];
  const reports: SourceSettlement[] = [];
  const connections: { name: string; maximum: number; minimum: number }[] = [];
  let failConnect: number | undefined;
  let failAcquired: number | undefined;
  let failSettle: number | undefined;
  let connectEffect: ((index: number) => void | Promise<void>) | undefined;
  let acquiredEffect: ((index: number) => void | Promise<void>) | undefined;
  const cleanupActions: (() => void)[] = [];
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      assert.equal(sourceId, "data.startup");
      const index = receipts.size;
      receipts.set(context.operationId, index);
      events.push({ stage: "begin", index });
      return { generation, operationId: context.operationId, sourceId };
    },
    async acquired(receipt, identity) {
      const index = receipts.get(receipt.operationId);
      assert.ok(index !== undefined);
      assert.equal(identity.pid, sessions[index]?.client.processID);
      events.push({ stage: "acquired", index });

      if (index === failAcquired) {
        throw new Error("CONTROL_ACQUIRED_ACK_LOST");
      }
      await acquiredEffect?.(index);
    },
    async settle(receipt, report) {
      const index = receipts.get(receipt.operationId);
      assert.ok(index !== undefined);
      events.push({ stage: "settle", index });
      reports.push(report);

      if (index === failSettle) {
        throw new Error("CONTROL_SETTLE_ACK_LOST");
      }
    },
  };
  t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
    const index = connections.length;
    const session = sessions[index];
    assert.ok(session, "No connection may exceed the admitted primary and probe slots");
    assert.deepEqual(events.at(-1), { stage: "begin", index });
    assert.equal(
      sessions.some((entry) => entry.releases.length > 0),
      false,
    );
    connections.push({
      name: z.string().parse(this.options.application_name),
      maximum: z.number().parse(this.options.max),
      minimum: z.number().parse(this.options.min),
    });

    if (index === failConnect) {
      throw new Error("timeout exceeded when trying to connect");
    }
    await connectEffect?.(index);
    return session.client;
  });

  const physical = new PhysicalOperations(authority, clock, generation);
  const source = new PostgresSource(
    {
      id: "data",
      serverId,
      host: "127.0.0.1",
      port: 1,
      database: "owned_test",
      user: "owned_reader",
      password: "unused-controlled-fixture-password",
      servername: "localhost",
      ca: "unused".repeat(16),
      expectedMajor: 17,
      rlsRelations: ["work.items"],
      generation,
      capacity,
      rootReserve: 0,
      maxQueuedTasks: 16,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    },
    [
      {
        id: "work.test",
        text: "SELECT id FROM work.items",
        parameters: z.tuple([]),
        row: z.strictObject({ id: z.string() }),
        maxRows: 1,
        maxBytes: 1024,
      },
    ],
    physical,
  );
  t.after(async () => {
    for (const action of cleanupActions) {
      action();
    }

    clock.advance(1500);
    const debt = physical.snapshot().debt;
    await source.close();
    assert.equal(physical.snapshot().debt, debt);
  });

  return {
    source,
    physical,
    clock,
    sessions,
    events,
    reports,
    connections,
    releaseOnCleanup(action: () => void) {
      cleanupActions.push(action);
    },
    fail(stage: "connect" | "acquired" | "settle", index: number) {
      if (stage === "connect") {
        failConnect = index;
      } else if (stage === "acquired") {
        failAcquired = index;
      } else {
        failSettle = index;
      }
    },
    onAcquired(effect: (index: number) => void | Promise<void>) {
      acquiredEffect = effect;
    },
    beforeConnect(effect: (index: number) => void | Promise<void>) {
      connectEffect = effect;
    },
  };
}

for (const capacity of [1, 2, 3, 4, 5, 6]) {
  void test(`controlled PostgreSQL readiness qualifies all ${capacity} primary slots and the probe before release`, async (t) => {
    const value = fixture(t, capacity);
    const verified = await value.source.verify();

    assert.deepEqual(verified, {
      serverVersion: "17.11",
      driverVersion: "8.23.1",
      protocol: "3.0",
    });
    assert.deepEqual(value.connections, [
      ...Array.from({ length: capacity }, () => ({
        name: `pqe.pro.${generation}`,
        maximum: capacity,
        minimum: capacity,
      })),
      { name: `pqe.probe.${generation}`, maximum: 1, minimum: 1 },
    ]);
    assert.equal(value.source.healthy(), true);
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.equal(value.source.snapshot().controlStatements, 2 * (capacity + 1));
    assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 0 });
    assert.equal(
      new Set(value.reports.map((report) => report.resourceIdentity?.pid)).size,
      capacity + 1,
    );
    assert.ok(value.reports.every((report) => report.state === "settled"));

    for (const [index, session] of value.sessions.entries()) {
      assert.equal(session.queries.length, 2);
      assert.deepEqual(session.releases, index < capacity ? [] : [false]);
    }

    value.clock.advance(2000);
    assert.ok(value.sessions.every((session) => !session.socket.destroyed));
    assert.equal(value.source.healthy(), true);
  });
}

void test("concurrent PostgreSQL readiness calls share original startup work and retain all checkouts", async (t) => {
  const value = fixture(t);
  const entered = deferred<undefined>();
  const proceed = deferred<undefined>();
  value.releaseOnCleanup(() => proceed.resolve(undefined));
  value.onAcquired(async (index) => {
    if (index === 6) {
      entered.resolve(undefined);
      await proceed.promise;
    }
  });
  const first = value.source.verify();
  await entered.promise;
  const second = value.source.verify();
  assert.equal(value.source.healthy(), false);
  assert.equal(value.connections.length, 7);
  assert.ok(value.sessions.every((session) => session.releases.length === 0));
  assert.throws(
    () =>
      value.source.start(
        { variant: "work.test", parameters: [] },
        {
          ...callContext({
            requestId: "startup-not-ready",
            operationId: "startup-not-ready:root",
            tenantId: "tenant-1",
            kind: "root",
            deadlineAtMs: 200,
            signal: new AbortController().signal,
            clock: value.clock,
          }),
          async acquired() {
            assert.fail("An unready source cannot acquire a business resource");
          },
        },
      ),
    /POSTGRES_NOT_READY/u,
  );

  proceed.resolve(undefined);
  const results = await Promise.all([first, second]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(value.connections.length, 7);
  assert.equal(value.events.filter((event) => event.stage === "begin").length, 7);
  assert.equal(value.source.healthy(), true);
});

for (const stage of ["connect", "acquired", "settle"] as const) {
  void test(`PostgreSQL readiness failure at ${stage} stops grants and destroys every held checkout once`, async (t) => {
    const value = fixture(t, 3);
    value.fail(stage, 1);
    await assert.rejects(value.source.verify(), /UNCONFIRMED/u);

    assert.equal(value.source.healthy(), false);
    assert.equal(value.connections.length, 2);
    assert.deepEqual(value.sessions[0]?.releases, [true]);
    assert.deepEqual(value.sessions[1]?.releases, stage === "connect" ? [] : [true]);
    assert.ok(value.sessions.slice(2).every((session) => session.releases.length === 0));
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 1 });
    assert.equal(
      value.reports.at(-1)?.resourceIdentity?.pid,
      stage === "connect" ? undefined : 102,
    );
    if (stage !== "settle") {
      assert.equal(value.reports.at(-1)?.state, "debt");
    }

    const witness = value.source.snapshot().firstAcquisitionFailure;
    if (stage === "settle") {
      assert.equal(witness, null, "A later settlement failure is not an acquisition failure");
    } else {
      assert.ok(witness);
      assert.equal(witness.stage, stage === "connect" ? "pool_checkout" : "acquired_ack");
      assert.equal(witness.category, stage === "connect" ? "pool_timeout" : "unknown");
      assert.equal(witness.clientKnown, stage !== "connect");
      assert.equal(witness.identityKnown, stage !== "connect");
      assert.equal(witness.cleanupForced, false);
      assert.equal(Object.isFrozen(witness), true);
    }
  });
}

void test("startup metadata failure retains its original sanitized witness and unidentified debt", async (t) => {
  const value = fixture(t, 2);
  const session = value.sessions[1];
  assert.ok(session);
  session.beforeReply((phase) => {
    assert.equal(phase, "metadata");
    value.clock.advance(40);
    throw Object.assign(new Error("PRIVATE_STARTUP_QUERY_AND_CREDENTIALS"), { code: "53300" });
  });

  await assert.rejects(value.source.verify(), /POSTGRES_STARTUP_UNCONFIRMED/u);
  const witness = value.source.snapshot().firstAcquisitionFailure;
  assert.ok(witness);
  assert.equal(witness.stage, "metadata");
  assert.equal(witness.category, "postgres");
  assert.equal(witness.sqlState, "53300");
  assert.equal(witness.elapsedMs, 40);
  assert.equal(witness.remainingMs, 1460);
  assert.equal(witness.clientKnown, true);
  assert.equal(witness.identityKnown, false);
  assert.doesNotMatch(JSON.stringify(witness), /PRIVATE|credentials|password|stack/u);
  assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 1 });
  assert.equal(value.reports.at(-1)?.resourceIdentity, undefined);
  assert.equal(value.reports.at(-1)?.state, "debt");
  assert.deepEqual(session.releases, [true]);
  assert.equal(value.source.healthy(), false);
  assert.equal(value.source.snapshot().businessStatements, 0);
});

for (const policy of ["readonly", "qualified"] as const) {
  void test(`PostgreSQL startup ${policy} rejection retains the validated physical identity`, async (t) => {
    const value = fixture(t, 2);
    const rejected = value.sessions[1];
    assert.ok(rejected);
    if (policy === "readonly") {
      rejected.facts.readonly = "off";
    } else {
      rejected.facts.qualified = false;
    }

    await assert.rejects(value.source.verify(), /POSTGRES_STARTUP_UNCONFIRMED/u);
    assert.equal(value.source.healthy(), false);
    assert.equal(value.reports.at(-1)?.state, "debt");
    assert.equal(value.reports.at(-1)?.resourceIdentity?.pid, rejected.client.processID);
    assert.deepEqual(value.sessions[0]?.releases, [true]);
    assert.deepEqual(rejected.releases, [true]);
    assert.equal(value.source.snapshot().businessStatements, 0);
    const witness = value.source.snapshot().firstAcquisitionFailure;
    assert.ok(witness);
    assert.equal(witness.stage, "startup_policy");
    assert.equal(witness.identityKnown, true);
  });
}

void test("expired PostgreSQL startup still observes the original acquired acknowledgement", async (t) => {
  const value = fixture(t, 2);
  const entered = deferred<undefined>();
  const proceed = deferred<undefined>();
  value.releaseOnCleanup(() => proceed.resolve(undefined));
  value.onAcquired(async (index) => {
    if (index === 2) {
      entered.resolve(undefined);
      await proceed.promise;
    }
  });
  let settled = false;
  const original = value.source.verify();
  void original.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const rejection = assert.rejects(original, /POSTGRES_STARTUP_UNCONFIRMED/u);
  await entered.promise;
  value.clock.advance(1501);
  await flush();
  assert.equal(settled, false);
  assert.equal(value.source.healthy(), false);
  assert.ok(value.sessions.every((session) => session.releases.length === 0));
  assert.deepEqual(
    value.sessions.map((session) => session.socket.destroyed),
    [false, false, true],
  );

  proceed.resolve(undefined);
  await rejection;
  assert.ok(
    value.sessions.every(
      (session) => session.releases.length === 1 && session.releases[0] === true,
    ),
  );
  assert.equal(value.reports.at(-1)?.resourceIdentity?.pid, 103);
  assert.equal(value.reports.at(-1)?.state, "debt");
  assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 1 });
});

void test("an earlier qualified socket failing during warmup prevents atomic readiness", async (t) => {
  const value = fixture(t, 2);
  value.onAcquired((index) => {
    if (index === 2) {
      value.sessions[0]?.socket.destroy();
    }
  });

  await assert.rejects(value.source.verify(), /POSTGRES_SESSION_UNVERIFIED/u);
  assert.equal(value.source.healthy(), false);
  assert.ok(
    value.sessions.every(
      (session) => session.releases.length === 1 && session.releases[0] === true,
    ),
  );
  assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 0 });
});

for (const blocked of ["metadata", "policy"] as const) {
  void test(`a never-reply PostgreSQL startup ${blocked} query is cut off without releasing debt`, async (t) => {
    const value = fixture(t, 2);
    const session = value.sessions[1];
    assert.ok(session);
    const entered = deferred<undefined>();
    const destroy = t.mock.method(session.socket, "destroy");
    session.beforeReply((phase) => {
      if (phase !== blocked) {
        return;
      }

      entered.resolve(undefined);
      return new Promise<undefined>((_resolve, reject) => {
        session.socket.once("close", () => reject(new Error("CONTROLLED_TRANSPORT_CLOSED")));
      });
    });
    const original = value.source.verify();
    const rejection = assert.rejects(original, /POSTGRES_STARTUP_UNCONFIRMED/u);
    await entered.promise;
    const joined = assert.rejects(value.source.verify(), /POSTGRES_STARTUP_UNCONFIRMED/u);
    assert.equal(value.source.healthy(), false);
    assert.equal(value.source.snapshot().controlStatements, blocked === "metadata" ? 3 : 4);
    let closed = false;
    const closing = value.source.close();
    void closing.then(() => {
      closed = true;
    });
    await flush();
    assert.equal(closed, false, "Close observes the original startup query before ending pools");

    value.clock.advance(1500);
    assert.equal(session.socket.destroyed, true);
    await Promise.all([rejection, joined, closing]);

    // Node's TLS wrapper may re-enter destroy() without an error during its own cleanup.
    // Count the source-owned deadline signal separately from that idempotent runtime path.
    const deadlineSignals = () =>
      destroy.mock.calls.filter((call) => {
        const error = call.arguments[0];
        return error instanceof Error && error.message === "POSTGRES_STARTUP_DEADLINE";
      }).length;
    assert.equal(deadlineSignals(), 1);
    assert.equal(value.connections.length, 2);
    assert.equal(value.source.healthy(), false);
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.deepEqual(value.sessions[0]?.releases, [true]);
    assert.deepEqual(session.releases, [true]);
    assert.deepEqual(value.sessions[2]?.releases, []);
    assert.equal(value.reports.at(-1)?.state, "debt");
    assert.equal(
      value.reports.at(-1)?.resourceIdentity?.pid,
      blocked === "policy" ? 102 : undefined,
    );
    assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 1 });
    const witness = value.source.snapshot().firstAcquisitionFailure;
    assert.ok(witness);
    assert.equal(witness.stage, blocked === "metadata" ? "metadata" : "startup_policy");
    assert.equal(witness.identityKnown, blocked === "policy");
    assert.equal(witness.cleanupForced, true);
    assert.equal(witness.elapsedMs, 1500);
    assert.equal(witness.remainingMs, 0);
    await value.source.close();
    assert.equal(value.physical.snapshot().debt, 1);
    value.clock.advance(2000);
    assert.equal(deadlineSignals(), 1);
  });
}

void test("a late PostgreSQL startup checkout is destroyed without metadata or further grants", async (t) => {
  const value = fixture(t, 2);
  const entered = deferred<undefined>();
  const proceed = deferred<undefined>();
  value.releaseOnCleanup(() => proceed.resolve(undefined));
  value.beforeConnect(async (index) => {
    assert.equal(index, 0);
    entered.resolve(undefined);
    await proceed.promise;
  });
  const original = value.source.verify();
  const rejection = assert.rejects(original, /POSTGRES_STARTUP_UNCONFIRMED/u);
  await entered.promise;
  value.clock.advance(1501);
  let closed = false;
  const closing = value.source.close();
  void closing.then(() => {
    closed = true;
  });
  await flush();
  assert.equal(closed, false);

  proceed.resolve(undefined);
  await Promise.all([rejection, closing]);
  assert.equal(value.connections.length, 1);
  assert.equal(value.sessions[0]?.queries.length, 0);
  assert.deepEqual(value.sessions[0]?.releases, [true]);
  assert.ok(value.sessions.slice(1).every((session) => session.releases.length === 0));
  assert.equal(value.source.healthy(), false);
  assert.equal(value.source.snapshot().businessStatements, 0);
  assert.equal(value.reports.at(-1)?.state, "debt");
  assert.equal(value.reports.at(-1)?.resourceIdentity, undefined);
  assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 1 });
});

const withCode = (code: string, message = "private detail") =>
  Object.assign(new Error(message), { code });
for (const [facts, reason] of [
  [{ marker: "", version: 180000 }, "POSTGRES_IDENTITY_OR_ROLE_GUARD: serverId, expectedMajor"],
  [{ database: "other", role: "other" }, "POSTGRES_IDENTITY_OR_ROLE_GUARD: database, user"],
  [
    { rolsuper: true, rolbypassrls: true },
    "POSTGRES_IDENTITY_OR_ROLE_GUARD: NOSUPERUSER, NOBYPASSRLS",
  ],
  [{ readonly: "off" }, "POSTGRES_IDENTITY_OR_ROLE_GUARD: read-only transactions"],
  [{ qualified: false }, "POSTGRES_FORCE_RLS_GUARD: one of work.items"],
  [{ pid: 999 }, "DIRECT_POSTGRES_BACKEND_REQUIRED"],
] as const) {
  void test(`startup names what differs: ${reason}`, async (t) => {
    const value = fixture(t, 1);
    Object.assign(value.sessions[0]?.facts ?? {}, facts);
    await assert.rejects(value.source.verify(), (error) => {
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.deepEqual(
        [error.message, error.cause.message],
        ["POSTGRES_STARTUP_UNCONFIRMED", reason],
      );
      return true;
    });
  });
}
for (const [failure, reason] of [
  [withCode("ECONNREFUSED"), "ECONNREFUSED"],
  [withCode("ERR_TLS_CERT_ALTNAME_INVALID"), "ERR_TLS_CERT_ALTNAME_INVALID"],
  [
    withCode("28P01", "password authentication failed"),
    "SQLSTATE 28P01: password authentication failed",
  ],
  [withCode("3D000", "no database"), "SQLSTATE 3D000: no database"],
  [withCode("42P01", "no pqe_meta.identity"), "SQLSTATE 42P01: no pqe_meta.identity"],
  [withCode("53300"), "SQLSTATE 53300"],
  [
    new Error("The server does not support SSL connections"),
    "The server does not support SSL connections",
  ],
  [new Error("timeout exceeded when trying to connect"), "timeout exceeded when trying to connect"],
  [new Error("private detail"), "UNKNOWN"],
] as const) {
  void test(`startup says why a connection failed: ${reason}`, async (t) => {
    const value = fixture(t, 1);
    value.beforeConnect(() => {
      throw failure;
    });
    await assert.rejects(value.source.verify(), (error) => {
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.equal(error.cause.message, reason);
      return true;
    });
  });
}

void test("a failed statement tells the breaker whether the server or the statement is at fault", () => {
  for (const [failure, code, category] of [
    [withCode("ECONNRESET"), "UPSTREAM_ERROR", "transport"],
    [withCode("EPIPE"), "UPSTREAM_ERROR", "transport"],
    [withCode("POSTGRES_SESSION_CHANGED"), "UPSTREAM_ERROR", "transport"],
    [withCode("53300"), "UPSTREAM_ERROR", "server"],
    [withCode("57P01"), "UPSTREAM_ERROR", "server"],
    [withCode("XX000"), "UPSTREAM_ERROR", "server"],
    [withCode("22P02"), "UPSTREAM_ERROR", "rejected"],
    [withCode("42703"), "UPSTREAM_ERROR", "rejected"],
    [new TaskFailure("INVALID_RESULT"), "INVALID_RESULT", "invalid_response"],
    [new TaskFailure("RESPONSE_LIMIT"), "RESPONSE_LIMIT", "invalid_response"],
  ] as const) {
    const seen = callerFailure(failure);
    assert.ok(seen instanceof SourceFailure);
    assert.deepEqual([seen.code, seen.category], [code, category]);
    // Only a wrong statement has a reason; every other failure is telemetry's.
    assert.equal(seen.cause !== undefined, failure.code === "42703");
  }
  assert.equal(callerFailure(new TaskFailure("GROUP_TIMEOUT")) instanceof SourceFailure, false);
});
