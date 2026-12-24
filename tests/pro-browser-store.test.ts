import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { z } from "zod";
import { defineContract } from "../src/execution/application/query-definition.ts";
import {
  createQueryStore,
  TransportInterruption,
  TransportRejection,
  type BrowserTransport,
} from "../src/browser/store.ts";
import { fetchTransport } from "../src/browser/fetch-transport.ts";
import { createPqeClient } from "../src/browser/client.ts";
import { twoRequestTransport } from "../src/browser/comparison-transport.ts";
import { ProgressiveReducer } from "../src/protocol/progressive.ts";
import { serializePublicSnapshot, validatePublicSnapshot } from "../src/protocol/snapshot.ts";
import { deferred, flush } from "./helpers.ts";
const contract = defineContract({
  id: "notes.list.v1",
  input: z.strictObject({ size: z.number().int().positive() }),
  base: z.strictObject({ id: z.string(), text: z.string() }),
  groups: {
    owner: z.strictObject({ name: z.string() }),
    tags: z.strictObject({ count: z.number().int().nonnegative() }),
  },
});
/** Initial with both groups pending, then a ready owner patch; tags stay pending. */
function twoGroupPrefix(requestId: string) {
  const [initial, ownerPatch] = events(requestId);
  return [{ ...initial, pendingGroups: ["owner", "tags"] }, ownerPatch];
}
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
void test("a PQE client shares configuration across independent stores and reads headers per run", async () => {
  let scope = "first";
  const requests: { url: string; scope: string | null }[] = [];
  const transportFetch: typeof fetch = async (url, init) => {
    if (typeof url !== "string") {
      throw new Error("EXPECTED_STRING_QUERY_ENDPOINT");
    }
    requests.push({ url, scope: new Headers(init?.headers).get("x-test-scope") });
    const requestId = `client-test-${requests.length}`;
    return new Response(
      events(requestId)
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
      {
        headers: {
          "content-type": "application/x-ndjson",
          "x-pqe-protocol-version": "1",
          "x-pqe-request-id": requestId,
        },
      },
    );
  };
  const configuration = {
    endpoint: "/queries",
    format: "ndjson" as const,
    headers: () => ({ "x-test-scope": scope }),
    fetch: transportFetch,
  };
  const client = createPqeClient(configuration);
  configuration.endpoint = "/unexpected";
  const options = { contract, groups: ["owner"] as const, clientBudgetMs: 3000 };
  const first = client.createStore(options);
  const second = client.createStore(options);
  assert.notEqual(first, second);
  assert.deepEqual(requests, []);

  await first.run({ size: 1 }).settled;
  assert.equal(first.getSnapshot().status, "complete");
  assert.equal(second.getSnapshot().status, "idle");

  scope = "second";
  await second.run({ size: 1 }).settled;
  assert.equal(second.getSnapshot().status, "complete");
  assert.deepEqual(requests, [
    { url: "/queries", scope: "first" },
    { url: "/queries", scope: "second" },
  ]);
  first.dispose();
  assert.equal(second.getSnapshot().status, "complete");
  second.dispose();
});

void test("browser store rejects stale generations and bounds unsettled replacement ownership", async () => {
  const gates = [1, 2, 3, 4, 5].map(() => deferred<undefined>());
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

  // Two held transports are the bound: a third run waits without opening one.
  const third = store.run({ size: 1 });
  await flush();
  const fourth = store.run({ size: 1 });
  await flush();
  const fifth = store.run({ size: 1 });
  await flush();
  assert.equal(opens, 4);
  assert.equal(store.diagnostics().activeRuns, 2);
  assert.equal(store.diagnostics().waitingRuns, 1);
  assert.equal(store.getSnapshot().generation, fifth.generation);
  assert.equal(store.getSnapshot().execution.phase, "connecting");
  gates[2]?.resolve(undefined);
  await third.settled;
  assert.equal(opens, 5);
  assert.equal(store.diagnostics().activeRuns, 2);
  assert.equal(store.diagnostics().waitingRuns, 0);
  gates[3]?.resolve(undefined);
  gates[4]?.resolve(undefined);
  await Promise.all([fourth.settled, fifth.settled]);
  assert.equal(store.getSnapshot().status, "complete");
  assert.equal(store.getSnapshot().execution.initial?.requestId, "browser-4");
  assert.equal(closes, 5);
  assert.equal(store.diagnostics().activeRuns, 0);
  unsubscribeSecond();
  store.dispose();
  assert.equal(store.diagnostics().subscribers, 0);
});
void test("cancellation and settlement during open own the response through close", async () => {
  const release = deferred<undefined>();
  let activeAtOpen = 0;
  let aborted = false;
  let joined = false;
  let closes = 0;
  let pending: Promise<void> | undefined;
  const transport: BrowserTransport<{ size: number }> = {
    async open(_request, signal) {
      activeAtOpen = store.diagnostics().activeRuns;
      store.cancel();
      aborted = signal.aborted;
      pending = store.settled().then(() => {
        joined = true;
      });
      return {
        requestId: "cancel-during-open",
        chunks: (async function* () {
          yield encode(events("cancel-during-open")[0]);
        })(),
        close() {
          closes++;
          return release.promise;
        },
      };
    },
  };
  const store = createQueryStore({ contract, groups: ["owner"], transport, clientBudgetMs: 1000 });
  const run = store.run({ size: 1 });
  try {
    await flush();
    assert.equal(activeAtOpen, 1);
    assert.equal(aborted, true);
    assert.equal(closes, 1);
    assert.equal(joined, false);
    assert.equal(store.diagnostics().activeRuns, 1);
  } finally {
    release.resolve(undefined);
    await Promise.all([run.settled, pending]);
  }
  assert.equal(joined, true);
  assert.equal(store.getSnapshot().status, "cancelled");
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});

void test("disposing from the previous run's abort handler prevents the replacement from opening", async () => {
  let opens = 0;
  let closes = 0;
  const transport: BrowserTransport<{ size: number }> = {
    async open(_request, signal) {
      opens++;
      signal.addEventListener("abort", () => store.dispose(), { once: true });
      return {
        requestId: "dispose-on-abort",
        chunks: (async function* () {
          yield encode(events("dispose-on-abort")[0]);
        })(),
        async close() {
          closes++;
        },
      };
    },
  };
  const store = createQueryStore({ contract, groups: ["owner"], transport, clientBudgetMs: 1000 });
  const first = store.run({ size: 1 });
  const second = store.run({ size: 1 });
  await Promise.all([first.settled, second.settled]);
  assert.equal(opens, 1);
  assert.equal(closes, 1);
  assert.equal(store.getSnapshot().status, "disposed");
  assert.equal(store.diagnostics().activeRuns, 0);
});

void test("dispose during input or response validation stays terminal", async () => {
  for (const phase of ["input", "response"]) {
    let opens = 0;
    let closes = 0;
    function dispose(): void {
      store.dispose();
    }
    const store = createQueryStore({
      contract: {
        ...contract,
        input: {
          parse(value) {
            if (phase === "input") {
              dispose();
            }
            return contract.input.parse(value);
          },
        },
        base: {
          parse(value) {
            if (phase === "response") {
              dispose();
            }
            return contract.base.parse(value);
          },
        },
      },
      groups: ["owner"],
      clientBudgetMs: 1000,
      transport: {
        async open() {
          opens++;
          return {
            requestId: "dispose-on-parse",
            chunks: (async function* () {
              yield encode(events("dispose-on-parse")[0]);
            })(),
            async close() {
              closes++;
            },
          };
        },
      },
    });
    if (phase === "input") {
      assert.throws(() => store.run({ size: 1 }), /STORE_RUN_LIMIT/u);
      assert.equal(opens, 0);
    } else {
      await store.run({ size: 1 }).settled;
      assert.equal(opens, 1);
    }
    assert.equal(closes, opens);
    assert.equal(store.getSnapshot().status, "disposed");
    assert.equal(store.diagnostics().activeRuns, 0);
  }
});

void test("notifications skip removed subscriptions and defer new ones until the next change", async () => {
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 1000,
    transport: {
      async open() {
        throw new Error("OPEN_FAILED");
      },
    },
  });
  const seen: string[] = [];
  const unsubscribe = store.subscribe(() => {
    unsubscribe();
    remove();
    store.subscribe(() => seen.push(store.getSnapshot().status));
  });
  const remove = store.subscribe(() => seen.push("removed"));
  await store.run({ size: 1 }).settled;
  assert.deepEqual(seen, ["error"]);
  store.dispose();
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
function refreshOptions(status: "full" | "partial" | "failed" = "full") {
  const [initial, patch, complete] = events("seed");
  const reducer = new ProgressiveReducer(contract, ["owner"], "seed");
  reducer.accept(initial);
  if (status === "full") {
    reducer.accept(patch);
    reducer.accept(complete);
  } else {
    const code = status === "partial" ? "DEADLINE_EXCEEDED" : "INTERNAL_ERROR";
    reducer.accept({
      ...complete,
      seq: 1,
      status,
      reason: status === "partial" ? "deadline" : "internal_error",
      pendingResolution: [{ group: "owner", result: { status: "error", code } }],
      summary: { entities: 1, requestedCells: 1, ready: 0, unavailable: 0, error: 1, skipped: 0 },
    });
  }
  return {
    contract,
    groups: ["owner"] as const,
    initialSnapshot: reducer.snapshot,
    clientBudgetMs: 1000,
    previousData: true,
  };
}

function refreshResponse(requestId: string, body: readonly unknown[] = events(requestId)) {
  return {
    requestId,
    chunks: (async function* () {
      for (const row of body) {
        yield encode(row);
      }
    })(),
    async close() {
      // The in-memory response owns no reader.
    },
  };
}

void test("previousData is opt-in and only full or partial completions qualify", async () => {
  const signals: AbortSignal[] = [];
  const transport: BrowserTransport<{ size: number }> = {
    async open({ input }, signal) {
      signals.push(signal);
      return refreshResponse(`fresh-${input.size}`);
    },
  };
  const { previousData, ...options } = refreshOptions();
  const invalid = { ...options, transport, previousData };
  // A JavaScript caller may supply a truthy string instead of opting in with a boolean.
  Reflect.set(invalid, "previousData", "true");
  assert.throws(() => createQueryStore(invalid), /INVALID_STORE_OPTIONS/u);
  for (const config of [options, { ...options, previousData: false }, refreshOptions("failed")]) {
    const store = createQueryStore({ ...config, transport });
    const run = store.run({ size: 1 });
    assert.equal(store.getSnapshot().previousData, undefined);
    assert.equal(store.getSnapshot().execution.initial, null);
    if (!("previousData" in config) || !config.previousData) {
      assert.equal(Object.hasOwn(store.getSnapshot(), "previousData"), false);
    }
    await run.settled;
    store.dispose();
  }
  const store = createQueryStore({ ...refreshOptions("partial"), transport });
  const seed = store.getServerSnapshot();
  const first = store.run({ size: 1 });
  assert.equal(store.getSnapshot().previousData, seed.execution);
  assert.equal(store.getSnapshot().previousData?.completion?.status, "partial");
  await first.settled;
  const fresh = store.getSnapshot().execution;
  assert.equal(fresh.initial?.requestId, "fresh-1");
  assert.equal(store.getSnapshot().previousData, undefined);
  assert.throws(() => store.run({ size: 0 }));
  const second = store.run({ size: 2 });
  assert.equal(store.getSnapshot().previousData, fresh);
  assert.equal(store.getServerSnapshot(), seed);
  assert.equal(seed.previousData, undefined);
  await second.settled;
  assert.equal(store.getSnapshot().execution.initial?.requestId, "fresh-2");
  for (const signal of signals) {
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
  store.dispose();
});

void test("rapid replacements keep one page until the current initial, without merging patches", async () => {
  const stale = deferred<undefined>();
  const initial = deferred<undefined>();
  const patches = deferred<undefined>();
  const opened: number[] = [];
  const store = createQueryStore({
    ...refreshOptions(),
    transport: {
      async open({ input }) {
        opened.push(input.size);
        if (input.size === 1) {
          await stale.promise;
          return refreshResponse("superseded");
        }
        const requestId = `current-${input.size}`;
        const [page, patch, complete] = events(requestId);
        return {
          ...refreshResponse(requestId),
          chunks: (async function* () {
            await initial.promise;
            yield encode(page);
            await patches.promise;
            yield encode(patch);
            yield encode(complete);
          })(),
        };
      },
    },
  });
  const seed = store.getSnapshot().execution;
  const first = store.run({ size: 1 });
  const second = store.run({ size: 2 });
  const connecting = store.getSnapshot();
  assert.equal(connecting.generation, second.generation);
  assert.equal(connecting.status, "running");
  assert.equal(connecting.execution.phase, "connecting");
  assert.equal(connecting.execution.initial, null);
  assert.equal(connecting.previousData, seed);
  assert.equal(connecting.previousData?.patches.length, 1);
  assert.equal(Object.isFrozen(connecting.previousData), true);
  assert.equal(Object.hasOwn(seed, "previousData"), false);
  stale.resolve(undefined);
  await first.settled;
  assert.equal(store.getSnapshot(), connecting);
  initial.resolve(undefined);
  await flush();
  const streaming = store.getSnapshot();
  assert.equal(streaming.execution.initial?.requestId, "current-2");
  assert.deepEqual(streaming.execution.patches, []);
  assert.equal(streaming.previousData, undefined);
  const third = store.run({ size: 3 });
  assert.equal(store.getSnapshot().previousData, undefined);
  await flush();
  // Both transports are taken: the newest input waits and never opens a third one.
  const fourth = store.run({ size: 4 });
  await flush();
  assert.deepEqual(opened, [1, 2, 3]);
  assert.equal(store.diagnostics().activeRuns, 2);
  assert.equal(store.diagnostics().waitingRuns, 1);
  patches.resolve(undefined);
  await Promise.all([second.settled, third.settled, fourth.settled]);
  assert.deepEqual(opened, [1, 2, 3, 4]);
  assert.equal(store.getSnapshot().status, "complete");
  assert.equal(store.getSnapshot().execution.initial?.requestId, "current-4");
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});

/** A transport that stays open until released, whatever its signal says. */
function heldTransport() {
  const opened: number[] = [];
  const held: ReturnType<typeof deferred<undefined>>[] = [];
  let open = 0;
  let peak = 0;
  const transport: BrowserTransport<{ size: number }> = {
    async open({ input }) {
      opened.push(input.size);
      peak = Math.max(peak, ++open);
      const gate = deferred<undefined>();
      held.push(gate);
      const response = refreshResponse(`held-${input.size}`);
      return {
        ...response,
        chunks: (async function* () {
          await gate.promise;
          yield* response.chunks;
        })(),
        async close() {
          await gate.promise;
          open--;
        },
      };
    },
  };
  return { transport, opened, held, peak: () => peak };
}
const heldOptions = { contract, groups: ["owner"] as const, clientBudgetMs: 1000 };

void test("a burst within one turn sends the last input and opens at most two transports", async () => {
  for (const count of [3, 20, 100]) {
    let open = 0;
    let peak = 0;
    const opened: number[] = [];
    const store = createQueryStore({
      ...heldOptions,
      transport: {
        async open({ input }) {
          opened.push(input.size);
          peak = Math.max(peak, ++open);
          return {
            ...refreshResponse(`burst-${input.size}`),
            async close() {
              open--;
            },
          };
        },
      },
    });
    const runs = Array.from({ length: count }, (_, index) => store.run({ size: index + 1 }));
    await Promise.all(runs.map((run) => run.settled));
    assert.deepEqual(opened, [1, 2, count]);
    assert.equal(peak, 2);
    assert.equal(store.getSnapshot().status, "complete");
    assert.equal(store.getSnapshot().generation, count);
    assert.equal(store.getSnapshot().execution.initial?.requestId, `burst-${count}`);
    assert.equal(store.diagnostics().waitingRuns, 0);
    store.dispose();
  }
});

void test("a busy store keeps only the latest input and sends it when a transport closes", async () => {
  const { transport, opened, held } = heldTransport();
  const store = createQueryStore({ ...heldOptions, transport });
  const first = store.run({ size: 1 });
  const second = store.run({ size: 2 });
  const replaced = store.run({ size: 3 });
  const latest = store.run({ size: 4 });
  await replaced.settled;
  assert.deepEqual(opened, [1, 2]);
  assert.equal(store.getSnapshot().generation, latest.generation);
  assert.equal(store.getSnapshot().status, "running");
  assert.equal(store.diagnostics().waitingRuns, 1);
  let joined = false;
  const all = store.settled().then(() => {
    joined = true;
  });
  held[1]?.resolve(undefined);
  await second.settled;
  assert.deepEqual(opened, [1, 2, 4]);
  held[0]?.resolve(undefined);
  await first.settled;
  await flush();
  assert.equal(joined, false);
  held[2]?.resolve(undefined);
  await Promise.all([latest.settled, all]);
  assert.deepEqual(opened, [1, 2, 4]);
  assert.equal(store.getSnapshot().execution.initial?.requestId, "held-4");
  assert.equal(store.getSnapshot().status, "complete");
  store.dispose();
});

void test("delayMs sends an input only after it has rested", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { transport, opened, held } = heldTransport();
  const store = createQueryStore({ ...heldOptions, transport });
  const first = store.run({ size: 1 });
  held[0]?.resolve(undefined);
  await first.settled;

  const typed = store.run({ size: 2 }, { delayMs: 200 });
  assert.equal(store.getSnapshot().status, "running");
  assert.equal(store.getSnapshot().generation, typed.generation);
  t.mock.timers.tick(199);
  const rested = store.run({ size: 3 }, { delayMs: 200 });
  await typed.settled;
  t.mock.timers.tick(199);
  assert.deepEqual(opened, [1]);
  assert.equal(store.diagnostics().activeRuns, 0);
  assert.equal(store.diagnostics().waitingRuns, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(opened, [1, 3]);
  held[1]?.resolve(undefined);
  await rested.settled;
  assert.equal(store.getSnapshot().execution.initial?.requestId, "held-3");

  // Without a delay the same store sends at once and drops the resting input.
  const dropped = store.run({ size: 4 }, { delayMs: 200 });
  const pressed = store.run({ size: 5 });
  assert.deepEqual(opened, [1, 3, 5]);
  await dropped.settled;
  t.mock.timers.tick(200);
  assert.deepEqual(opened, [1, 3, 5]);
  held[2]?.resolve(undefined);
  await pressed.settled;
  store.dispose();
});

void test("the mode search lets an input rest unless the run says otherwise", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { id, input, base, groups } = contract;
  const search = defineContract({ id, mode: "search", input, base, groups });
  const { transport, opened, held } = heldTransport();
  const store = createQueryStore({ ...heldOptions, contract: search, transport });
  const typed = store.run({ size: 1 });
  t.mock.timers.tick(299);
  const rested = store.run({ size: 2 });
  await typed.settled;
  t.mock.timers.tick(299);
  assert.deepEqual(opened, []);
  t.mock.timers.tick(1);
  assert.deepEqual(opened, [2]);
  held[0]?.resolve(undefined);
  await rested.settled;

  const dropped = store.run({ size: 3 });
  const pressed = store.run({ size: 4 }, { delayMs: 0 });
  assert.deepEqual(opened, [2, 4]);
  await dropped.settled;
  held[1]?.resolve(undefined);
  await pressed.settled;
  t.mock.timers.tick(300);
  assert.deepEqual(opened, [2, 4]);
  store.dispose();

  // A budget that ends before the rest would never send anything.
  const options = { ...heldOptions, contract: search, transport };
  assert.throws(
    () => createQueryStore({ ...options, clientBudgetMs: 300 }),
    /INVALID_STORE_OPTIONS/u,
  );
  createQueryStore({ ...options, clientBudgetMs: 301 }).dispose();
});

void test("the client budget is at most 30 seconds", () => {
  const { transport } = heldTransport();
  const create = (clientBudgetMs: number) =>
    createQueryStore({ ...heldOptions, clientBudgetMs, transport });
  create(30_000).dispose();
  for (const wrong of [30_001, 0, 0.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => create(wrong), /INVALID_STORE_OPTIONS/u);
  }
});

void test("a new input aborts the running one at once, also while the new one rests", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const { transport, opened, held } = heldTransport();
  const store = createQueryStore({
    ...heldOptions,
    transport: {
      open(request, current) {
        signal ??= current;
        return transport.open(request, current);
      },
    },
  });
  store.run({ size: 1 });
  store.run({ size: 2 });
  assert.equal(signal?.aborted, true);
  const resting = store.run({ size: 3 }, { delayMs: 100 });
  // The delay is over, but both transports are still closing.
  t.mock.timers.tick(100);
  assert.deepEqual(opened, [1, 2]);
  held[0]?.resolve(undefined);
  held[1]?.resolve(undefined);
  await flush();
  assert.deepEqual(opened, [1, 2, 3]);
  held[2]?.resolve(undefined);
  await resting.settled;
  assert.equal(store.getSnapshot().execution.initial?.requestId, "held-3");
  store.dispose();
});

void test("cancel, disposal and the client budget end a waiting run without a request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cause of ["delay", "busy"]) {
    for (const action of ["cancel", "store", "deadline", "dispose"]) {
      const { transport, opened, held } = heldTransport();
      const store = createQueryStore({ ...refreshOptions(), transport });
      if (cause === "busy") {
        store.run({ size: 1 });
        store.run({ size: 2 });
      }
      const before = [...opened];
      const waiting =
        cause === "busy"
          ? store.run({ size: 3 })
          : store.run({ size: 3 }, { delayMs: action === "deadline" ? 999 : 200 });
      assert.ok(store.getSnapshot().previousData);
      let joined = false;
      if (action === "cancel") {
        waiting.cancel();
      } else if (action === "store") {
        store.cancel();
      } else if (action === "dispose") {
        store.dispose();
      } else if (cause === "busy") {
        t.mock.timers.tick(1000);
      } else {
        // The delay is part of the budget: one millisecond is left for the request.
        t.mock.timers.tick(999);
        assert.deepEqual(opened, [3]);
        t.mock.timers.tick(1);
      }
      const all = store.settled().then(() => {
        joined = true;
      });
      assert.equal(store.getSnapshot().previousData, undefined);
      if (cause === "busy" || action !== "deadline") {
        await waiting.settled;
        assert.deepEqual(opened, before);
        assert.equal(store.diagnostics().waitingRuns, 0);
      }
      if (cause === "delay" && action !== "deadline") {
        await all;
        assert.equal(joined, true);
      }
      for (const gate of held) {
        gate.resolve(undefined);
      }
      await Promise.all([waiting.settled, all]);
      t.mock.timers.tick(5000);
      await flush();
      assert.deepEqual(opened, action === "deadline" && cause === "delay" ? [3] : before);
      assert.equal(store.diagnostics().activeRuns, 0);
      const { status, error } = store.getSnapshot();
      if (action === "dispose") {
        assert.equal(status, "disposed");
        assert.throws(() => store.run({ size: 4 }), /STORE_RUN_LIMIT/u);
      } else {
        assert.equal(status, "cancelled");
        assert.equal(error, action === "deadline" ? "CLIENT_DEADLINE" : "CANCELLED");
      }
      store.dispose();
    }
  }
});

void test("a cancelled waiting run has its final status when the store reports settlement", async () => {
  const { transport } = heldTransport();
  const store = createQueryStore({ ...heldOptions, transport });
  const timers = () =>
    process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
  const before = timers();
  store.run({ size: 1 }, { delayMs: 500 });
  assert.equal(timers(), before + 2);
  store.cancel();
  await store.settled();
  assert.equal(store.getSnapshot().status, "cancelled");
  assert.equal(timers(), before);
  store.dispose();
});

void test("an invalid delay or input changes nothing, also while a run waits", async () => {
  const { transport, opened, held } = heldTransport();
  const store = createQueryStore({ ...heldOptions, transport });
  store.run({ size: 1 });
  store.run({ size: 2 });
  const waiting = store.run({ size: 3 });
  const before = store.getSnapshot();
  for (const delayMs of [-1, 0.5, 1000, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => store.run({ size: 4 }, { delayMs }), /INVALID_RUN_OPTIONS/u);
  }
  assert.throws(() => store.run({ size: 0 }));
  assert.equal(store.getSnapshot(), before);
  assert.equal(store.diagnostics().waitingRuns, 1);
  held[0]?.resolve(undefined);
  held[1]?.resolve(undefined);
  await flush();
  held[2]?.resolve(undefined);
  await waiting.settled;
  assert.deepEqual(opened, [1, 2, 3]);
  assert.equal(store.getSnapshot().status, "complete");
  store.dispose();
});

void test("a run started from an abort handler or from open replaces the one being started", async () => {
  for (const from of ["abort", "open"]) {
    const { transport, opened, held } = heldTransport();
    let nested: ReturnType<typeof store.run> | undefined;
    const store = createQueryStore({
      ...heldOptions,
      transport: {
        open(request, signal) {
          const response = transport.open(request, signal);
          if (request.input.size === 1) {
            if (from === "open") {
              nested = store.run({ size: 9 });
            } else {
              signal.addEventListener("abort", () => (nested = store.run({ size: 9 })), {
                once: true,
              });
            }
          }
          return response;
        },
      },
    });
    const outer = [store.run({ size: 1 })];
    if (from === "abort") {
      outer.push(store.run({ size: 2 }));
    }
    assert.ok(nested);
    assert.deepEqual(opened, [1, 9]);
    assert.equal(store.getSnapshot().generation, nested.generation);
    for (const gate of held) {
      gate.resolve(undefined);
    }
    await Promise.all([...outer, nested].map((run) => run.settled));
    assert.deepEqual(opened, [1, 9]);
    assert.equal(store.getSnapshot().execution.initial?.requestId, "held-9");
    assert.equal(store.diagnostics().activeRuns, 0);
    assert.equal(store.diagnostics().waitingRuns, 0);
    store.dispose();
  }
});

void test("random runs, delays, cancellations and slow closes keep the bound and the last input", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let seed = 20261224;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let waited = 0;
  for (let round = 0; round < 400; round++) {
    const { transport, opened, held, peak } = heldTransport();
    const store = createQueryStore({ ...heldOptions, clientBudgetMs: 10000, transport });
    const runs: ReturnType<typeof store.run>[] = [];
    let last: number | undefined;
    for (let step = 1; step <= 14; step++) {
      const action = random();
      if (action < 0.6) {
        runs.push(store.run({ size: step }, { delayMs: random() < 0.5 ? 0 : 100 }));
        last = step;
      } else if (action < 0.7) {
        store.cancel();
        last = undefined;
      } else if (action < 0.85) {
        held[Math.floor(random() * held.length)]?.resolve(undefined);
      } else {
        t.mock.timers.tick(random() < 0.5 ? 60 : 120);
      }
      if (random() < 0.5) {
        await flush();
      }
      waited += store.diagnostics().waitingRuns;
    }
    for (let turn = 0; turn < 8; turn++) {
      t.mock.timers.tick(100);
      for (const gate of held) {
        gate.resolve(undefined);
      }
      await flush();
    }
    await Promise.all([store.settled(), ...runs.map((run) => run.settled)]);
    const context = `round ${round}, opened ${opened.join()}`;
    assert.ok(peak() <= 2, context);
    assert.equal(new Set(opened).size, opened.length, context);
    assert.equal(store.diagnostics().activeRuns, 0, context);
    assert.equal(store.diagnostics().waitingRuns, 0, context);
    const { status, execution } = store.getSnapshot();
    if (last === undefined) {
      assert.notEqual(status, "running", context);
    } else {
      assert.equal(opened.at(-1), last, context);
      assert.equal(status, "complete", context);
      assert.equal(execution.initial?.requestId, `held-${last}`, context);
    }
    store.dispose();
  }
  assert.ok(waited > 400);
});

void test("an empty initial replaces previousData even before completion", async () => {
  const end = deferred<undefined>();
  const store = createQueryStore({
    ...refreshOptions(),
    transport: {
      async open() {
        return {
          ...refreshResponse("empty"),
          chunks: (async function* () {
            yield encode({
              ...events("empty")[0],
              page: { items: [], pageInfo: { endCursor: null, hasNextPage: false } },
              pendingGroups: [],
            });
            await end.promise;
          })(),
        };
      },
    },
  });
  const run = store.run({ size: 1 });
  assert.ok(store.getSnapshot().previousData);
  await flush();
  assert.deepEqual(store.getSnapshot().execution.initial?.page.items, []);
  assert.equal(store.getSnapshot().previousData, undefined);
  end.resolve(undefined);
  await run.settled;
  assert.equal(store.getSnapshot().status, "interrupted");
  const retry = store.run({ size: 1 });
  assert.equal(store.getSnapshot().previousData, undefined);
  await retry.settled;
  store.dispose();
});

void test("rejection, failure and interruption clear previousData before another run", async () => {
  for (const [error, open] of [
    [
      "REJECTED",
      async () => {
        throw new TransportRejection(403, "FORBIDDEN");
      },
    ],
    [
      "TRANSPORT_ERROR",
      async () => {
        throw new Error("OFFLINE");
      },
    ],
    ["PROTOCOL_ERROR", async () => refreshResponse("wrong", events("other"))],
    ["CLIENT_INTERRUPTED", async () => refreshResponse("eof", [])],
  ] as const) {
    const store = createQueryStore({ ...refreshOptions(), transport: { open } });
    const run = store.run({ size: 1 });
    assert.ok(store.getSnapshot().previousData);
    await run.settled;
    assert.equal(store.getSnapshot().error, error);
    assert.equal(store.getSnapshot().previousData, undefined);
    const retry = store.run({ size: 2 });
    assert.equal(store.getSnapshot().previousData, undefined);
    await retry.settled;
    store.dispose();
  }
});

void test("abort clears previousData immediately while the original transport stays owned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["cancel", "store", "deadline", "dispose"]) {
    const gate = deferred<undefined>();
    const store = createQueryStore({
      ...refreshOptions(),
      transport: {
        async open() {
          await gate.promise;
          return refreshResponse("late");
        },
      },
    });
    const run = store.run({ size: 1 });
    assert.ok(store.getSnapshot().previousData);
    if (action === "cancel") {
      run.cancel();
    } else if (action === "store") {
      store.cancel();
    } else if (action === "deadline") {
      t.mock.timers.tick(1000);
    } else {
      store.dispose();
    }
    assert.equal(store.getSnapshot().previousData, undefined);
    assert.equal(store.diagnostics().activeRuns, 1);
    gate.resolve(undefined);
    await run.settled;
    assert.equal(store.diagnostics().activeRuns, 0);
    if (action === "dispose") {
      assert.equal(store.getSnapshot().status, "disposed");
    } else {
      assert.equal(
        store.getSnapshot().error,
        action === "deadline" ? "CLIENT_DEADLINE" : "CANCELLED",
      );
    }
    store.dispose();
  }
});

void test("browser EOF without complete is interruption and dispose owns original transport cleanup", async () => {
  let closed = 0;
  const store = createQueryStore({
    contract,
    groups: ["owner", "tags"],
    clientBudgetMs: 1000,
    transport: {
      async open() {
        return {
          requestId: "truncated",
          chunks: (async function* () {
            for (const event of twoGroupPrefix("truncated")) {
              yield encode(event);
            }
          })(),
          async close() {
            closed++;
          },
        };
      },
    },
  });
  await store.run({ size: 1 }).settled;
  const state = store.getSnapshot();
  assert.equal(state.status, "interrupted");
  assert.equal(state.error, "CLIENT_INTERRUPTED");
  assert.equal(state.execution.phase, "interrupted");
  assert.equal(state.execution.completion, null);
  assert.deepEqual(
    state.execution.initial?.page.items.map((item) => item.id),
    ["note:α"],
  );
  assert.deepEqual(
    state.execution.patches.map((patch) => [patch.group, patch.items[0]?.result.status]),
    [["owner", "ready"]],
  );
  assert.deepEqual(state.execution.interruption, {
    code: "CLIENT_INTERRUPTED",
    pendingGroups: ["tags"],
  });
  assert.equal(closed, 1);
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
  assert.throws(() => store.run({ size: 1 }));
});

void test("a transport interruption after the initial event is a client interruption", async () => {
  let closed = 0;
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 1000,
    transport: {
      async open() {
        return {
          requestId: "network-cut",
          chunks: (async function* () {
            yield encode(events("network-cut")[0]);
            throw new TransportInterruption(new TypeError("network error"));
          })(),
          async close() {
            closed++;
          },
        };
      },
    },
  });
  await store.run({ size: 1 }).settled;
  const state = store.getSnapshot();
  assert.equal(state.status, "interrupted");
  assert.equal(state.error, "CLIENT_INTERRUPTED");
  assert.equal(state.execution.initial?.page.items.length, 1);
  assert.deepEqual(state.execution.interruption?.pendingGroups, ["owner"]);
  assert.equal(closed, 1);
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});

void test("fetch transport reports a body read failure after the initial event as an interruption", async () => {
  const requestId = "fetch-cut";
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encode(events(requestId)[0]));
    },
    pull(controller) {
      pulls++;
      controller.error(new TypeError("network error"));
    },
  });
  const transport = fetchTransport(contract, {
    endpoint: "/v1/query/ndjson",
    format: "ndjson",
    fetch: async () =>
      new Response(body, {
        headers: {
          "content-type": "application/x-ndjson",
          "x-pqe-request-id": requestId,
          "x-pqe-protocol-version": "1",
        },
      }),
  });
  const store = createQueryStore({ contract, groups: ["owner"], transport, clientBudgetMs: 1000 });
  await store.run({ size: 1 }).settled;
  const state = store.getSnapshot();
  assert.ok(pulls >= 1);
  assert.equal(state.status, "interrupted");
  assert.equal(state.error, "CLIENT_INTERRUPTED");
  assert.equal(state.execution.initial?.page.items.length, 1);
  assert.deepEqual(state.execution.interruption?.pendingGroups, ["owner"]);
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});

void test("fetch transport refuses a successful answer without protocol version 1 before reading it", async () => {
  for (const version of [undefined, "2", "1.0"]) {
    let pulls = 0;
    let cancelled = 0;
    const transport = fetchTransport(contract, {
      endpoint: "/v1/query/ndjson",
      format: "ndjson",
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls++;
              controller.enqueue(encode(events("unversioned")[0]));
            },
            cancel() {
              cancelled++;
            },
          }),
          {
            headers: {
              "content-type": "application/x-ndjson",
              "x-pqe-request-id": "unversioned",
              ...(version === undefined ? {} : { "x-pqe-protocol-version": version }),
            },
          },
        ),
    });
    await assert.rejects(
      transport.open(
        { query: contract.id, input: { size: 1 }, defer: [] },
        new AbortController().signal,
      ),
      /UNSUPPORTED_PROTOCOL_VERSION/u,
    );
    const store = createQueryStore({
      contract,
      groups: ["owner"],
      transport,
      clientBudgetMs: 1000,
    });
    await store.run({ size: 1 }).settled;
    assert.equal(store.getSnapshot().status, "error");
    assert.equal(store.getSnapshot().error, "TRANSPORT_ERROR");
    assert.equal(store.getSnapshot().execution.initial, null);
    assert.equal(store.diagnostics().activeRuns, 0);
    store.dispose();
    assert.equal(cancelled, 2, `version ${String(version)}: each unread body is cancelled`);
    assert.ok(pulls <= 2, `version ${String(version)}: no event is consumed`);
  }
});

void test("a malformed event after the initial event stays a protocol error", async () => {
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 1000,
    transport: {
      async open() {
        const [initial, patch] = events("malformed");
        return {
          requestId: "malformed",
          chunks: (async function* () {
            yield encode(initial);
            yield encode({
              ...patch,
              items: [{ id: "note:unknown", result: { status: "ready" } }],
            });
          })(),
          async close() {
            /* The generator owns no reader. */
          },
        };
      },
    },
  });
  await store.run({ size: 1 }).settled;
  const state = store.getSnapshot();
  assert.equal(state.status, "error");
  assert.equal(state.error, "PROTOCOL_ERROR");
  assert.equal(state.execution.interruption, undefined);
  store.dispose();
});

void test("reducer interruption keeps accepted data, closes pending groups once and rejects later events", () => {
  const reducer = new ProgressiveReducer(contract, ["owner", "tags"], "reducer-cut");
  const [initial, ownerPatch] = twoGroupPrefix("reducer-cut");
  reducer.accept(initial);
  reducer.accept(ownerPatch);
  const before = reducer.snapshot;
  reducer.interrupt();
  const after = reducer.snapshot;
  assert.equal(after.phase, "interrupted");
  assert.equal(after.initial, before.initial);
  assert.equal(after.patches, before.patches);
  assert.deepEqual(after.interruption, { code: "CLIENT_INTERRUPTED", pendingGroups: ["tags"] });
  assert.equal(Object.isFrozen(after.interruption), true);
  assert.throws(() => reducer.interrupt(), /NOT_INTERRUPTIBLE/u);
  assert.throws(() => {
    reducer.accept({ ...events("reducer-cut")[1], seq: 2, group: "tags" });
  }, /INVALID_SEQUENCE/u);
  assert.throws(() => reducer.end(), /MISSING_COMPLETE/u);

  const complete = new ProgressiveReducer(contract, ["owner"], "complete");
  events("complete").forEach((event) => complete.accept(event));
  assert.throws(() => complete.interrupt(), /NOT_INTERRUPTIBLE/u);
  assert.equal(complete.snapshot.interruption, undefined);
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

function problemResponse(
  status: number,
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = { "content-type": "application/problem+json" },
): Response {
  return new Response(body, { status, headers: { "x-pqe-request-id": "problem-1", ...headers } });
}
const overloaded = JSON.stringify({
  type: "about:blank",
  title: "Service Unavailable",
  status: 503,
  code: "OVERLOADED",
  requestId: "problem-1",
});

void test("a bounded pre-initial problem document is surfaced as a typed rejection", async () => {
  const transport = fetchTransport(contract, {
    endpoint: "/v1/query/ndjson",
    format: "ndjson",
    fetch: async () =>
      problemResponse(503, overloaded, {
        "content-type": "application/problem+json; charset=utf-8",
      }),
  });
  const store = createQueryStore({ contract, groups: ["owner"], transport, clientBudgetMs: 1000 });
  await store.run({ size: 1 }).settled;
  const state = store.getSnapshot();
  assert.equal(state.status, "error");
  assert.equal(state.error, "REJECTED");
  assert.deepEqual(state.rejection, { status: 503, code: "OVERLOADED" });
  assert.equal(state.execution.initial, null);
  store.dispose();
});

void test("an oversized, invalid or untyped problem body is a transport error and the reader is cancelled", async () => {
  let cancelled = 0;
  const endless = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024).fill(32));
      },
      cancel() {
        cancelled++;
      },
    });
  const bodies: readonly (() => Response)[] = [
    () => problemResponse(503, endless()),
    () => problemResponse(503, endless(), { "content-type": "text/html" }),
    () => problemResponse(500, overloaded),
    () => problemResponse(503, overloaded.replace("OVERLOADED", "PRIVATE_CODE")),
    () => problemResponse(503, overloaded.replace('"problem-1"', '"other-request"')),
    () => problemResponse(503, overloaded.replace("}", ',"detail":"tenant-42"}')),
  ];
  for (const body of bodies) {
    const transport = fetchTransport(contract, {
      endpoint: "/v1/query/ndjson",
      format: "ndjson",
      fetch: async () => body(),
    });
    const store = createQueryStore({
      contract,
      groups: ["owner"],
      transport,
      clientBudgetMs: 1000,
    });
    await store.run({ size: 1 }).settled;
    const state = store.getSnapshot();
    assert.equal(state.status, "error");
    assert.equal(state.error, "TRANSPORT_ERROR");
    assert.equal(state.rejection, null);
    assert.doesNotMatch(JSON.stringify(state), /tenant-42|PRIVATE_CODE/u);
    store.dispose();
  }
  assert.equal(cancelled, 2);
});

void test("the comparison transport surfaces an enrichment problem and interrupts on a failed second request", async () => {
  const root = {
    phase: "complete",
    initial: { ...events("problem-1")[0], pendingGroups: [] },
    patches: [],
    completion: {
      ...events("problem-1")[2],
      seq: 1,
      summary: { entities: 1, requestedCells: 0, ready: 0, unavailable: 0, error: 0, skipped: 0 },
    },
  };
  const rootResponse = () =>
    new Response(JSON.stringify(root), {
      headers: {
        "content-type": "application/json",
        "x-pqe-request-id": "problem-1",
        "x-pqe-protocol-version": "1",
      },
    });
  const cases: readonly [() => Promise<Response>, "REJECTED" | "CLIENT_INTERRUPTED"][] = [
    [async () => problemResponse(503, overloaded), "REJECTED"],
    [
      async () => {
        throw new TypeError("network error");
      },
      "CLIENT_INTERRUPTED",
    ],
  ];
  for (const [second, expected] of cases) {
    let calls = 0;
    const transport = twoRequestTransport(contract, {
      rootEndpoint: "/v1/query/json",
      enrichmentEndpoint: "/v1/enrichment",
      fetch: async () => (calls++ === 0 ? rootResponse() : await second()),
    });
    const store = createQueryStore({
      contract,
      groups: ["owner"],
      transport,
      clientBudgetMs: 1000,
    });
    await store.run({ size: 1 }).settled;
    const state = store.getSnapshot();
    assert.equal(calls, 2);
    assert.equal(state.execution.initial?.page.items.length, 1);
    assert.equal(state.error, expected);
    if (expected === "REJECTED") {
      assert.equal(state.status, "error");
      assert.deepEqual(state.rejection, { status: 503, code: "OVERLOADED" });
    } else {
      assert.equal(state.status, "interrupted");
      assert.deepEqual(state.execution.interruption?.pendingGroups, ["owner"]);
    }
    store.dispose();
  }
});

void test("a transport that never yields ends with CLIENT_DEADLINE and is closed once", async () => {
  let closes = 0;
  const store = createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 20,
    transport: {
      async open(_request, signal) {
        return {
          requestId: "deadline",
          chunks: (async function* () {
            await new Promise<never>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("READER_ABORTED")), {
                once: true,
              });
            });
            yield new Uint8Array();
          })(),
          async close() {
            closes++;
          },
        };
      },
    },
  });
  await store.run({ size: 1 }).settled;
  const state = store.getSnapshot();
  assert.equal(state.status, "cancelled");
  assert.equal(state.error, "CLIENT_DEADLINE");
  assert.equal(closes, 1);
  assert.equal(store.diagnostics().activeRuns, 0);
  store.dispose();
});
