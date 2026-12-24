import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { Pool, Query } from "pg";
import { z } from "zod";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import {
  businessStatementTimeoutMs,
  defaultPostgresCleanupReserveMs,
  postgresSourceConfigSchema,
  PostgresSource,
  type PostgresSourceConfig,
} from "../src/execution/infrastructure/postgres/source.ts";
import { expectedFailure } from "../src/execution/application/error-report.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import type {
  CallContext,
  OperationAuthority,
} from "../src/execution/application/generic-contracts.ts";
import type { Clock } from "../src/execution/application/ports.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const backendStart = "2026-10-27 00:00:00+00";

const config: PostgresSourceConfig = {
  id: "data",
  serverId,
  host: "127.0.0.1",
  port: 1,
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
};

type Business = "rows" | "statement_timeout" | "wrong_sql" | "outage";

/** One verified session whose settings, business SQL and controls are recorded. */
async function fixture(
  t: TestContext,
  options: { readonly business?: Business; readonly settingsCostMs?: number } = {},
) {
  let now = 0;
  const timers = new Set<() => void>();
  const clock: Clock = {
    now: () => now,
    schedule(callback) {
      timers.add(callback);
      return () => timers.delete(callback);
    },
  };
  const events: string[] = [];
  const settings: (readonly string[])[] = [];
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      return { generation, operationId: context.operationId, sourceId };
    },
    async acquired() {
      /* The durable acknowledgement is not under test. */
    },
    async settle() {
      /* The original settlement promise owns capacity. */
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
  const metadata = (pid: number) => ({
    pid,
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
  });
  const sockets: TLSSocket[] = [];
  const client = (pid: number) => {
    const socket = new TLSSocket(new Socket());
    socket.authorized = true;
    sockets.push(socket);
    const value = Object.assign(new BoundedPostgresClient(), {
      processID: pid,
      secretKey: 17,
      release(destroy?: boolean | Error) {
        events.push(destroy === true ? "destroy" : "reuse");
      },
    });
    Reflect.set(value.connection, "stream", socket);
    return value;
  };
  const session = client(101);
  const probe = client(103);
  t.mock.method(session, "query", (input: unknown) => {
    if (input instanceof Query) {
      events.push("business");
      setImmediate(() => {
        if (options.business === "statement_timeout") {
          input.emit(
            "error",
            Object.assign(new Error("canceling statement due to statement timeout"), {
              code: "57014",
            }),
          );
          return;
        }
        if (options.business === "wrong_sql" || options.business === "outage") {
          const [message, code] =
            options.business === "outage"
              ? ["the database system is shutting down", "57P01"]
              : ['column "prise" does not exist', "42703"];
          input.emit("error", Object.assign(new Error(message), { code, detail: "private" }));
          return;
        }
        input.emit("row", { id: "item-1" });
        input.emit("end");
      });
      return input;
    }
    if (typeof input === "string") {
      if (input.includes("pg_backend_pid")) {
        return Promise.resolve(response([metadata(101)]));
      }
      events.push(input);
      return Promise.resolve(response([]));
    }
    const query = z
      .object({ text: z.string(), values: z.array(z.unknown()).optional() })
      .parse(input);
    if (query.text.includes("set_config('pqe.tenant_id'")) {
      events.push("settings");
      settings.push(z.array(z.string()).parse(query.values));
      now += options.settingsCostMs ?? 0;
      return Promise.resolve(response([]));
    }

    return Promise.resolve(response([{ qualified: true }]));
  });
  t.mock.method(probe, "query", (input: unknown) => {
    if (typeof input === "string") {
      return Promise.resolve(
        response(
          input.includes('AS "backendStart"')
            ? [metadata(103)]
            : [{ pid: 103, start: backendStart }],
        ),
      );
    }
    if (z.object({ text: z.string() }).parse(input).text.includes("AS qualified")) {
      return Promise.resolve(response([{ qualified: true }]));
    }
    events.push("positive_backend_absence");
    return Promise.resolve(response([{ marker: serverId, absent: true }]));
  });
  const checkouts = [session];
  t.mock.method(Pool.prototype, "connect", function (this: Pool) {
    if (z.string().parse(this.options.application_name).startsWith("pqe.probe.")) {
      return Promise.resolve(probe);
    }
    const next = checkouts.shift();
    assert.ok(next, "Only the verified startup session is checked out");
    return Promise.resolve(next);
  });
  const source = new PostgresSource(
    config,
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
    for (const socket of sockets) {
      socket.destroy();
    }
    await source.close();
  });
  await source.verify();
  events.length = 0;

  return {
    source,
    events,
    settings,
    start(kind: CallContext["kind"], deadlineAtMs: number) {
      const base = callContext({
        requestId: "statement-timeout",
        operationId: `statement-timeout:${kind}`,
        tenantId: "tenant-1",
        kind,
        deadlineAtMs,
        signal: new AbortController().signal,
        clock,
      });
      return source.start(
        { variant: "work.test", parameters: [] },
        {
          ...base,
          async acquired() {
            base.throwIfExpired();
          },
        },
      );
    },
  };
}

function rejectsWith(code: string) {
  return (error: unknown) => error instanceof TaskFailure && error.code === code;
}

void test("statement_timeout is the remaining budget minus the cleanup reserve, capped by maxDurationMs", () => {
  assert.equal(defaultPostgresCleanupReserveMs, 50);
  assert.equal(businessStatementTimeoutMs(700, 1500, 50), 650);
  assert.equal(businessStatementTimeoutMs(200.9, 1500, 50), 150);
  assert.equal(businessStatementTimeoutMs(5000, 1500, 50), 1450);
  assert.equal(businessStatementTimeoutMs(51, 1500, 50), 1);
  for (const remaining of [50.9, 50, 1, 0, -10]) {
    assert.equal(businessStatementTimeoutMs(remaining, 1500, 50), null);
  }
});

void test("the cleanup reserve and preparation bound are optional, bounded source settings", () => {
  assert.ok(postgresSourceConfigSchema.safeParse(config).success);
  assert.ok(postgresSourceConfigSchema.safeParse({ ...config, cleanupReserveMs: 200 }).success);
  for (const cleanupReserveMs of [0, 201, 1.5]) {
    assert.equal(
      postgresSourceConfigSchema.safeParse({ ...config, cleanupReserveMs }).success,
      false,
    );
  }
  assert.ok(postgresSourceConfigSchema.safeParse({ ...config, preparationCapacity: 1 }).success);
  assert.equal(
    postgresSourceConfigSchema.safeParse({ ...config, preparationCapacity: 2 }).success,
    false,
    "the preparation bound never exceeds the source capacity",
  );
  assert.equal(
    postgresSourceConfigSchema.safeParse({ ...config, preparationCapacity: 0 }).success,
    false,
  );
});

void test("business SQL runs with statement_timeout and lock_timeout reduced by the reserve", async (t) => {
  const value = await fixture(t);
  assert.equal(value.source.cleanupReserveMs, 50);
  const operation = value.start("root", 200);
  assert.deepEqual(await operation.result, [{ id: "item-1" }]);
  assert.equal((await operation.settled).state, "settled");
  assert.deepEqual(value.settings, [["tenant-1", "150", "150"]]);
  assert.deepEqual(value.events.slice(0, 4), [
    "BEGIN READ ONLY",
    "settings",
    "business",
    "ROLLBACK",
  ]);
});

for (const [kind, code] of [
  ["root", "DEADLINE_EXCEEDED"],
  ["group", "GROUP_TIMEOUT"],
  ["authorization", "PREPARATION_TIMEOUT"],
  ["identity", "PREPARATION_TIMEOUT"],
] as const) {
  void test(`no positive remainder after the reserve starts no ${kind} SQL and reports ${code}`, async (t) => {
    const value = await fixture(t);
    const operation = value.start(kind, defaultPostgresCleanupReserveMs);
    await assert.rejects(operation.result, rejectsWith(code));
    assert.equal((await operation.settled).state, "settled");
    assert.deepEqual(value.settings, []);
    assert.equal(value.events.includes("settings"), false);
    assert.equal(value.events.includes("business"), false);
    assert.ok(value.events.includes("ROLLBACK"));
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.equal(value.source.snapshot().debt, 0);
  });
}

void test("budget spent by the settings round trip refuses business SQL inside the reserve", async (t) => {
  const value = await fixture(t, { settingsCostMs: 100 });
  const operation = value.start("root", 140);
  await assert.rejects(operation.result, rejectsWith("DEADLINE_EXCEEDED"));
  assert.equal((await operation.settled).state, "settled");
  assert.deepEqual(value.settings, [["tenant-1", "90", "90"]]);
  assert.equal(value.events.includes("business"), false);
  assert.equal(value.source.snapshot().businessStatements, 0);
});

void test("a server statement timeout without a CancelRequest reports the task's deadline outcome", async (t) => {
  const value = await fixture(t, { business: "statement_timeout" });
  const operation = value.start("group", 250);
  await assert.rejects(operation.result, rejectsWith("GROUP_TIMEOUT"));
  assert.equal((await operation.settled).state, "settled");
  assert.deepEqual(value.settings, [["tenant-1", "200", "200"]]);
  assert.ok(value.events.includes("business"));
  assert.equal(value.source.snapshot().cancelRequests, 0);
  assert.ok(value.events.includes("positive_backend_absence"));
});

for (const [business, reason] of [
  ["wrong_sql", /^SQLSTATE 42703: column "prise" does not exist$/u],
  ["outage", undefined],
] as const) {
  void test(`the caller learns the reason of ${business} only if its own code is at fault`, async (t) => {
    const operation = (await fixture(t, { business })).start("group", 700);
    await assert.rejects(operation.result, (error: unknown) => {
      assert.ok(rejectsWith("UPSTREAM_ERROR")(error) && error instanceof TaskFailure);
      assert.equal(expectedFailure(error), reason === undefined);
      if (reason) {
        assert.ok(error.cause instanceof Error);
        assert.match(error.cause.message, reason);
        assert.equal(Reflect.get(error.cause, "detail"), undefined);
      } else {
        assert.equal(Object.hasOwn(error, "cause"), false);
      }
      return true;
    });
    assert.equal((await operation.settled).state, "settled");
  });
}
