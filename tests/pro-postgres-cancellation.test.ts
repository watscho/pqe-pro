import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer, Socket } from "node:net";
import { once } from "node:events";
import { TLSSocket } from "node:tls";
import { setImmediate } from "node:timers/promises";
import { Pool, Query } from "pg";
import { z } from "zod";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { callContext, deferred, TaskFailure } from "../src/execution/application/task-boundary.ts";
import type {
  OperationAuthority,
  SourceContext,
} from "../src/execution/application/generic-contracts.ts";
import type { Clock } from "../src/execution/application/ports.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const backendStart = "2026-10-27 00:00:00+00";

async function fixture(
  t: TestContext,
  blocked: "connect" | "metadata" | "settings" | "business",
  port = 1,
) {
  const timers = new Set<() => void>();
  const clock: Clock = {
    now: () => 0,
    schedule(callback) {
      timers.add(callback);
      return () => timers.delete(callback);
    },
  };
  const entered = deferred<undefined>();
  const proceed = deferred<undefined>();
  const cancelEntered = deferred<undefined>();
  const cancelProceed = deferred<undefined>();
  const events: string[] = [];
  const acquired: Readonly<Record<string, string | number>>[] = [];
  const sockets: TLSSocket[] = [];
  let pendingQuery: Query | undefined;
  let cancelIntents = 0;
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      if (context.kind === "cancel") {
        cancelIntents++;
        cancelEntered.resolve(undefined);
        if (blocked !== "business") {
          throw new Error("CONTROL_SQL_MUST_NOT_REQUEST_CANCELLATION");
        }
        await cancelProceed.promise;
      }
      return { generation, operationId: context.operationId, sourceId };
    },
    async acquired() {
      events.push("control_acquired");
    },
    async settle() {
      events.push("control_settled");
    },
  };
  const physical = new PhysicalOperations(authority, clock, generation);
  const response = (rows: readonly Record<string, unknown>[]) => ({
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  });
  const client = (pid: number) => {
    const socket = new TLSSocket(new Socket());
    socket.authorized = true;
    sockets.push(socket);
    const value = Object.assign(new BoundedPostgresClient(), {
      processID: pid,
      secretKey: 17,
      release(destroy?: boolean | Error) {
        events.push(`release:${pid}:${destroy === true ? "destroy" : "reuse"}`);
      },
    });
    Reflect.set(value.connection, "stream", socket);
    return value;
  };
  const startup = client(101);
  const business = client(102);
  const probe = client(103);
  let coldProbeMetadataQueries = 0;
  t.mock.method(startup, "query", (input: unknown) =>
    Promise.resolve(
      response(
        typeof input === "string"
          ? [
              {
                pid: 101,
                backendStart,
                database: "owned_test",
                role: "owned_reader",
                version: 180000,
                serverVersion: "18.0",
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
  t.mock.method(business, "query", async (input: unknown) => {
    if (input instanceof Query) {
      pendingQuery = input;
      events.push("business");
      entered.resolve(undefined);
      return input;
    }
    const query =
      typeof input === "string"
        ? { text: input, values: undefined }
        : z.object({ text: z.string(), values: z.array(z.unknown()).optional() }).parse(input);
    if (query.text.includes("pg_backend_pid")) {
      assert.deepEqual(query.values, [["work.items"]]);
      events.push("metadata");
      if (blocked === "metadata") {
        entered.resolve(undefined);
        await proceed.promise;
      }
      return response([
        {
          pid: 102,
          backendStart,
          database: "owned_test",
          role: "owned_reader",
          version: 180000,
          serverVersion: "18.0",
          readonly: "on",
          marker: serverId,
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          qualified: true,
        },
      ]);
    }
    if (typeof input === "string") {
      events.push(input);
      return response([]);
    }
    events.push("settings");
    if (blocked === "settings") {
      entered.resolve(undefined);
      await proceed.promise;
    }
    return response([]);
  });
  t.mock.method(probe, "query", (input: unknown) => {
    if (typeof input === "string") {
      if (input.includes('AS "backendStart"')) {
        return Promise.resolve(
          response([
            {
              pid: 103,
              backendStart,
              database: "owned_test",
              role: "owned_reader",
              version: 180000,
              serverVersion: "18.0",
              readonly: "on",
              marker: serverId,
              rolsuper: false,
              rolbypassrls: false,
              rolcreatedb: false,
              rolcreaterole: false,
            },
          ]),
        );
      }
      coldProbeMetadataQueries++;
      return Promise.resolve(response([{ pid: 103, start: backendStart }]));
    }
    if (z.object({ text: z.string() }).parse(input).text.includes("AS qualified")) {
      return Promise.resolve(response([{ qualified: true }]));
    }
    const query = z
      .object({
        values: z.tuple([z.union([z.literal(101), z.literal(102)]), z.literal(backendStart)]),
      })
      .parse(input);
    assert.ok(query.values[0] === 101 || query.values[0] === 102);
    events.push("positive_backend_absence");
    return Promise.resolve(response([{ marker: serverId, absent: true }]));
  });
  const connections = [startup, business];
  t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
    if (z.string().parse(this.options.application_name).startsWith("pqe.probe.")) {
      return probe;
    }

    const next = connections.shift();
    assert.ok(next, "Every connection promise has one predetermined owner");
    if (next === business && blocked === "connect") {
      entered.resolve(undefined);
      await proceed.promise;
    }
    return next;
  });
  const source = new PostgresSource(
    {
      id: "data",
      serverId,
      host: "127.0.0.1",
      port,
      database: "owned_test",
      user: "owned_reader",
      password: "unused",
      servername: "localhost",
      ca: "unused".repeat(16),
      expectedMajor: 18,
      rlsRelations: ["work.items"],
      generation,
      capacity: 1,
      rootReserve: 0,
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
    physical,
  );
  t.after(async () => {
    proceed.resolve(undefined);
    cancelProceed.resolve(undefined);
    pendingQuery?.emit("end");
    for (const socket of sockets) {
      socket.destroy();
    }
    await source.close();
  });
  await source.verify();
  const vacancy = source.start(
    { variant: "work.test", parameters: [] },
    {
      ...callContext({
        requestId: "vacate",
        operationId: "vacate:root",
        tenantId: "control",
        kind: "root",
        deadlineAtMs: 200,
        signal: new AbortController().signal,
        clock,
      }),
      async acquired() {
        throw new TaskFailure("CANCELLED");
      },
    },
  );
  const vacated = assert.rejects(vacancy.result, /CANCELLED/u);
  assert.equal((await vacancy.settled).state, "settled");
  await vacated;
  assert.equal(source.healthy(), true);
  assert.equal(source.snapshot().pool.total, 0);
  events.length = 0;
  const controller = new AbortController();
  const base = callContext({
    requestId: "cancellation-race",
    operationId: "cancellation-race:authorization",
    tenantId: "tenant-1",
    kind: "authorization",
    deadlineAtMs: 200,
    signal: controller.signal,
    clock,
  });
  const context: SourceContext = {
    ...base,
    async acquired(identity) {
      acquired.push(identity);
      base.throwIfExpired();
    },
  };
  const operation = source.start({ variant: "work.test", parameters: [] }, context);
  const rejected = assert.rejects(
    operation.result,
    (error: unknown) => error instanceof TaskFailure && error.code === "CANCELLED",
  );
  await entered.promise;
  return {
    physical,
    source,
    operation,
    rejected,
    events,
    acquired,
    timers,
    proceed,
    cancelEntered,
    cancelProceed,
    cancelIntents: () => cancelIntents,
    coldProbeMetadataQueries: () => coldProbeMetadataQueries,
    cancel: () => controller.abort(new TaskFailure("CANCELLED")),
    cancelOperation: () => operation.cancel(new TaskFailure("CANCELLED")),
    interruptBusiness() {
      assert.ok(pendingQuery);
      pendingQuery.emit("error", Object.assign(new Error("query interrupted"), { code: "57014" }));
    },
    endBusiness() {
      assert.ok(pendingQuery);
      pendingQuery.emit("end");
    },
  };
}

for (const phase of ["connect", "metadata", "settings"] as const) {
  void test(`PostgreSQL cancellation during ${phase} preserves identity and skips business SQL`, async (t) => {
    const value = await fixture(t, phase);
    value.cancel();
    assert.equal(value.cancelIntents(), 0, "Control SQL must not dispatch a TLS cancel intent");
    value.proceed.resolve(undefined);
    await value.rejected;
    assert.deepEqual(await value.operation.settled, {
      state: "settled",
      unknownRemoteOutcomes: 0,
      resourceIdentity: {
        serverId,
        database: "owned_test",
        role: "owned_reader",
        pid: 102,
        backendStart,
        generation,
      },
    });
    assert.equal(value.acquired.length, 1);
    assert.equal(value.acquired[0]?.backendStart, backendStart);
    assert.equal(value.events.includes("business"), false);
    assert.ok(value.events.includes("positive_backend_absence"));
    assert.ok(value.events.includes("release:102:destroy"));
    assert.equal(value.source.snapshot().cancelRequests, 0);
    assert.equal(value.source.snapshot().debt, 0);
    assert.equal(value.coldProbeMetadataQueries(), 0);
    assert.equal(value.timers.size, 0);
  });
}

void test("explicit PostgreSQL cancellation during transaction setup dispatches no business SQL", async (t) => {
  const value = await fixture(t, "settings");
  value.cancelOperation();
  value.proceed.resolve(undefined);
  await value.rejected;
  assert.equal((await value.operation.settled).state, "settled");
  assert.equal(value.events.includes("business"), false);
  assert.equal(value.cancelIntents(), 0);
  assert.ok(value.events.includes("positive_backend_absence"));
});

void test("CANCEL_TRANSPORT_UNCONFIRMED keeps debt when the separate cancellation socket refuses TLS", async (t) => {
  const received: Buffer[] = [];
  const peer = createServer((socket) => {
    socket.on("data", (bytes: Buffer) => {
      received.push(bytes);
      if (Buffer.concat(received).length >= 8) {
        socket.end("N");
      }
    });
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  t.after(() => new Promise<void>((resolve) => peer.close(() => resolve())));
  const address = peer.address();
  assert.ok(address && typeof address === "object");
  const value = await fixture(t, "business", address.port);
  const run = t.mock.method(value.physical, "run");
  value.cancelOperation();
  await value.cancelEntered.promise;
  value.cancelProceed.resolve(undefined);
  const cancel = run.mock.calls[0];
  assert.ok(cancel);
  assert.equal(cancel.arguments[1], "cancel");
  const outcome = await cancel.result;
  assert.ok(outcome && "error" in outcome && outcome.error instanceof TaskFailure);
  assert.equal(outcome.error.code, "CANCEL_TRANSPORT_UNCONFIRMED");
  assert.equal(outcome.state, "debt");
  const sslRequest = Buffer.concat(received);
  assert.equal(sslRequest.length, 8, "Only SSLRequest may be sent before TLS");
  assert.equal(sslRequest.readInt32BE(0), 8);
  assert.equal(sslRequest.readInt32BE(4), 80877103);
  value.endBusiness();
  await value.rejected;
  assert.equal((await value.operation.settled).state, "debt");
  assert.equal(value.source.snapshot().cancelRequests, 1);
  assert.equal(value.source.snapshot().debt, 1);
  assert.equal(value.source.healthy(), false);
  assert.deepEqual(value.physical.snapshot(), { active: 0, debt: 1 });
  assert.equal(value.timers.size, 0);
});

void test("a deferred PostgreSQL cancel intent cannot cancel ROLLBACK after business SQL settles", async (t) => {
  const value = await fixture(t, "business");
  value.cancel();
  await value.cancelEntered.promise;
  value.endBusiness();
  await setImmediate();
  assert.equal(
    value.events.includes("ROLLBACK"),
    false,
    "Rollback waits for the original cancel owner",
  );
  value.cancelProceed.resolve(undefined);
  await value.rejected;
  assert.equal((await value.operation.settled).state, "settled");
  assert.equal(value.cancelIntents(), 1);
  assert.equal(
    value.source.snapshot().cancelRequests,
    0,
    "The admitted late intent dispatches no CancelRequest",
  );
  assert.ok(value.events.includes("ROLLBACK"));
  assert.ok(value.events.includes("positive_backend_absence"));
  assert.equal(value.source.snapshot().debt, 0);
  assert.equal(value.timers.size, 0);
});

for (const origin of ["operation", "close"] as const) {
  void test(`PostgreSQL ${origin} cancellation wins when SQL finishes before cancel admission`, async (t) => {
    const value = await fixture(t, "business");
    const closing = origin === "close" ? value.source.close() : undefined;
    if (origin === "operation") {
      value.cancelOperation();
    }
    await value.cancelEntered.promise;
    value.endBusiness();
    await setImmediate();
    assert.equal(value.events.includes("ROLLBACK"), false);
    value.cancelProceed.resolve(undefined);
    await value.rejected;
    assert.equal((await value.operation.settled).state, "settled");
    await closing;
    assert.ok(value.events.includes("positive_backend_absence"));
    assert.equal(value.source.snapshot().cancelRequests, 0);
    assert.equal(value.source.snapshot().debt, 0);
    assert.equal(value.timers.size, 0);
  });
}

void test("an interrupted PostgreSQL statement after explicit cancellation reports CANCELLED", async (t) => {
  const value = await fixture(t, "business");
  value.cancelOperation();
  await value.cancelEntered.promise;
  value.interruptBusiness();
  await setImmediate();
  value.cancelProceed.resolve(undefined);
  await value.rejected;
  assert.equal((await value.operation.settled).state, "settled");
  assert.ok(value.events.includes("positive_backend_absence"));
  assert.equal(value.source.snapshot().cancelRequests, 0);
});
