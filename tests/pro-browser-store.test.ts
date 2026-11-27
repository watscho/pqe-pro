import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { defineContract } from "../src/execution/application/query-definition.ts";
import { createQueryStore, type BrowserTransport } from "../src/browser/store.ts";
import { ProgressiveReducer } from "../src/protocol/progressive.ts";
import { serializePublicSnapshot, validatePublicSnapshot } from "../src/protocol/snapshot.ts";
import { deferred, flush } from "./helpers.ts";
const contract = defineContract({
  id: "notes.list.v1",
  input: z.strictObject({ size: z.number().int().positive() }),
  base: z.strictObject({ id: z.string(), text: z.string() }),
  groups: { owner: z.strictObject({ name: z.string() }) },
});
function events(requestId: string) {
  const meta = { protocolVersion: 1, requestId };
  const id = "note:α";
  return [
    {
      ...meta,
      seq: 0,
      type: "initial",
      query: contract.id,
      page: {
        items: [{ id, text: "</script><img src=x onerror=alert(1)>" }],
        pageInfo: { endCursor: null, hasNextPage: false },
      },
      pendingGroups: ["owner"],
    },
    {
      ...meta,
      seq: 1,
      type: "patch",
      group: "owner",
      items: [{ id, result: { status: "ready", value: { name: "A" } } }],
    },
    {
      ...meta,
      seq: 2,
      type: "complete",
      status: "full",
      reason: "finished",
      pendingResolution: [],
      summary: { entities: 1, requestedCells: 1, ready: 1, unavailable: 0, error: 0, skipped: 0 },
      elapsedMs: 10,
    },
  ];
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\n");
void test("browser store rejects stale generations and bounds unsettled replacement ownership", async () => {
  const gates = [deferred<undefined>(), deferred<undefined>()];
  let opens = 0;
  let closes = 0;
  const transport: BrowserTransport<{ size: number }> = {
    async open() {
      const ordinal = opens++;
      const requestId = `browser-${ordinal}`;
      const gate = gates[ordinal];
      assert.ok(gate);
      return {
        requestId,
        chunks: (async function* () {
          const rows = events(requestId);
          yield encode(rows[0]);
          await gate.promise;
          yield encode(rows[1]);
          yield encode(rows[2]);
        })(),
        async close() {
          closes++;
        },
      };
    },
  };
  const store = createQueryStore({ contract, groups: ["owner"], transport, clientBudgetMs: 1000 });
  let notifications = 0;
  const notify = () => {
    notifications++;
  };
  const unsubscribe = store.subscribe(notify);
  const unsubscribeSecond = store.subscribe(notify);
  const first = store.run({ size: 1 });
  await flush();
  assert.equal(store.getSnapshot().execution.phase, "streaming");
  unsubscribe();
  unsubscribe();
  assert.equal(store.diagnostics().subscribers, 1);
  const second = store.run({ size: 1 });
  await flush();
  const stable = store.getSnapshot();
  assert.equal(stable.generation, second.generation);
  assert.equal(Object.is(stable, store.getSnapshot()), true);
  assert.throws(() => store.run({ size: 1 }), /STORE_RUN_LIMIT/u);
  assert.equal(opens, 2);
  gates[0]?.resolve(undefined);
  await first.settled;
  assert.equal(Object.is(stable, store.getSnapshot()), true);
  gates[1]?.resolve(undefined);
  await second.settled;
  assert.equal(store.getSnapshot().status, "complete");
  assert.equal(closes, 2);
  assert.equal(store.diagnostics().activeRuns, 0);
  assert.ok(notifications <= 8);
  unsubscribeSecond();
  store.dispose();
  assert.equal(store.diagnostics().subscribers, 0);
});
void test("SSR snapshot hydration is request scoped, immutable, HTML safe and never automatically refetches", async () => {
  const reducer = new ProgressiveReducer(contract, ["owner"], "ssr-1");
  events("ssr-1").forEach((event) => reducer.accept(event));
  reducer.end();
  const serialized = serializePublicSnapshot(contract, ["owner"], reducer.snapshot);
  assert.equal(serialized.includes("<"), false);
  assert.equal(serialized.includes("onerror"), true);
  assert.throws(() =>
    validatePublicSnapshot(contract, ["owner"], { ...reducer.snapshot, authorization: "private" }),
  );
  assert.throws(() =>
    validatePublicSnapshot(contract, ["owner"], { ...reducer.snapshot, completion: null }),
  );
  let opens = 0;
  const transport: BrowserTransport<{ size: number }> = {
    async open() {
      opens++;
      const requestId = "refresh";
      return {
        requestId,
        chunks: (async function* () {
          for (const event of events(requestId)) {
            yield encode(event);
          }
        })(),
        async close() {
          /* Completed transport owns no further reader. */
        },
      };
    },
  };
  const options = {
    contract,
    groups: ["owner"] as const,
    transport,
    clientBudgetMs: 1000,
    initialSnapshot: JSON.parse(serialized) as unknown,
  };
  const first = createQueryStore(options);
  const second = createQueryStore(options);
  await flush();
  assert.equal(opens, 0);
  assert.equal(first.getSnapshot().status, "complete");
  assert.equal(Object.is(first.getSnapshot(), first.getServerSnapshot()), true);
  assert.notEqual(first.getSnapshot(), second.getSnapshot());
  const release = first.retainOwner();
  release();
  const strictReplay = first.retainOwner();
  await flush();
  assert.equal(first.getSnapshot().status, "complete");
  await first.run({ size: 1 }).settled;
  assert.equal(opens, 1);
  strictReplay();
  await flush();
  assert.equal(first.getSnapshot().status, "disposed");
  second.dispose();
});
void test("browser EOF without complete is interruption and dispose owns original transport cleanup", async () => {
  let closed = 0;
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 1000,
    transport: {
      async open() {
        return {
          requestId: "truncated",
          chunks: (async function* () {
            yield encode(events("truncated")[0]);
          })(),
          async close() {
            closed++;
          },
        };
      },
    },
  });
  await store.run({ size: 1 }).settled;
  assert.equal(store.getSnapshot().status, "error");
  assert.equal(store.getSnapshot().error, "PROTOCOL_ERROR");
  assert.equal(closed, 1);
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
  assert.throws(() => store.run({ size: 1 }));
});

void test("cancelled reader rejection during close preserves cancellation and owns pending cleanup", async () => {
  const entered = deferred<undefined>();
  const closeStarted = deferred<undefined>();
  const closeReleased = deferred<undefined>();
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 1000,
    transport: {
      async open(_request, signal) {
        return {
          requestId: "cancel-close",
          chunks: (async function* () {
            yield encode(events("cancel-close")[0]);
            await new Promise<never>((_resolve, reject) => {
              const abort = () => {
                signal.removeEventListener("abort", abort);
                reject(new Error("READER_ABORTED"));
              };
              signal.addEventListener("abort", abort, { once: true });
              entered.resolve(undefined);
            });
          })(),
          async close() {
            closeStarted.resolve(undefined);
            await closeReleased.promise;
            throw new Error("READER_ALREADY_ERRORED");
          },
        };
      },
    },
  });
  const run = store.run({ size: 1 });
  await entered.promise;
  run.cancel();
  await closeStarted.promise;
  assert.equal(store.getSnapshot().status, "cancelled");
  assert.equal(store.getSnapshot().error, "CANCELLED");
  assert.equal(store.diagnostics().activeRuns, 1);
  closeReleased.resolve(undefined);
  await run.settled;
  assert.equal(store.getSnapshot().status, "cancelled");
  assert.equal(store.getSnapshot().error, "CANCELLED");
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});

void test("a non-cancelled close failure remains a transport error", async () => {
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 1000,
    transport: {
      async open() {
        return {
          requestId: "close-failed",
          chunks: (async function* () {
            for (const event of events("close-failed")) {
              yield encode(event);
            }
          })(),
          async close() {
            throw new Error("CLOSE_FAILED");
          },
        };
      },
    },
  });
  await store.run({ size: 1 }).settled;
  assert.equal(store.getSnapshot().status, "error");
  assert.equal(store.getSnapshot().error, "TRANSPORT_ERROR");
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});
