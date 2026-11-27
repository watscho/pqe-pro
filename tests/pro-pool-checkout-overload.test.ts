import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PoolClient } from "pg";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import {
  FencedPostgresPool,
  PostgresPoolOverloadedError,
} from "../src/execution/infrastructure/postgres/fenced-pool.ts";

function fixture(t: TestContext) {
  const clients: BoundedPostgresClient[] = [];
  const held = new Set<PoolClient>();
  const delayed: (() => void)[] = [];
  let delayNewClients = false;
  let connectionError: Error | undefined;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(
    BoundedPostgresClient.prototype,
    "connect",
    function (this: BoundedPostgresClient, callback: (error: Error | null) => void) {
      clients.push(this);

      if (delayNewClients) {
        delayed.push(() => callback(null));

        return;
      }

      callback(connectionError ?? null);
    },
  );
  t.mock.method(
    BoundedPostgresClient.prototype,
    "end",
    function (this: BoundedPostgresClient, callback?: () => void) {
      this.connection.stream.destroy();
      this.emit("end");
      callback?.();
    },
  );

  const pool = new FencedPostgresPool({
    connectionTimeoutMillis: 250,
    idleTimeoutMillis: 0,
  });

  t.after(async () => {
    for (const client of held) {
      client.release(true);
    }

    for (const complete of delayed.splice(0)) {
      complete();
    }

    await pool.close();
  });

  return {
    pool,
    clients,
    delayConnections() {
      delayNewClients = true;
    },
    failConnection(error: Error) {
      connectionError = error;
    },
    async borrow() {
      const client = await pool.connect();
      held.add(client);

      return client;
    },
    release(client: PoolClient, destroy = false) {
      assert.ok(held.delete(client));
      client.release(destroy);
    },
  };
}

void test("a native pool queue timeout rejects only its waiter and reuses both healthy clients", async (t) => {
  const value = fixture(t);
  const first = await value.borrow();
  const second = await value.borrow();
  const waiting = value.pool.connect();
  const rejected = assert.rejects(waiting, (error: unknown) => {
    assert.ok(error instanceof PostgresPoolOverloadedError);
    assert.equal(error.message, "POSTGRES_POOL_QUEUE_TIMEOUT");
    assert.ok(error.cause instanceof Error);
    assert.equal(error.cause.message, "timeout exceeded when trying to connect");

    return true;
  });

  assert.equal(value.pool.snapshot().queued, 1);
  t.mock.timers.tick(249);
  assert.equal(value.pool.snapshot().queued, 1);
  t.mock.timers.tick(1);
  await rejected;

  assert.deepEqual(value.pool.snapshot(), {
    total: 2,
    idle: 0,
    queued: 0,
    fenced: false,
    closed: false,
    configuredMaximumUnits: 4,
  });
  value.release(first);
  value.release(second);

  const reused = await Promise.all([value.borrow(), value.borrow()]);
  assert.deepEqual(new Set(reused), new Set([first, second]));
  assert.equal(value.clients.length, 2);
});

void test("a queued checkout that starts a replacement is fenced despite the same timeout message", async (t) => {
  const value = fixture(t);
  const first = await value.borrow();
  await value.borrow();
  const rejected = assert.rejects(value.pool.connect(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error instanceof PostgresPoolOverloadedError, false);
    assert.equal(error.message, "timeout exceeded when trying to connect");

    return true;
  });

  value.delayConnections();
  t.mock.timers.tick(100);
  value.release(first, true);
  assert.equal(value.clients.length, 3, "The waiting checkout has started physical acquisition");
  t.mock.timers.tick(150);
  await rejected;

  assert.equal(value.pool.isUsable(), false);
  await assert.rejects(value.pool.connect(), /POSTGRES_POOL_FENCED/u);
});

void test("an initial physical connection error cannot masquerade as local queue overload", async (t) => {
  const value = fixture(t);
  const failure = new Error("timeout exceeded when trying to connect");
  value.failConnection(failure);

  await assert.rejects(value.pool.connect(), (error: unknown) => error === failure);
  assert.equal(value.pool.isUsable(), false);
  assert.equal(value.clients.length, 1);
});

void test("a waiter receives an existing client before the unchanged checkout deadline", async (t) => {
  const value = fixture(t);
  const first = await value.borrow();
  await value.borrow();
  const waiting = value.borrow();

  t.mock.timers.tick(249);
  value.release(first);
  assert.equal(await waiting, first);
  t.mock.timers.tick(1);
  assert.equal(value.pool.isUsable(), true);
  assert.equal(value.clients.length, 2);
  assert.equal(value.pool.snapshot().queued, 0);
});

void test("transport failure during local waiting still fences the pool and every later checkout", async (t) => {
  const value = fixture(t);
  const first = await value.borrow();
  await value.borrow();
  const rejected = assert.rejects(value.pool.connect(), (error: unknown) => {
    assert.equal(error instanceof PostgresPoolOverloadedError, false);

    return true;
  });

  first.emit("error", new Error("owned transport failure"));
  t.mock.timers.tick(250);
  await rejected;

  assert.equal(value.pool.isUsable(), false);
  assert.equal(value.pool.diagnostics().firstFailure?.stage, "client_transport");
  await assert.rejects(value.pool.connect(), /POSTGRES_POOL_FENCED/u);
});

void test("closing a pool cannot be undone by its queued timeout", async (t) => {
  const value = fixture(t);
  await value.borrow();
  await value.borrow();
  const rejected = assert.rejects(value.pool.connect(), (error: unknown) => {
    assert.equal(error instanceof PostgresPoolOverloadedError, false);

    return true;
  });
  const closed = value.pool.close();

  t.mock.timers.tick(250);
  await rejected;
  assert.equal(value.pool.isUsable(), false);
  assert.equal(value.pool.close(), closed);
});

void test("the unchanged 64-waiter cap rejects before client construction without closing admission", async (t) => {
  const value = fixture(t);
  await value.borrow();
  await value.borrow();
  const pending = Promise.allSettled(Array.from({ length: 64 }, () => value.pool.connect()));

  assert.equal(value.pool.snapshot().queued, 64);
  await assert.rejects(
    value.pool.connect(),
    (error: unknown) =>
      error instanceof PostgresPoolOverloadedError && error.message === "POSTGRES_POOL_QUEUE_LIMIT",
  );
  assert.equal(value.clients.length, 2);
  assert.equal(value.pool.isUsable(), true);

  t.mock.timers.tick(250);
  const outcomes = await pending;

  assert.ok(
    outcomes.every(
      (outcome) =>
        outcome.status === "rejected" && outcome.reason instanceof PostgresPoolOverloadedError,
    ),
  );
  assert.equal(value.pool.isUsable(), true);
  assert.equal(value.pool.snapshot().queued, 0);
});
