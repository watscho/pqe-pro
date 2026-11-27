import assert from "node:assert/strict";
import test from "node:test";
import { createDatabaseFailure } from "../src/shared/infrastructure/database-diagnostic.ts";
import { withNativeInventoryClient } from "./pro/native-inventory-client.ts";
import { deferred, flush } from "./helpers.ts";

void test("native inventory publishes its value only after original work, close and transport observation", async () => {
  const work = deferred<number>();
  const close = deferred<undefined>();
  const events: string[] = [];
  const result = withNativeInventoryClient({
    async work() {
      events.push("work");
      return await work.promise;
    },
    async close() {
      events.push("close");
      await close.promise;
    },
    transportFailed() {
      events.push("transport");
      return false;
    },
  });
  let published = false;
  void result.then(() => {
    published = true;
  });
  await flush();
  assert.deepEqual(events, ["work"]);
  work.resolve(42);
  await flush();
  assert.deepEqual(events, ["work", "close"]);
  assert.equal(published, false);
  close.resolve(undefined);
  assert.equal(await result, 42);
  assert.deepEqual(events, ["work", "close", "transport"]);
});

void test("a failed native inventory preserves its exact SQL error after successful close and a failed-client flag", async () => {
  const primary = Object.assign(new Error("private SQL text must remain outside evidence"), {
    code: "25P04",
  });
  let closed = 0;
  await assert.rejects(
    withNativeInventoryClient({
      async work() {
        throw primary;
      },
      async close() {
        closed++;
      },
      transportFailed: () => true,
    }),
    (error: unknown) => error === primary,
  );
  assert.equal(closed, 1);
});

void test("a native close failure cannot publish successful inventory work", async () => {
  const failure = new Error("CLOSE_UNCONFIRMED");
  await assert.rejects(
    withNativeInventoryClient({
      work: async () => "complete",
      async close() {
        throw failure;
      },
      transportFailed: () => false,
    }),
    (error: unknown) => error === failure,
  );
});

void test("independent inventory and close failures retain the original SQL cause first", async () => {
  const primary = Object.assign(new Error("private native query"), { code: "25P04" });
  const cleanup = new Error("CLOSE_UNCONFIRMED");
  await assert.rejects(
    withNativeInventoryClient({
      async work() {
        throw primary;
      },
      async close() {
        throw cleanup;
      },
      transportFailed: () => true,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [primary, cleanup]);
      assert.equal(error.cause, primary);
      const record = createDatabaseFailure("work", error, null, 0);
      assert.equal(record.causes[0]?.sqlState, "25P04");
      assert.equal(createDatabaseFailure("work", { code: "25P99" }, null, 0).sqlState, null);
      assert.equal(JSON.stringify(record).includes("private native query"), false);
      return true;
    },
  );
});

void test("a failed transport flag rejects otherwise successful native work after closing", async () => {
  let closed = false;
  await assert.rejects(
    withNativeInventoryClient({
      work: async () => 1,
      async close() {
        closed = true;
      },
      transportFailed() {
        assert.equal(closed, true);
        return true;
      },
    }),
    /CONTROL_V6_NATIVE_CLIENT_TRANSPORT_FAILED/u,
  );
});

void test("synchronous native work failure still closes its original client exactly once", async () => {
  const failure = new Error("WORK_REJECTED");
  let closed = 0;
  await assert.rejects(
    withNativeInventoryClient({
      work() {
        throw failure;
      },
      async close() {
        closed++;
      },
      transportFailed: () => false,
    }),
    (error: unknown) => error === failure,
  );
  assert.equal(closed, 1);
});

void test("synchronous close failure remains owned by the native inventory result", async () => {
  const failure = new Error("CLOSE_REJECTED");
  await assert.rejects(
    withNativeInventoryClient({
      work: async () => 1,
      close() {
        throw failure;
      },
      transportFailed: () => false,
    }),
    (error: unknown) => error === failure,
  );
});

void test("a broken transport observer cannot replace an earlier native SQL failure", async () => {
  const primary = new Error("SQL_REJECTED");
  const observer = new Error("TRANSPORT_OBSERVER_FAILED");
  await assert.rejects(
    withNativeInventoryClient({
      async work() {
        throw primary;
      },
      async close() {
        // The original client closes before the observer is consulted.
      },
      transportFailed() {
        throw observer;
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [primary, observer]);
      assert.equal(error.cause, primary);
      return true;
    },
  );
});
