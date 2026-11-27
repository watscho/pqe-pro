import assert from "node:assert/strict";
import test from "node:test";
import { CooperativeProvider } from "../src/reference-provider/application/provider.ts";
import type {
  CooperativeBusiness,
  ProviderStore,
} from "../src/reference-provider/application/ports.ts";
import { ProviderStoreError } from "../src/reference-provider/application/store-error.ts";
import type { ProviderStatus } from "../src/reference-provider/domain/model.ts";
import { ManualClock, deferred, flush } from "./helpers.ts";

const providerId = "11111111-1111-4111-8111-111111111111";
const generation = "22222222-2222-4222-8222-222222222222";
const foreignGeneration = "33333333-3333-4333-8333-333333333333";
const operationId = "a".repeat(64);
const otherId = "b".repeat(64);

class OwnedClock extends ManualClock {
  activeTimers = 0;
  override schedule(callback: () => void, milliseconds: number): () => void {
    let armed = true;
    this.activeTimers += 1;
    const release = () => {
      if (armed) {
        armed = false;
        this.activeTimers -= 1;
      }
    };
    const stop = super.schedule(() => {
      release();
      callback();
    }, milliseconds);

    return () => {
      release();
      stop();
    };
  }
}

function settled(
  id: string,
  outcome: "ready" | "cancelled" | "rejected" = "cancelled",
): ProviderStatus {
  return {
    state: "settled",
    receipt: { providerId, operationId: id, revision: 2 },
    outcome,
    value: null,
  };
}

function fixture(
  options: Partial<Pick<ProviderStore, "begin" | "finish" | "cancel">> & {
    execute?: CooperativeBusiness["execute"];
  } = {},
) {
  const clock = new OwnedClock();
  const rows = new Map<string, ProviderStatus>();
  const cancelled = new Set<string>();
  const calls: { begin: string[]; finish: string[]; cancel: string[]; business: number } = {
    begin: [],
    finish: [],
    cancel: [],
    business: 0,
  };
  const signals: AbortSignal[] = [];
  const store: ProviderStore = {
    ready: true,
    providerId,
    owner: {
      generation,
      runtimeId: "controlled",
      containerId: "c".repeat(64),
      artifactHash: "d".repeat(64),
    },
    async claim() {
      assert.fail("Application cancellation does not acquire a new infrastructure owner");
    },
    async begin(id, requestGeneration, hash, expired) {
      calls.begin.push(id);
      const previous = rows.get(id);
      let result: Awaited<ReturnType<ProviderStore["begin"]>>;
      if (options.begin) {
        result = await options.begin(id, requestGeneration, hash, expired);
      } else if (previous?.state === "settled") {
        result = { fresh: false, status: previous };
      } else {
        result = { fresh: true, status: { state: "running", operationId: id } };
      }
      rows.set(id, result.status);

      return result;
    },
    async status(id) {
      return rows.get(id) ?? { state: "unknown", operationId: id };
    },
    async cancel(id, requestedGeneration) {
      calls.cancel.push(id);
      if (requestedGeneration !== generation) {
        throw new ProviderStoreError("not_started");
      }
      await options.cancel?.(id, requestedGeneration);
      cancelled.add(id);
      if (!rows.has(id)) {
        rows.set(id, settled(id));
      }
    },
    async finish(id, outcome, value) {
      calls.finish.push(id);
      const result = options.finish
        ? await options.finish(id, outcome, value)
        : settled(id, cancelled.has(id) ? "cancelled" : outcome);
      rows.set(id, result);

      return result;
    },
    async reconcile() {
      assert.fail("Application cancellation never releases infrastructure debt");
    },
    async close() {
      return;
    },
  };
  const provider = new CooperativeProvider({
    store,
    clock,
    now: () => 1000000 + clock.now(),
    hash: () => "e".repeat(64),
    maxDurationMs: 100,
    guardMs: 5,
    conformanceDigest: "f".repeat(64),
    business: {
      scope: "runtime_owned",
      async execute(input, context) {
        calls.business += 1;
        signals.push(context.signal);
        return options.execute ? await options.execute(input, context) : "public";
      },
    },
  });
  const dispatch = (id = operationId) =>
    provider.dispatch(
      {
        operationId: id,
        generation,
        input: "public",
        expiresAt: 1001000,
      },
      clock.now(),
    );

  return { provider, clock, calls, signals, rows, dispatch };
}

void test("matching cancellation before begin joins original finish without taking its metadata gate", async () => {
  const begin = deferred<undefined>();
  const current = fixture({
    async begin(id) {
      await begin.promise;
      return { fresh: true, status: { state: "running", operationId: id } };
    },
  });
  const dispatch = current.dispatch();
  await flush();
  const cancellation = current.provider.cancel(operationId, generation);
  assert.equal(current.provider.cancel(operationId, generation), cancellation);
  assert.deepEqual(current.provider.snapshot().mutations, { active: 1, queued: 0 });
  begin.resolve(undefined);
  assert.deepEqual(await cancellation, { accepted: true });
  assert.equal((await dispatch).state, "settled");
  assert.deepEqual(current.calls, {
    begin: [operationId],
    finish: [operationId],
    cancel: [],
    business: 0,
  });
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("live cancellation signals immediately and ACK waits for the original durable finish", async () => {
  const business = deferred<unknown>();
  const commit = deferred<undefined>();
  const current = fixture({
    async execute(_input, context) {
      context.signal.addEventListener("abort", () => business.reject(new Error("CANCELLED")), {
        once: true,
      });
      return business.promise;
    },
    async finish(id) {
      await commit.promise;
      return settled(id);
    },
  });
  const dispatch = current.dispatch();
  await flush();
  let acknowledged = false;
  const cancellation = current.provider.cancel(operationId, generation);
  const observed = cancellation.then(() => {
    acknowledged = true;
  });
  let drained = false;
  const draining = current.provider.drain().then(() => {
    drained = true;
  });
  assert.equal(current.signals[0]?.aborted, true);
  await flush();
  assert.equal(acknowledged, false);
  assert.equal(drained, false);
  assert.deepEqual(current.provider.snapshot().mutations, { active: 1, queued: 0 });
  assert.equal(current.provider.cancel(operationId, generation), cancellation);
  commit.resolve(undefined);
  await Promise.all([dispatch, observed, draining]);
  assert.deepEqual(current.calls, {
    begin: [operationId],
    finish: [operationId],
    cancel: [],
    business: 1,
  });
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("a ready finish that already won terminal ordering remains ready after a joined cancellation", async () => {
  const commit = deferred<undefined>();
  const current = fixture({
    async finish(id, outcome) {
      await commit.promise;
      return settled(id, outcome);
    },
  });
  const dispatch = current.dispatch();
  await flush();
  const cancellation = current.provider.cancel(operationId, generation);
  commit.resolve(undefined);
  const result = await dispatch;
  assert.equal(result.state === "settled" ? result.outcome : null, "ready");
  assert.deepEqual(await cancellation, { accepted: true });
  assert.deepEqual(current.calls.cancel, []);
  await current.provider.cancel(operationId, generation);
  assert.deepEqual(current.calls.cancel, [operationId]);
  assert.deepEqual(await current.provider.status(operationId), result);
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("foreign cancellation preserves the matching job and uses the durable generation check", async () => {
  const business = deferred<unknown>();
  const current = fixture({ execute: async () => business.promise });
  const dispatch = current.dispatch();
  await flush();
  await assert.rejects(current.provider.cancel(operationId, foreignGeneration), ProviderStoreError);
  assert.equal(current.signals[0]?.aborted, false);
  assert.deepEqual(current.calls.cancel, [operationId]);
  business.resolve("public");
  await dispatch;
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("no-job cancellation retains a durable tombstone and suppresses later business dispatch", async () => {
  const current = fixture();
  assert.deepEqual(await current.provider.cancel(operationId, generation), { accepted: true });
  const result = await current.dispatch();
  assert.equal(result.state === "settled" ? result.outcome : null, "cancelled");
  assert.deepEqual(current.calls, {
    begin: [operationId],
    finish: [],
    cancel: [operationId],
    business: 0,
  });
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("a job arriving during durable cancellation still receives the matching post-commit signal", async () => {
  const persist = deferred<undefined>();
  const business = deferred<unknown>();
  const current = fixture({
    cancel: async () => persist.promise,
    async execute(_input, context) {
      context.signal.addEventListener("abort", () => business.reject(new Error("CANCELLED")), {
        once: true,
      });
      return business.promise;
    },
  });
  const cancellation = current.provider.cancel(operationId, generation);
  await flush();
  const dispatch = current.dispatch();
  await flush();
  persist.resolve(undefined);
  await cancellation;
  const result = await dispatch;
  assert.equal(result.state === "settled" ? result.outcome : null, "cancelled");
  assert.equal(current.calls.business, 0);
  assert.deepEqual(current.calls.cancel, [operationId]);
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("rejected-before-start cancellation fallback never renews its original queue deadline", async () => {
  const first = deferred<undefined>();
  const second = deferred<undefined>();
  const current = fixture({
    async begin(id) {
      await (id === operationId ? first.promise : second.promise);
      return { fresh: true, status: { state: "running", operationId: id } };
    },
  });
  const dispatched = current.dispatch();
  const rejectedDispatch = assert.rejects(dispatched, ProviderStoreError);
  await flush();
  const other = current.dispatch(otherId);
  const cancelled = current.provider.cancel(operationId, generation);
  const rejectedCancel = assert.rejects(cancelled, ProviderStoreError);
  current.clock.advance(70);
  first.reject(new ProviderStoreError("not_started"));
  await rejectedDispatch;
  await flush();
  assert.deepEqual(current.provider.snapshot().mutations, { active: 1, queued: 1 });
  current.clock.advance(31);
  await rejectedCancel;
  assert.deepEqual(current.calls.cancel, []);
  second.resolve(undefined);
  await other;
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("a rejected-before-start job persists the original cancellation tombstone within remaining time", async () => {
  const begin = deferred<undefined>();
  let rejectedBegin = true;
  const current = fixture({
    async begin(id) {
      if (rejectedBegin) {
        await begin.promise;
      }

      return { fresh: false, status: settled(id) };
    },
  });
  const dispatch = current.dispatch();
  const rejected = assert.rejects(dispatch, ProviderStoreError);
  await flush();
  const cancellation = current.provider.cancel(operationId, generation);
  current.clock.advance(20);
  begin.reject(new ProviderStoreError("not_started"));
  await rejected;
  assert.deepEqual(await cancellation, { accepted: true });
  assert.deepEqual(current.calls.cancel, [operationId]);
  rejectedBegin = false;
  const replay = await current.dispatch();
  assert.equal(replay.state === "settled" ? replay.outcome : null, "cancelled");
  assert.equal(current.calls.business, 0);
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("validation resuming at the original cancel deadline cannot publish a positive ACK", async () => {
  const commit = deferred<undefined>();
  const current = fixture({
    async finish(id) {
      await commit.promise;
      const result = settled(id);
      assert.equal(result.state, "settled");
      if (result.state !== "settled") {
        assert.fail("The controlled finish must provide a terminal receipt");
      }
      Object.defineProperty(result.receipt, "revision", {
        enumerable: true,
        get() {
          current.clock.value = 100;
          return 2;
        },
      });

      return result;
    },
  });
  const dispatch = current.dispatch();
  await flush();
  const cancellation = current.provider.cancel(operationId, generation);
  const rejected = assert.rejects(cancellation, /PROVIDER_CANCEL_DEADLINE/u);
  commit.resolve(undefined);
  await Promise.all([dispatch, rejected]);
  assert.deepEqual(current.calls.cancel, []);
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("uncertain original finish remains debt and a failed durable cancel cannot manufacture an ACK", async () => {
  const business = deferred<unknown>();
  const current = fixture({
    execute: async () => business.promise,
    async finish() {
      throw new ProviderStoreError("uncertain");
    },
    async cancel() {
      throw new ProviderStoreError("not_started");
    },
  });
  const dispatch = current.dispatch();
  await flush();
  const cancellation = current.provider.cancel(operationId, generation);
  const rejected = assert.rejects(cancellation, ProviderStoreError);
  business.resolve("late public");
  assert.equal((await dispatch).state, "unknown");
  await rejected;
  assert.equal(current.provider.snapshot().debt, 1);
  assert.equal(current.provider.ready, false);
  assert.deepEqual(current.calls.cancel, [operationId]);
  assert.equal(current.clock.activeTimers, 0);
  await assert.rejects(current.provider.drain(), /PROVIDER_DEBT_REMAINS_CHARGED/u);
});

for (const [name, makeStatus] of [
  [
    "foreign provider",
    () => ({
      state: "settled" as const,
      receipt: { providerId: foreignGeneration, operationId, revision: 1 },
      outcome: "cancelled" as const,
      value: null,
    }),
  ],
  ["foreign operation", () => settled(otherId)],
  [
    "unknown keys",
    () => Object.assign(settled(operationId), { privateContext: "must not publish" }),
  ],
  [
    "invalid revision",
    () => ({
      state: "settled" as const,
      receipt: { providerId, operationId, revision: 0 },
      outcome: "cancelled" as const,
      value: null,
    }),
  ],
] as const) {
  void test(`joined cancellation rejects ${name} instead of inferring positive settlement`, async () => {
    const commit = deferred<undefined>();
    const current = fixture({
      async finish() {
        await commit.promise;
        return makeStatus();
      },
    });
    const dispatch = current.dispatch();
    await flush();
    const cancellation = current.provider.cancel(operationId, generation);
    const rejected = assert.rejects(cancellation);
    commit.resolve(undefined);
    await Promise.all([dispatch, rejected]);
    assert.deepEqual(current.calls.cancel, []);
    assert.equal(current.clock.activeTimers, 0);
    await current.provider.drain();
  });
}

void test("observer expiry retains noncooperative original work and allows independent later settlement", async () => {
  const business = deferred<unknown>();
  const current = fixture({ execute: async () => business.promise });
  const dispatch = current.dispatch();
  await flush();
  const cancellation = current.provider.cancel(operationId, generation);
  const rejected = assert.rejects(cancellation, /PROVIDER_CANCEL_DEADLINE/u);
  current.clock.advance(100);
  await rejected;
  assert.equal(current.provider.snapshot().active, 1);
  assert.deepEqual(current.calls.cancel, []);
  assert.equal(current.provider.snapshot().contractViolations, 0);
  current.clock.advance(1);
  business.resolve("late public");
  assert.equal((await dispatch).state, "settled");
  assert.equal(current.provider.snapshot().active, 0);
  assert.equal(current.provider.snapshot().debt, 0);
  assert.equal(current.clock.activeTimers, 0);
  await current.provider.drain();
});

void test("invalid cancellation identifiers reject before local signalling or metadata I/O", async () => {
  const current = fixture();
  await assert.rejects(current.provider.cancel("invalid", generation));
  await assert.rejects(current.provider.cancel(operationId, "invalid"));
  assert.deepEqual(current.calls, { begin: [], finish: [], cancel: [], business: 0 });
  assert.equal(current.clock.activeTimers, 0);
});
