import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundedDatabaseTimings,
  databaseTimingSnapshotSchema,
} from "../src/execution/infrastructure/postgres/database-timing.ts";
import { processMetrics } from "../src/shared/infrastructure/component-metrics.ts";
import { FencedPostgresPool } from "../src/execution/infrastructure/postgres/fenced-pool.ts";

const statement = "pqe_control_operation_begin_registered_v1";
const correlation = {
  version: 1,
  serverId: "11111111-1111-4111-8111-111111111111",
  commandId: "22222222-2222-4222-8222-222222222222",
  backendPid: 418,
  queryStartedAtUnixMs: 1000,
  driverPromiseSettledAtUnixMs: 1060,
  handlingFinishedAtUnixMs: 1065,
  driverPromiseMs: 60,
  handlingMs: 5,
};

void test("borrowed-client timing neither opens a connection nor changes pool ownership", async () => {
  const pool = new FencedPostgresPool({ host: "127.0.0.1", port: 1 });
  const before = pool.snapshot();

  try {
    pool.observeQuery({ name: statement }, 10, 30, 90, true);
    pool.observeQuery({ name: statement }, undefined, 30, 90, false);
    pool.observeQuery({ name: statement }, 10, 30, 20, false);

    assert.deepEqual(pool.snapshot(), before);
    assert.equal(pool.isUsable(), true);
    assert.equal(pool.diagnostics().firstFailure, null);
    assert.deepEqual(pool.diagnostics().timings.maximum, {
      statement,
      checkoutMs: 20,
      queryMs: 60,
      totalMs: 80,
      failed: true,
    });
  } finally {
    await pool.close();
  }
});

void test("database timing retains bounded immutable durations without SQL or parameters", () => {
  const timings = new BoundedDatabaseTimings();
  const before = timings.snapshot();
  const query = { name: statement, text: "private SQL", values: ["private parameter"] };
  timings.record(query, 20, 40, false);
  query.text = "changed private SQL";
  const after = timings.snapshot();

  assert.deepEqual(before, { recentSlow: [], maximum: null });
  assert.deepEqual(after.maximum, {
    statement,
    checkoutMs: 20,
    queryMs: 40,
    totalMs: 60,
    failed: false,
  });
  assert.ok(Object.isFrozen(after));
  assert.ok(Object.isFrozen(after.recentSlow));
  assert.ok(Object.isFrozen(after.maximum));
  assert.equal(JSON.stringify(after).includes("private"), false);
  databaseTimingSnapshotSchema.parse(after);
});

void test("database timing keeps only eight recent slow spans and the global maximum", () => {
  const timings = new BoundedDatabaseTimings();
  timings.record({ name: statement }, 100, 100, true);
  timings.record({ name: statement }, 1, 1, false);

  for (let index = 0; index < 12; index++) {
    timings.record({ name: statement }, index, 50, false);
  }

  const value = timings.snapshot();
  assert.deepEqual(
    value.recentSlow.map((span) => span.checkoutMs),
    [4, 5, 6, 7, 8, 9, 10, 11],
  );
  assert.equal(value.maximum?.totalMs, 200);
  assert.equal(value.maximum?.failed, true);
});

void test("database timing inspects no getters or proxy traps and allowlists statement names", () => {
  const timings = new BoundedDatabaseTimings();
  let reads = 0;
  const hostile = {
    get name() {
      reads++;
      throw new Error("private getter");
    },
  };
  const proxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        reads++;
        throw new Error("private trap");
      },
    },
  );

  for (const query of [hostile, proxy, "private SQL", { name: "private_token" }]) {
    assert.doesNotThrow(() => timings.record(query, 1, 60, false));
  }

  assert.equal(reads, 0);
  assert.ok(timings.snapshot().recentSlow.every((span) => span.statement === "unnamed"));
  assert.equal(JSON.stringify(timings.snapshot()).includes("private"), false);
});

void test("invalid database timing is observationally inert", () => {
  const timings = new BoundedDatabaseTimings();
  timings.record({ name: statement }, 1, 2, false);
  const before = timings.snapshot();

  for (const value of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.doesNotThrow(() => timings.record({ name: statement }, value, 1, false));
    assert.doesNotThrow(() => timings.record({ name: statement }, 1, value, true));
  }

  assert.deepEqual(timings.snapshot(), before);
  assert.equal(
    databaseTimingSnapshotSchema.safeParse({ ...before, password: "private" }).success,
    false,
  );
  assert.equal(
    databaseTimingSnapshotSchema.safeParse({
      ...before,
      recentSlow: Array.from({ length: 9 }, () => before.maximum),
    }).success,
    false,
  );
});

void test("component event-loop utilization is a finite synchronous observation", () => {
  const value = processMetrics("control");
  assert.ok(value.json.eventLoop);
  assert.ok(Number.isFinite(value.json.eventLoop.active));
  assert.ok(Number.isFinite(value.json.eventLoop.idle));
  assert.ok(value.json.eventLoop.utilization >= 0 && value.json.eventLoop.utilization <= 1);
  assert.equal(value.prometheus.includes("private"), false);
});

void test("private backend correlation retains existing ring bounds and immutable sanitized values", () => {
  const timings = new BoundedDatabaseTimings();
  const input = { ...correlation };

  for (let index = 0; index < 20; index++) {
    timings.record({ name: statement }, index, 60, false, input);
  }
  input.backendPid = 999;
  const result = timings.snapshot();

  assert.equal(result.recentSlow.length, 8);
  assert.deepEqual(result.maximum?.correlation, correlation);
  assert.ok(Object.isFrozen(result.maximum?.correlation));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8192);
  databaseTimingSnapshotSchema.parse(result);
});

void test("invalid correlation is omitted while original successful and failed timing remains", () => {
  const timings = new BoundedDatabaseTimings();
  let reads = 0;
  const hostile = {
    ...correlation,
    get commandId() {
      reads++;
      throw new Error("private");
    },
  };

  for (const value of [
    { ...correlation, password: "private" },
    { ...correlation, backendPid: "418" },
    { ...correlation, driverPromiseSettledAtUnixMs: 999 },
    hostile,
  ]) {
    timings.record({ name: statement }, 1, 60, false, value);
    timings.record({ name: statement }, 2, 60, true, value);
  }

  const result = timings.snapshot();
  assert.equal(reads, 0);
  assert.equal(result.recentSlow.length, 8);
  assert.deepEqual(
    result.recentSlow.map((span) => span.failed),
    [false, true, false, true, false, true, false, true],
  );
  assert.ok(result.recentSlow.every((span) => span.correlation === undefined));
  assert.equal(JSON.stringify(result).includes("private"), false);
});

void test("backend correlation alone cannot borrow or fence a PostgreSQL pool", async () => {
  const pool = new FencedPostgresPool({ host: "127.0.0.1", port: 1 });
  const before = pool.snapshot();

  try {
    pool.observeQuery({ name: statement }, 0, 10, 70, false, correlation);
    assert.deepEqual(pool.snapshot(), before);
    assert.equal(pool.isUsable(), true);
    assert.deepEqual(pool.diagnostics().timings.maximum?.correlation, correlation);
  } finally {
    await pool.close();
  }
});
