import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Pool, Query, type PoolClient } from "pg";
import { z } from "zod";
import { PostgresSessionInventory } from "../src/execution/infrastructure/postgres/session-inventory.ts";
import { PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import { settlementSchema } from "../src/execution/domain/control-contracts.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import { callContext, deferred, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { ManualClock, flush } from "./helpers.ts";
import { postgresStartupSession } from "./postgres-startup-fixture.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const backendStart = "2026-10-30 00:00:00+00";

class TrackedClock extends ManualClock {
  pending = 0;

  override schedule(callback: () => void, ms: number): () => void {
    this.pending++;
    let active = true;
    const dispose = () => {
      if (active) {
        active = false;
        this.pending--;
      }
    };
    const stop = super.schedule(() => {
      dispose();
      callback();
    }, ms);

    return () => {
      dispose();
      stop();
    };
  }
}

function context(clock: ManualClock, label: string, controller = new AbortController()) {
  return callContext({
    requestId: label,
    operationId: `${label}:authorization`,
    tenantId: label,
    kind: "authorization",
    deadlineAtMs: clock.now() + 200,
    signal: controller.signal,
    clock,
  });
}

void test("six registered slots reject duplicate seeds and retain each loan until physical settlement and release", async () => {
  const clock = new TrackedClock();
  const inventory = new PostgresSessionInventory<{ readonly pid: number }>(6, 1, 0, clock);
  const values = Array.from({ length: 6 }, (_, index) => Object.freeze({ pid: index + 1 }));
  const first = values[0];
  assert.ok(first);
  assert.throws(() => inventory.seed([first, first, first, first, first, first]), /SEED_REJECTED/u);
  assert.deepEqual(inventory.values(), []);
  inventory.seed(values);
  const loans = await Promise.all(
    values.map((_, index) => inventory.reserve(context(clock, `loan-${index}`))),
  );
  assert.equal(new Set(loans.map((loan) => loan.value)).size, 6);
  assert.deepEqual(inventory.snapshot(), { total: 6, idle: 0, queued: 0 });
  for (const loan of loans) {
    loan.borrow();
  }

  let granted = false;
  const queued = inventory.reserve(context(clock, "queued"));
  void queued.then(() => {
    granted = true;
  });
  await assert.rejects(inventory.reserve(context(clock, "overflow")), /OVERLOADED/u);
  const loan = loans[0];
  assert.ok(loan);
  loan.release();
  await flush();
  assert.equal(granted, false);
  loan.settled();
  await flush();
  assert.equal(granted, false);
  assert.equal(inventory.active, 6);
  loan.release();
  loan.release();
  const next = await queued;
  assert.equal(next.value, first);
  next.release();
  for (const current of loans.slice(1)) {
    current.settled();
    current.release();
  }

  assert.deepEqual(inventory.snapshot(), { total: 6, idle: 6, queued: 0 });
  assert.equal(inventory.active, 0);
  assert.equal(clock.pending, 0);
});

void test("vacant creation reservations consume the same six slots and publish only explicit clean adoption", async () => {
  const clock = new TrackedClock();
  const inventory = new PostgresSessionInventory<{ readonly pid: number }>(6, 0, 0, clock);
  const loans = await Promise.all(
    Array.from({ length: 6 }, (_, index) => inventory.reserve(context(clock, `new-${index}`))),
  );
  for (const loan of loans) {
    assert.equal(loan.value, undefined);
    loan.borrow();
    loan.beginCreation();
  }

  assert.deepEqual(inventory.snapshot(), { total: 6, idle: 0, queued: 0 });
  await assert.rejects(inventory.reserve(context(clock, "seventh")), /OVERLOADED/u);
  const first = loans[0];
  assert.ok(first);
  first.adopt(Object.freeze({ pid: 17 }));
  assert.throws(() => first.adopt({ pid: 18 }), /ADOPTION_REJECTED/u);
  first.settled();
  first.release();
  const registered = await inventory.reserve(context(clock, "registered"));
  assert.deepEqual(registered.value, { pid: 17 });
  registered.release();
  for (const loan of loans.slice(1)) {
    assert.equal(loan.discard(), undefined);
    loan.settled();
    loan.release();
  }

  assert.deepEqual(inventory.snapshot(), { total: 1, idle: 1, queued: 0 });
  assert.equal(clock.pending, 0);
});

void test("aborted, expired and already granted late local waiters cannot receive a usable slot", async () => {
  const clock = new TrackedClock();
  const inventory = new PostgresSessionInventory<object>(1, 2, 0, clock);
  inventory.seed([Object.freeze({ pid: 17 })]);
  const held = await inventory.reserve(context(clock, "held"));
  const controller = new AbortController();
  const reason = new TaskFailure("CANCELLED");
  const aborted = inventory.reserve(context(clock, "aborted", controller));
  const abortedResult = assert.rejects(aborted, (error: unknown) => error === reason);
  const expired = inventory.reserve(context(clock, "expired"));
  const expiredResult = assert.rejects(
    expired,
    (error: unknown) => error instanceof TaskFailure && error.code === "DEADLINE_EXCEEDED",
  );
  controller.abort(reason);
  clock.advance(200);
  await Promise.all([abortedResult, expiredResult]);
  held.release();
  assert.equal(inventory.active, 0);
  assert.equal(clock.pending, 0);
  const late = inventory.reserve(context(clock, "late"));
  const lateResult = assert.rejects(late, /DEADLINE_EXCEEDED/u);
  clock.advance(200);
  await lateResult;
  assert.equal(inventory.active, 0);
  assert.deepEqual(inventory.snapshot(), { total: 1, idle: 1, queued: 0 });
});

for (const reason of [undefined, new TaskFailure("DEADLINE_EXCEEDED")]) {
  void test(`queued inventory cancellation normalizes ${reason?.code ?? "default AbortError"} without granting a slot`, async () => {
    const clock = new TrackedClock();
    const inventory = new PostgresSessionInventory<object>(1, 1, 0, clock);
    inventory.seed([Object.freeze({ pid: 17 })]);
    const held = await inventory.reserve(context(clock, "held"));
    const controller = new AbortController();
    const rejected = assert.rejects(
      inventory.reserve(context(clock, "queued", controller)),
      (error: unknown) => {
        assert.ok(error instanceof TaskFailure);
        assert.equal(error.code, reason?.code ?? "CANCELLED");
        if (reason) {
          assert.equal(error, reason);
        }
        return true;
      },
    );

    controller.abort(reason);
    await rejected;
    assert.equal(inventory.active, 1);
    assert.deepEqual(inventory.snapshot(), { total: 1, idle: 0, queued: 0 });
    held.release();
    assert.equal(clock.pending, 0);
    assert.deepEqual(inventory.snapshot(), { total: 1, idle: 1, queued: 0 });
  });
}

void test("draining rejects new borrows while original cleanup and retained-ticket shutdown remain owned", async () => {
  const clock = new TrackedClock();
  const inventory = new PostgresSessionInventory<object>(2, 1, 0, clock);
  const values = [{ pid: 1 }, { pid: 2 }];
  inventory.seed(values);
  const reserved = await inventory.reserve(context(clock, "reserved"));
  const borrowed = await inventory.reserve(context(clock, "borrowed"));
  borrowed.borrow();
  const waiting = assert.rejects(inventory.reserve(context(clock, "waiting")), /DRAINING/u);
  inventory.drain();
  await waiting;
  assert.throws(() => reserved.borrow(), /ALREADY_USED/u);
  assert.equal(borrowed.discard(), values[1]);
  borrowed.settled();
  assert.deepEqual(inventory.takeAll(), [values[0]]);
  assert.equal(
    inventory.active,
    2,
    "Closing transports does not release retained ownership tickets",
  );
  assert.throws(() => reserved.borrow(), /ALREADY_USED/u);
  reserved.release();
  borrowed.release();
  borrowed.release();
  assert.equal(inventory.active, 0);
  assert.equal(clock.pending, 0);
  await assert.rejects(inventory.reserve(context(clock, "closed")), /DRAINING/u);
});

async function sourceFixture(t: TestContext, capacity = 1) {
  const clock = new TrackedClock();
  const events: string[] = [];
  let absence = true;
  let ordinaryIntent = false;
  let enforceIntent = false;
  let poolEnds = 0;
  let beforeReply: ((statement: string) => Promise<void>) | undefined;
  const releases: (() => void)[] = [];
  const originals: Promise<unknown>[] = [];
  const own = (operation: SourceOperation): SourceOperation => {
    originals.push(operation.result, operation.settled);
    void operation.result.catch(() => {
      /* The same original is observed during fixture cleanup. */
    });
    return operation;
  };
  function session(pid: number) {
    const value = postgresStartupSession(t, {
      pid,
      backendStart,
      database: "owned_test",
      role: "owned_reader",
      serverId,
      major: 17,
      serverVersion: "17.11",
      rlsRelations: ["work.items"],
    });
    const business: string[] = [];
    let tenant = "unset";
    let queries = 0;
    t.mock.method(value.client, "query", (raw: unknown) => {
      queries++;
      if (raw instanceof Query) {
        business.push(tenant);
        events.push(`business:${pid}`);
        queueMicrotask(() => {
          raw.emit("row", { tenant });
          raw.emit("end");
        });
        return raw;
      }

      const query =
        typeof raw === "string"
          ? { text: raw, values: undefined }
          : z.object({ text: z.string(), values: z.array(z.unknown()).optional() }).parse(raw);
      events.push(
        `sql:${pid}:${query.text.startsWith("SELECT set_config") ? "scope" : query.text}`,
      );
      let rows: readonly Record<string, unknown>[] = [];
      if (query.text.includes("pg_backend_pid()")) {
        rows = [{ ...value.facts }];
      } else if (query.text.includes("NOT EXISTS(SELECT 1 FROM pg_stat_activity")) {
        rows = [{ marker: serverId, absent: absence }];
      } else if (query.text.includes("AS qualified")) {
        rows = [{ qualified: true }];
      } else if (query.text.includes("set_config('pqe.tenant_id'")) {
        tenant = z.tuple([z.string(), z.string(), z.string()]).parse(query.values)[0];
      } else {
        assert.ok(query.text === "BEGIN READ ONLY" || query.text === "ROLLBACK");
      }

      const result = {
        command: "SELECT",
        rowCount: rows.length,
        oid: 0,
        fields: [],
        rows,
      };

      if (beforeReply) {
        return beforeReply(query.text).then(() => result);
      }

      return Promise.resolve(result);
    });

    return { ...value, business, queries: () => queries };
  }

  const business = Array.from({ length: capacity }, (_, index) => session(101 + index));
  const probe = session(201);
  const connections: PoolClient[] = business.map((value) => value.client);
  let connects = 0;
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(call, sourceId) {
      return { generation, sourceId, operationId: call.operationId };
    },
    async acquired() {
      events.push("durable-registration");
    },
    async settle() {
      events.push("durable-physical-settlement");
    },
  };
  const physical = new PhysicalOperations(authority, clock, generation);
  t.mock.method(Pool.prototype, "connect", function (this: Pool) {
    connects++;
    if (z.string().parse(this.options.application_name).startsWith("pqe.probe.")) {
      return Promise.resolve(probe.client);
    }
    if (enforceIntent) {
      assert.equal(
        ordinaryIntent,
        true,
        "A vacant slot cannot connect before its ordinary durable intent",
      );
    }

    const next = connections.shift();
    assert.ok(next, "No connection outside the explicitly owned slot inventory is permitted");
    const pid = z.number().int().positive().parse(Reflect.get(next, "processID"));
    events.push(`connect:${pid}`);
    return Promise.resolve(next);
  });
  t.mock.method(Pool.prototype, "end", () => {
    poolEnds++;
    return Promise.resolve();
  });
  const source = new PostgresSource(
    {
      id: "data",
      serverId,
      host: "127.0.0.1",
      port: 1,
      database: "owned_test",
      user: "owned_reader",
      password: "unused",
      servername: "localhost",
      ca: "unused".repeat(16),
      expectedMajor: 17,
      rlsRelations: ["work.items"],
      generation,
      capacity,
      rootReserve: 0,
      maxQueuedTasks: 2,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    },
    [
      {
        id: "tenant",
        text: "SELECT current_setting('pqe.tenant_id') AS tenant",
        parameters: z.tuple([]),
        row: z.strictObject({ tenant: z.string() }),
        maxRows: 1,
        maxBytes: 1024,
      },
    ],
    physical,
  );
  const input = { variant: "tenant", parameters: [] };
  t.after(async () => {
    for (const release of releases) {
      release();
    }

    await source.close();
    await Promise.allSettled(originals);
  });
  await source.verify();

  return {
    source,
    physical,
    clock,
    events,
    business,
    probe,
    input,
    session,
    own,
    beforeReply(effect: (statement: string) => Promise<void>) {
      beforeReply = effect;
    },
    gate() {
      const gate = deferred<undefined>();
      releases.push(() => gate.resolve(undefined));
      return gate;
    },
    connects: () => connects,
    poolEnds: () => poolEnds,
    noAbsence() {
      absence = false;
    },
    requireOrdinaryIntent() {
      enforceIntent = true;
    },
    ordinaryIntent() {
      ordinaryIntent = true;
      events.push("ordinary-intent");
    },
    enqueue(client: PoolClient) {
      connections.push(client);
    },
    async vacate() {
      const call = context(clock, "vacate");
      const operation = own(
        source.start(input, {
          ...call,
          async acquired() {
            throw new TaskFailure("CANCELLED");
          },
        }),
      );
      const rejection = assert.rejects(operation.result, /CANCELLED/u);
      assert.equal((await operation.settled).state, "settled");
      await rejection;
      assert.equal(source.healthy(), true);
    },
  };
}

for (const cutoff of ["deadline", "signal", "cancel"] as const) {
  void test(`PostgresSource ${cutoff} during BEGIN skips tenant SQL and owns rollback before settlement`, async (t) => {
    const value = await sourceFixture(t);
    const controller = new AbortController();
    const call = context(value.clock, "begin-cutoff", controller);
    const beginReached = value.gate();
    const beginReply = value.gate();
    const rollbackReached = value.gate();
    const rollbackReply = value.gate();
    value.beforeReply(async (statement) => {
      if (statement === "BEGIN READ ONLY") {
        beginReached.resolve(undefined);
        await beginReply.promise;
      }

      if (statement === "ROLLBACK") {
        rollbackReached.resolve(undefined);
        await rollbackReply.promise;
      }
    });

    const operation = value.own(
      value.source.start(value.input, {
        ...call,
        async acquired() {
          value.events.push("cutoff-acquired");
        },
      }),
    );
    const rejection = assert.rejects(
      operation.result,
      cutoff === "deadline" ? /DEADLINE_EXCEEDED/u : /CANCELLED/u,
    );
    let settled = false;
    void operation.settled.then(() => {
      settled = true;
    });
    await beginReached.promise;
    assert.ok(value.events.includes("cutoff-acquired"));

    if (cutoff === "deadline") {
      // Advance monotonic time without delivering the scheduled abort callback.
      value.clock.value = call.deadlineAtMs + 1;
    } else if (cutoff === "signal") {
      controller.abort(new TaskFailure("CANCELLED"));
    } else {
      operation.cancel(new TaskFailure("CANCELLED"));
    }

    beginReply.resolve(undefined);
    await rollbackReached.promise;
    assert.equal(settled, false);
    assert.equal(value.source.snapshot().active, 1);
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.equal(
      value.events.some((event) => event.endsWith(":scope")),
      false,
    );
    assert.equal(controller.signal.aborted, cutoff === "signal");
    rollbackReply.resolve(undefined);

    assert.equal((await operation.settled).state, "settled");
    await rejection;
    assert.equal(value.source.snapshot().active, 0);
    assert.equal(value.source.snapshot().debt, 0);
    assert.equal(value.source.snapshot().cancelRequests, 0);
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.equal(value.clock.pending, 0);
  });
}

for (const cutoff of ["deadline", "cancellation"]) {
  for (const settlementFailure of [false, true]) {
    void test(`PostgresSource and SourceFacades ${cutoff} before the first microtask ${settlementFailure ? "retain an unacknowledged" : "settle the exact"} registered loan without I/O`, async (t) => {
      const value = await sourceFixture(t);
      const controller = new AbortController();
      const acknowledgement = value.gate();
      const settling = deferred<undefined>();
      const observations: SourceObservation[] = [];
      const reports: SourceSettlement[] = [];
      const beforeConnects = value.connects();
      const beforeQueries = [...value.business, value.probe].map((client) => client.queries());
      const reserve = value.source.reserve.bind(value.source);
      let operation: SourceOperation | undefined;
      let reservedIdentity: Readonly<Record<string, string | number>> | undefined;
      let releases = 0;

      t.mock.method(value.source, "reserve", async (call: CallContext) => {
        const ticket = await reserve(call);
        reservedIdentity = ticket.registeredIdentity;

        return Object.freeze({
          ...(reservedIdentity ? { registeredIdentity: reservedIdentity } : {}),
          start(input: unknown, operationContext: SourceContext) {
            operation = value.own(ticket.start(input, operationContext));
            if (cutoff === "deadline") {
              value.clock.advance(operationContext.remainingMs());
            } else {
              controller.abort(new TaskFailure("CANCELLED"));
            }

            return operation;
          },
          release() {
            releases++;
            ticket.release();
          },
        });
      });

      const authority: OperationAuthority = {
        healthy: () => true,
        async begin() {
          assert.fail("An existing identity must use the registered acknowledgement");
        },
        async beginRegistered(call, sourceId, identity) {
          assert.deepEqual(identity, reservedIdentity);
          return { generation, sourceId, operationId: call.operationId };
        },
        async acquired() {
          assert.fail("A no-I/O original must not acquire another resource");
        },
        async settle(_receipt, report) {
          reports.push(report);
          settling.resolve(undefined);
          await acknowledgement.promise;
          if (settlementFailure) {
            throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE");
          }
        },
      };
      const sources = new SourceFacades([value.source], value.clock, authority);
      const call = context(value.clock, "composed-no-io", controller);
      const scoped = sources.context(
        call,
        {
          tenantId: call.tenantId,
          principalId: "principal-a",
          authScopeVersion: "v1",
          context: null,
        },
        null,
        ["data"],
        1,
        (observation) => observations.push(observation),
      );
      const rejection = assert.rejects(
        scoped.call("data", value.input, z.array(z.strictObject({ tenant: z.string() }))),
        (error: unknown) =>
          error instanceof TaskFailure &&
          error.code === (cutoff === "deadline" ? "UPSTREAM_TIMEOUT" : "CANCELLED"),
      );

      await settling.promise;
      await rejection;
      assert.ok(operation);
      await assert.rejects(
        operation.result,
        (error: unknown) =>
          error instanceof TaskFailure &&
          error.code === (cutoff === "deadline" ? "DEADLINE_EXCEEDED" : "CANCELLED"),
      );
      const physical = await operation.settled;
      assert.deepEqual(physical.localDispatch, {
        state: "not_started",
        resourceIdentity: reservedIdentity,
      });
      assert.equal(physical.state, "settled");
      assert.deepEqual(reports, [{ state: "settled", unknownRemoteOutcomes: 0 }]);
      assert.deepEqual(settlementSchema.parse(reports[0]), reports[0]);
      assert.equal(releases, 0);
      assert.equal(sources.snapshot()[0]?.active, 1);
      assert.equal(value.source.snapshot().pool.idle, 0);

      acknowledgement.resolve(undefined);
      assert.equal(observations.length, 1);
      assert.equal(
        (await observations[0]?.settlement)?.state,
        settlementFailure ? "debt" : "settled",
      );
      assert.equal(releases, settlementFailure ? 0 : 1);
      assert.equal(sources.snapshot()[0]?.active, settlementFailure ? 1 : 0);
      assert.equal(sources.snapshot()[0]?.debt, settlementFailure ? 1 : 0);
      assert.equal(sources.healthy, !settlementFailure);
      assert.equal(value.source.snapshot().pool.idle, settlementFailure ? 0 : 1);
      assert.equal(value.source.snapshot().businessStatements, 0);
      assert.equal(value.source.snapshot().debt, 0);
      assert.equal(value.connects(), beforeConnects);
      assert.deepEqual(
        [...value.business, value.probe].map((client) => client.queries()),
        beforeQueries,
      );
      assert.equal(value.clock.pending, 0);
    });
  }
}

void test("PostgreSQL reserve claims six existing identities locally without Pool.connect or SQL", async (t) => {
  const value = await sourceFixture(t, 6);
  const beforeConnects = value.connects();
  const beforeQueries = value.business.map((client) => client.queries());
  const tickets = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      value.source.reserve(context(value.clock, `local-${index}`)),
    ),
  );
  assert.equal(value.connects(), beforeConnects);
  assert.deepEqual(
    value.business.map((client) => client.queries()),
    beforeQueries,
  );
  assert.equal(new Set(tickets.map((ticket) => ticket.registeredIdentity?.pid)).size, 6);
  assert.ok(tickets.every((ticket) => Object.isFrozen(ticket.registeredIdentity)));
  assert.deepEqual(value.source.snapshot().pool, { total: 6, idle: 0, queued: 0 });
  for (const ticket of tickets) {
    ticket.release();
  }
  assert.deepEqual(value.source.snapshot().pool, { total: 6, idle: 6, queued: 0 });
  assert.equal(value.clock.pending, 0);
});

void test("source reservation cancellation and deadlines never grant late or open a replacement behind a held checkout", async (t) => {
  const value = await sourceFixture(t);
  const held = await value.source.reserve(context(value.clock, "held"));
  const before = value.connects();
  const beforeQueries = value.business[0]?.queries();
  const controller = new AbortController();
  const aborted = assert.rejects(
    value.source.reserve(context(value.clock, "aborted", controller)),
    (error: unknown) => error instanceof TaskFailure && error.code === "CANCELLED",
  );
  const expired = assert.rejects(
    value.source.reserve(context(value.clock, "expired")),
    (error: unknown) => error instanceof TaskFailure && error.code === "DEADLINE_EXCEEDED",
  );
  controller.abort(new TaskFailure("CANCELLED"));
  value.clock.advance(200);
  await Promise.all([aborted, expired]);
  held.release();
  const late = value.source.reserve(context(value.clock, "late"));
  const lateResult = assert.rejects(late, /DEADLINE_EXCEEDED/u);
  value.clock.advance(200);
  await lateResult;
  assert.equal(value.connects(), before);
  assert.equal(value.business[0]?.queries(), beforeQueries);
  assert.deepEqual(value.source.snapshot().pool, { total: 1, idle: 1, queued: 0 });
  assert.equal(value.clock.pending, 0);
});

void test("an exact single-use ticket retains its backend through the acquired original and physical settlement until release", async (t) => {
  const value = await sourceFixture(t);
  const call = context(value.clock, "tenant-1");
  const ticket = await value.source.reserve(call);
  assert.equal(Reflect.set(ticket.registeredIdentity ?? {}, "pid", 999), false);
  const ack = value.gate();
  const entered = deferred<undefined>();
  const operationContext: SourceContext = {
    ...call,
    async acquired(identity) {
      assert.deepEqual(identity, ticket.registeredIdentity);
      entered.resolve(undefined);
      await ack.promise;
    },
  };
  assert.throws(
    () => ticket.start(value.input, { ...operationContext, operationId: "foreign:authorization" }),
    /CONTEXT_REJECTED/u,
  );
  const operation = value.own(ticket.start(value.input, operationContext));
  assert.throws(() => ticket.start(value.input, operationContext), /CONTEXT_REJECTED/u);
  await entered.promise;
  ticket.release();
  assert.equal(value.source.snapshot().businessStatements, 0);
  let granted = false;
  const queued = value.source.reserve(context(value.clock, "tenant-2"));
  void queued.then(() => {
    granted = true;
  });
  ack.resolve(undefined);
  assert.deepEqual(await operation.result, [{ tenant: "tenant-1" }]);
  assert.equal((await operation.settled).state, "settled");
  await flush();
  assert.equal(granted, false);
  assert.equal(value.source.snapshot().pool.idle, 0);
  ticket.release();
  const next = await queued;
  assert.deepEqual(next.registeredIdentity, ticket.registeredIdentity);
  const nextCall = context(value.clock, "tenant-2");
  const second = value.own(
    next.start(value.input, {
      ...nextCall,
      async acquired() {
        // This controlled fixture has no remote coordination acknowledgement.
      },
    }),
  );
  assert.deepEqual(await second.result, [{ tenant: "tenant-2" }]);
  assert.equal((await second.settled).state, "settled");
  next.release();
  ticket.release();
  assert.equal(value.connects(), 2);
  assert.deepEqual(value.business[0]?.business, ["tenant-1", "tenant-2"]);
  assert.deepEqual(value.source.snapshot().pool, { total: 1, idle: 1, queued: 0 });
  assert.equal(value.clock.pending, 0);
});

void test("a registered driver binding changed while acknowledging acquisition cannot dispatch business SQL", async (t) => {
  const value = await sourceFixture(t);
  const call = context(value.clock, "changed-before-business");
  const ticket = await value.source.reserve(call);
  const client = value.business[0];
  assert.ok(client);
  const operation = value.own(
    ticket.start(value.input, {
      ...call,
      async acquired(identity) {
        assert.deepEqual(identity, ticket.registeredIdentity);
        Reflect.set(client.client, "secretKey", 18);
      },
    }),
  );
  await assert.rejects(operation.result, /UPSTREAM_ERROR/u);
  assert.equal((await operation.settled).state, "settled");
  ticket.release();
  assert.deepEqual(client.business, []);
  assert.deepEqual(client.releases, [true]);
  assert.equal(value.source.snapshot().businessStatements, 0);
  assert.equal(value.clock.pending, 0);
});

void test("a borrowed transport failure proven absent permits only an ordinary tracked replacement", async (t) => {
  const value = await sourceFixture(t);
  const original = value.business[0];
  assert.ok(original);
  const call = context(value.clock, "borrowed-error");
  const ticket = await value.source.reserve(call);
  const operation = value.own(
    ticket.start(value.input, {
      ...call,
      async acquired() {
        original.client.emit("error", new Error("CONTROLLED_BORROWED_TRANSPORT_FAILURE"));
      },
    }),
  );
  await assert.rejects(operation.result, /UPSTREAM_ERROR/u);
  assert.equal((await operation.settled).state, "settled");
  ticket.release();
  assert.equal(original.client.transportFailed, true);
  assert.deepEqual(original.releases, [true]);
  assert.equal(value.source.snapshot().debt, 0);
  assert.equal(value.source.healthy(), true);
  const replacement = value.session(302);
  value.enqueue(replacement.client);
  value.requireOrdinaryIntent();
  const replacementCall = context(value.clock, "replacement-after-error");
  const next = await value.source.reserve(replacementCall);
  assert.equal(next.registeredIdentity, undefined);
  value.ordinaryIntent();
  const acquired: number[] = [];
  const second = value.own(
    next.start(value.input, {
      ...replacementCall,
      async acquired(identity) {
        acquired.push(z.number().parse(identity.pid));
      },
    }),
  );
  assert.deepEqual(await second.result, [{ tenant: "replacement-after-error" }]);
  assert.equal((await second.settled).state, "settled");
  next.release();
  assert.deepEqual(acquired, [302]);
  assert.equal(value.source.healthy(), true);
});

void test("an idle retained transport failure fences readiness without opening a replacement", async (t) => {
  const value = await sourceFixture(t);
  const original = value.business[0];
  assert.ok(original);
  const before = value.connects();
  const beforeQueries = original.queries();
  original.client.emit("error", new Error("CONTROLLED_IDLE_TRANSPORT_FAILURE"));
  assert.equal(value.source.healthy(), false);
  await assert.rejects(
    value.source.reserve(context(value.clock, "idle-error")),
    /POSTGRES_NOT_READY/u,
  );
  assert.equal(value.connects(), before);
  assert.equal(original.queries(), beforeQueries);
  assert.deepEqual(original.releases, []);
  assert.equal(value.source.snapshot().pool.total, 1);
  await value.source.close();
  assert.deepEqual(original.releases, [true]);
  assert.equal(value.source.healthy(), false);
});

void test("a destroyed registered session becomes a vacant slot whose replacement connects after intent and adopts after acquired ACK", async (t) => {
  const value = await sourceFixture(t);
  await value.vacate();
  assert.deepEqual(value.business[0]?.releases, [true]);
  assert.deepEqual(value.source.snapshot().pool, { total: 0, idle: 0, queued: 0 });
  const replacement = value.session(301);
  value.enqueue(replacement.client);
  value.requireOrdinaryIntent();
  const call = context(value.clock, "replacement");
  const before = value.connects();
  const ticket = await value.source.reserve(call);
  assert.equal(ticket.registeredIdentity, undefined);
  assert.equal(value.connects(), before);
  value.ordinaryIntent();
  const acquired = deferred<undefined>();
  const ack = value.gate();
  const operation = value.own(
    ticket.start(value.input, {
      ...call,
      async acquired(identity) {
        assert.equal(identity.pid, 301);
        acquired.resolve(undefined);
        await ack.promise;
      },
    }),
  );
  await acquired.promise;
  assert.deepEqual(replacement.business, []);
  assert.equal(value.source.snapshot().pool.idle, 0);
  ack.resolve(undefined);
  await operation.result;
  assert.equal((await operation.settled).state, "settled");
  ticket.release();
  const registered = await value.source.reserve(context(value.clock, "reuse"));
  assert.equal(registered.registeredIdentity?.pid, 301);
  assert.deepEqual(replacement.releases, []);
  registered.release();
  assert.ok(value.events.indexOf("ordinary-intent") < value.events.indexOf("connect:301"));
  assert.equal(value.clock.pending, 0);
});

void test("close observes an uncertain acquired original, closes retained tickets and preserves source debt", async (t) => {
  const value = await sourceFixture(t);
  value.noAbsence();
  const call = context(value.clock, "uncertain");
  const ticket = await value.source.reserve(call);
  const entered = deferred<undefined>();
  const ack = value.gate();
  const operationContext: SourceContext = {
    ...call,
    async acquired() {
      entered.resolve(undefined);
      await ack.promise;
      throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE");
    },
  };
  const operation = value.own(ticket.start(value.input, operationContext));
  const rejected = assert.rejects(operation.result, /UPSTREAM_ERROR/u);
  await entered.promise;
  let closed = false;
  const closing = value.source.close();
  void closing.then(() => {
    closed = true;
  });
  await flush();
  assert.equal(closed, false);
  assert.equal(value.poolEnds(), 0);
  ack.resolve(undefined);
  // The absence proof rechecks on the manual clock until its deadline, and the original result
  // rejects only after settlement; drive the clock there first.
  let finished = false;
  void operation.settled.then(() => {
    finished = true;
  });
  for (let step = 0; step < 40 && !finished; step++) {
    await flush();
    value.clock.advance(25);
  }
  await rejected;
  assert.equal((await operation.settled).state, "debt");
  await closing;
  assert.equal(value.source.snapshot().debt, 1);
  assert.equal(value.physical.snapshot().debt, 0);
  assert.equal(value.poolEnds(), 2);
  assert.deepEqual(value.business[0]?.releases, [true]);
  assert.equal(value.source.healthy(), false);
  assert.throws(() => ticket.start(value.input, operationContext), /CONTEXT_REJECTED/u);
  ticket.release();
  ticket.release();
  assert.equal(value.source.snapshot().debt, 1);
  await assert.rejects(value.source.reserve(context(value.clock, "closed")), /POSTGRES_NOT_READY/u);
  assert.equal(value.clock.pending, 0);
});

for (const started of [false, true]) {
  void test(`held ${started ? "physically settled" : "unstarted"} ticket cannot deadlock close or restart afterward`, async (t) => {
    const value = await sourceFixture(t);
    const call = context(value.clock, "retained");
    const ticket = await value.source.reserve(call);
    const operationContext: SourceContext = {
      ...call,
      async acquired() {
        // This controlled fixture has no remote coordination acknowledgement.
      },
    };
    if (started) {
      const operation = value.own(ticket.start(value.input, operationContext));
      await operation.result;
      assert.equal((await operation.settled).state, "settled");
    }

    assert.equal(value.source.snapshot().pool.idle, 0);
    const closing = value.source.close();
    assert.equal(value.source.close(), closing);
    await closing;
    assert.equal(value.poolEnds(), 2);
    assert.deepEqual(value.business[0]?.releases, [true]);
    assert.equal(value.business[0]?.client.listenerCount("end"), 0);
    assert.equal(value.business[0]?.client.listenerCount("error"), 1);
    assert.throws(
      () => ticket.start(value.input, operationContext),
      /POSTGRES_NOT_READY|CONTEXT_REJECTED/u,
    );
    ticket.release();
    ticket.release();
    assert.equal(value.source.snapshot().debt, 0);
    assert.equal(value.clock.pending, 0);
  });
}

for (const when of ["before checkout", "while queued", "at grant"] as const) {
  void test(`direct PostgreSQL cancellation ${when} does not retain a local inventory waiter`, async (t) => {
    const run = await sourceFixture(t);
    const held = await run.source.reserve(context(run.clock, "held"));
    try {
      const operation = run.own(
        run.source.start(run.input, {
          ...context(run.clock, "waiting"),
          async acquired() {
            assert.fail("unexpected acquisition");
          },
        }),
      );
      const rejected = assert.rejects(operation.result, /CANCELLED/u);
      if (when !== "before checkout") {
        await flush();
        assert.equal(run.source.snapshot().pool.queued, 1);
      }
      if (when === "at grant") {
        held.release();
      }
      operation.cancel(new TaskFailure("CANCELLED"));
      await flush();
      assert.equal(run.source.snapshot().pool.queued, 0);
      assert.equal(run.source.snapshot().active, 0);
      await rejected;
      assert.equal((await operation.settled).state, "settled");
      assert.equal(run.source.snapshot().businessStatements, 0);
      assert.equal(run.clock.now(), 0);
    } finally {
      held.release();
    }
    assert.deepEqual(run.source.snapshot().pool, { total: 1, idle: 1, queued: 0 });
  });
}

void test("closing a PostgreSQL source cancels a queued direct start before draining", async (t) => {
  const run = await sourceFixture(t);
  const held = await run.source.reserve(context(run.clock, "held"));
  try {
    const op = run.own(
      run.source.start(run.input, {
        ...context(run.clock, "waiting"),
        async acquired() {
          assert.fail("unexpected acquisition");
        },
      }),
    );
    await flush();
    assert.equal(run.source.snapshot().pool.queued, 1);
    const closing = run.source.close();
    await assert.rejects(op.result, /CANCELLED/u);
    assert.equal((await op.settled).state, "settled");
    await closing;
    assert.equal(run.source.snapshot().businessStatements, 0);
  } finally {
    held.release();
  }
});
