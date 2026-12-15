import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { ProviderMetadataAdmission } from "../src/provider/application/metadata-admission.ts";
import { CooperativeProvider, type ProviderOptions } from "../src/provider/application/provider.ts";
import type { ProviderStore } from "../src/provider/application/ports.ts";
import { ProviderStoreError } from "../src/provider/application/store-error.ts";
import type { ProviderStatus } from "../src/provider/domain/model.ts";
import { ManualClock, deferred, flush } from "./helpers.ts";

const notStarted = (error: unknown) =>
  error instanceof ProviderStoreError && error.disposition === "not_started";

void test("provider metadata serializes original mutations and prioritizes terminal settlement", async () => {
  const clock = new ManualClock();
  const gate = new ProviderMetadataAdmission(clock);
  const held = deferred<undefined>();
  const order: string[] = [];
  let active = 0;
  let peak = 0;
  const action = async (name: string, wait?: Promise<void>) => {
    active++;
    peak = Math.max(peak, active);
    order.push(name);

    try {
      await wait;
    } finally {
      active--;
    }
  };
  const first = gate.run(100, "dispatch", () => action("held", held.promise));
  await flush();

  const dispatch = gate.run(100, "dispatch", () => action("dispatch"));
  const settlement = gate.run(100, "settlement", () => action("settlement"));
  assert.deepEqual(gate.snapshot(), { active: 1, queued: 2 });

  held.resolve(undefined);
  await Promise.all([first, dispatch, settlement]);

  assert.deepEqual(order, ["held", "settlement", "dispatch"]);
  assert.equal(peak, 1);
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0 });
});

void test("expired queued metadata never dispatches and does not release the original store promise", async () => {
  const clock = new ManualClock();
  const gate = new ProviderMetadataAdmission(clock);
  const held = deferred<undefined>();
  let queuedCalls = 0;
  const original = gate.run(5, "dispatch", () => held.promise);
  await flush();

  const queued = gate.run(10, "settlement", async () => {
    queuedCalls++;
  });
  const rejected = assert.rejects(queued, notStarted);
  clock.advance(20);
  await rejected;

  assert.equal(queuedCalls, 0);
  assert.deepEqual(gate.snapshot(), { active: 1, queued: 0 });

  held.resolve(undefined);
  await original;
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0 });
});

void test("provider metadata bounds its queue and drain retains the active transaction", async () => {
  const clock = new ManualClock();
  const gate = new ProviderMetadataAdmission(clock);
  const held = deferred<undefined>();
  const original = gate.run(1000, "dispatch", () => held.promise);
  const queued = Array.from({ length: 64 }, () =>
    gate.run(1000, "dispatch", async () => undefined),
  );
  const outcomes = Promise.allSettled(queued);
  await assert.rejects(
    gate.run(1000, "settlement", async () => undefined),
    notStarted,
  );
  assert.deepEqual(gate.snapshot(), { active: 1, queued: 64 });

  gate.drain();
  assert.ok((await outcomes).every((outcome) => outcome.status === "rejected"));
  assert.deepEqual(gate.snapshot(), { active: 1, queued: 0 });
  await assert.rejects(
    gate.run(1000, "dispatch", async () => undefined),
    notStarted,
  );

  held.resolve(undefined);
  await original;
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0 });
});

void test("a metadata grant that resumes after its deadline performs no store call", async () => {
  const clock = new ManualClock();
  const gate = new ProviderMetadataAdmission(clock);
  let calls = 0;
  const result = gate.run(10, "dispatch", async () => {
    calls++;
  });

  clock.advance(10);
  await assert.rejects(result, notStarted);
  assert.equal(calls, 0);
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0 });
});

void test("store rejection remains original and releases metadata ownership only on settlement", async () => {
  const clock = new ManualClock();
  const gate = new ProviderMetadataAdmission(clock);
  const held = deferred<undefined>();
  const failure = new ProviderStoreError("uncertain");
  const result = gate.run(10, "settlement", () => held.promise);
  const rejected = assert.rejects(result, (error: unknown) => error === failure);
  await flush();

  clock.advance(20);
  assert.deepEqual(gate.snapshot(), { active: 1, queued: 0 });
  held.reject(failure);
  await rejected;
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0 });
});

const providerId = "11111111-1111-4111-8111-111111111111";
const generation = "22222222-2222-4222-8222-222222222222";
const firstId = "1".repeat(64);
const secondId = "2".repeat(64);

function controlledProvider(
  options: {
    readonly business?: Promise<unknown>;
    readonly finish?: Promise<void>;
    readonly observeOverrun?: (operationId: string) => void;
    readonly clock?: ManualClock;
    readonly profile?: Partial<
      Pick<ProviderOptions, "maxDurationMs" | "guardMs" | "conformanceDigest">
    >;
  } = {},
) {
  const clock = options.clock ?? new ManualClock();
  const firstBegin = deferred<undefined>();
  const statuses = new Map<string, ProviderStatus>();
  const beginnings: { operationId: string; expired: boolean }[] = [];
  const businessCalls: unknown[] = [];
  const signals: AbortSignal[] = [];
  const settled = (
    operationId: string,
    outcome: "ready" | "cancelled" | "rejected",
    value: unknown,
  ): ProviderStatus => ({
    state: "settled",
    receipt: { providerId, operationId, revision: 1 },
    outcome,
    value,
  });
  const store: ProviderStore = {
    ...(options.observeOverrun ? { observeSettlementOverrun: options.observeOverrun } : {}),
    ready: true,
    providerId,
    owner: {
      generation,
      runtimeId: "controlled",
      containerId: "a".repeat(64),
      artifactHash: "b".repeat(64),
    },
    async claim() {
      assert.fail("The controlled application does not claim an infrastructure owner");
    },
    async begin(operationId, requestGeneration, _hash, expired) {
      assert.equal(requestGeneration, generation);
      beginnings.push({ operationId, expired });

      if (operationId === firstId) {
        await firstBegin.promise;
      }

      const status: ProviderStatus = expired
        ? settled(operationId, "rejected", null)
        : { state: "running", operationId };
      statuses.set(operationId, status);

      return { fresh: !expired, status };
    },
    async status(operationId) {
      return statuses.get(operationId) ?? { state: "unknown", operationId };
    },
    async cancel() {
      assert.fail("Local drain cancels owned computation without replaying remote metadata");
    },
    async finish(operationId, outcome, value) {
      assert.equal(statuses.get(operationId)?.state, "running");
      await options.finish;
      const status = settled(operationId, outcome, value);
      statuses.set(operationId, status);

      return status;
    },
    async reconcile() {
      assert.fail("The controlled application never clears infrastructure debt");
    },
    async close() {
      // The controlled port owns no physical resources.
    },
  };
  const provider = new CooperativeProvider({
    store,
    clock,
    now: () => 1000000 + clock.now(),
    hash: (input) => createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    maxDurationMs: 1000,
    guardMs: 5,
    conformanceDigest: "c".repeat(64),
    ...options.profile,
    business: {
      scope: "runtime_owned",
      async execute(input, context) {
        businessCalls.push(input);
        signals.push(context.signal);

        if (options.business) {
          return await options.business;
        }

        return input;
      },
    },
  });
  const dispatch = (operationId: string, expiresAfter = 1000) =>
    provider.dispatch(
      { operationId, generation, input: operationId, expiresAt: 1000000 + expiresAfter },
      clock.now(),
    );

  return { clock, provider, firstBegin, beginnings, businessCalls, signals, dispatch };
}

void test("INVALID_PROVIDER_PROFILE rejects out-of-range durations, guards and malformed digests", () => {
  for (const profile of [
    { maxDurationMs: 0 },
    { maxDurationMs: 1501 },
    { maxDurationMs: 1.5 },
    { guardMs: 0 },
    { guardMs: 501 },
    { guardMs: 1.5 },
    { conformanceDigest: "x".repeat(64) },
    { conformanceDigest: "a".repeat(63) },
  ]) {
    assert.throws(() => controlledProvider({ profile }), { message: "INVALID_PROVIDER_PROFILE" });
  }
  const { provider } = controlledProvider({ profile: { maxDurationMs: 1500, guardMs: 500 } });
  assert.equal(provider.ready, true);
});

void test("PROVIDER_ADMISSION_CLOSED refuses new work after drain before ledger admission", async () => {
  const { provider, dispatch, beginnings, businessCalls } = controlledProvider();
  await provider.drain();
  await assert.rejects(dispatch(secondId), { message: "PROVIDER_ADMISSION_CLOSED" });
  assert.deepEqual(beginnings, []);
  assert.deepEqual(businessCalls, []);
  assert.equal(provider.snapshot().active, 0);
});

void test("PROVIDER_INPUT_LIMIT counts encoded UTF-8 bytes before admission", async () => {
  const { provider, beginnings, businessCalls } = controlledProvider();
  const dispatch = (input: string) =>
    provider.dispatch({ operationId: secondId, generation, expiresAt: 1001000, input }, 0);
  const atLimit = "é".repeat(7679);
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), 15360);
  await assert.rejects(dispatch(atLimit + "x"), { message: "PROVIDER_INPUT_LIMIT" });
  assert.deepEqual(beginnings, []);
  assert.deepEqual(businessCalls, []);
  assert.equal((await dispatch(atLimit)).state, "settled");
  assert.deepEqual(businessCalls, [atLimit]);
  await provider.drain();
});

void test("PROVIDER_VALUE_LIMIT settles oversized business output as rejected without publishing it", async () => {
  const atLimit = "é".repeat(32767);
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), 65536);
  for (const output of [atLimit, atLimit + "x"]) {
    const { provider, dispatch } = controlledProvider({ business: Promise.resolve(output) });
    const status = await dispatch(secondId);
    assert.equal(status.state, "settled");
    assert.equal(status.outcome, output === atLimit ? "ready" : "rejected");
    assert.equal(status.value, output === atLimit ? output : null);
    assert.equal(provider.snapshot().debt, 0);
    await provider.drain();
  }
});

void test("queued provider admission rechecks expiry and records rejection without late business work", async () => {
  const fixture = controlledProvider();
  const first = fixture.dispatch(firstId);
  await flush();
  const second = fixture.dispatch(secondId, 10);

  fixture.clock.advance(12);
  fixture.firstBegin.resolve(undefined);
  const results = await Promise.all([first, second]);

  assert.equal(results[0]?.state, "settled");
  assert.equal(results[1]?.state === "settled" ? results[1].outcome : null, "rejected");
  assert.deepEqual(fixture.beginnings, [
    { operationId: firstId, expired: false },
    { operationId: secondId, expired: true },
  ]);
  assert.equal(fixture.businessCalls.length, 1);
  assert.equal(fixture.provider.snapshot().debt, 0);
  assert.equal(fixture.provider.snapshot().contractViolations, 0);
  await fixture.provider.drain();
});

void test("provider queue expiry before store dispatch creates no business debt or contract overrun", async () => {
  const fixture = controlledProvider();
  const first = fixture.dispatch(firstId);
  await flush();
  const second = fixture.dispatch(secondId, 10);
  const rejected = assert.rejects(second, notStarted);

  fixture.clock.advance(15);
  await rejected;
  assert.equal(fixture.beginnings.length, 1);
  assert.equal(fixture.provider.snapshot().contractViolations, 0);
  assert.equal(fixture.provider.snapshot().debt, 0);

  fixture.firstBegin.resolve(undefined);
  await first;
  assert.equal(fixture.provider.ready, true);
  await fixture.provider.drain();
});

void test("provider drain observes all jobs when queued admission rejects before another store settles", async () => {
  const fixture = controlledProvider();
  const first = fixture.dispatch(firstId);
  await flush();
  const second = fixture.dispatch(secondId, 10);
  const rejected = assert.rejects(second, notStarted);
  let drained = false;
  const draining = fixture.provider.drain().then(() => {
    drained = true;
  });

  fixture.clock.advance(15);
  await rejected;
  await flush();
  assert.equal(drained, false);
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 1, queued: 0 });

  fixture.firstBegin.resolve(undefined);
  const result = await first;
  await draining;
  assert.equal(result.state === "settled" ? result.outcome : null, "cancelled");
  assert.equal(fixture.businessCalls.length, 0);
  assert.equal(fixture.provider.snapshot().debt, 0);
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 0, queued: 0 });
});

void test("an uncertain original store promise stays owned beyond the provider guard and remains debt", async () => {
  const fixture = controlledProvider();
  const result = fixture.dispatch(firstId);
  let completed = false;
  void result.then(
    () => {
      completed = true;
    },
    () => {
      completed = true;
    },
  );
  await flush();

  fixture.clock.advance(1005);
  await flush();
  assert.equal(completed, false);
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 1, queued: 0 });
  assert.equal(fixture.provider.ready, false);

  fixture.firstBegin.reject(new ProviderStoreError("uncertain"));
  assert.equal((await result).state, "unknown");
  assert.equal(fixture.provider.snapshot().debt, 1);
  assert.equal(fixture.provider.snapshot().contractViolations, 1);
  assert.deepEqual(fixture.provider.snapshot().firstContractViolation, {
    operationId: firstId,
    generation,
    phase: "begin",
    elapsedMs: 1005,
    phaseElapsedMs: 1005,
    logicalBudgetMs: 1000,
    guardMs: 5,
    overdueMs: 0,
    metadataActive: 1,
    metadataQueued: 0,
    timing: {
      version: 1,
      origin: "received_at",
      beginQueueEnteredMs: 0,
      beginDispatchedMs: 0,
      beginSettledMs: null,
      businessStartedMs: null,
      businessSettledMs: null,
      settlementQueuedMs: null,
      settlementDispatchedMs: null,
      logicalStopObservedMs: 1000,
      unavailable: false,
    },
  });
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 0, queued: 0 });
  await assert.rejects(fixture.provider.drain(), /PROVIDER_DEBT_REMAINS_CHARGED/u);
});

void test("a failing optional provider observer cannot suppress an overrun or release original metadata", async () => {
  const captures: string[] = [];
  const fixture = controlledProvider({
    observeOverrun(operationId) {
      captures.push(operationId);
      throw new Error("PRIVATE_OBSERVER_FAILURE");
    },
  });
  const result = fixture.dispatch(firstId);
  await flush();
  fixture.clock.advance(1005);
  await flush();
  assert.deepEqual(captures, [firstId]);
  assert.equal(fixture.provider.snapshot().contractViolations, 1);
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 1, queued: 0 });
  assert.equal(fixture.provider.ready, false);
  assert.doesNotMatch(JSON.stringify(fixture.provider.snapshot()), /PRIVATE/u);

  fixture.firstBegin.reject(new ProviderStoreError("uncertain"));
  assert.equal((await result).state, "unknown");
  assert.equal(fixture.provider.snapshot().debt, 1);
  assert.deepEqual(captures, [firstId]);
  await assert.rejects(fixture.provider.drain(), /PROVIDER_DEBT_REMAINS_CHARGED/u);
});

void test("the first business overrun record is immutable and survives later simultaneous violations", async () => {
  const business = deferred<unknown>();
  const captures: string[] = [];
  const fixture = controlledProvider({
    business: business.promise,
    observeOverrun(operationId) {
      captures.push(operationId);
    },
  });
  const first = fixture.dispatch(firstId);
  const second = fixture.dispatch(secondId);
  const done = Promise.all([first, second]);
  fixture.firstBegin.resolve(undefined);
  await flush();

  fixture.clock.advance(1005);
  await flush();
  const record = fixture.provider.snapshot().firstContractViolation;

  assert.ok(record);
  assert.equal(record.phase, "business");
  assert.equal(record.operationId, firstId);
  assert.equal(record.metadataActive, 0);
  assert.equal(fixture.provider.snapshot().contractViolations, 2);
  assert.deepEqual(captures, [firstId]);
  assert.equal(fixture.provider.snapshot().active, 2);
  assert.equal(fixture.provider.snapshot().debt, 0);
  assert.equal(fixture.provider.snapshot().overdue, 2);
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Object.isFrozen(record.timing), true);
  assert.throws(() => Object.assign(record, { phase: "PRIVATE" }), TypeError);

  business.resolve("late result");
  await done;
  assert.equal(fixture.provider.snapshot().firstContractViolation, record);
  assert.equal(record.timing?.businessSettledMs, null);
  assert.equal(fixture.provider.snapshot().debt, 2);
  assert.equal(fixture.provider.snapshot().overdue, 0);
  assert.equal(fixture.provider.ready, false);
  await assert.rejects(fixture.provider.drain(), /PROVIDER_DEBT_REMAINS_CHARGED/u);
});

void test("a settlement transaction overrun retains the original metadata lease and first phase", async () => {
  const finish = deferred<undefined>();
  const fixture = controlledProvider({ finish: finish.promise });
  const done = fixture.dispatch(firstId);
  fixture.firstBegin.resolve(undefined);
  await flush();

  fixture.clock.advance(1005);
  await flush();
  const record = fixture.provider.snapshot().firstContractViolation;

  assert.ok(record);
  assert.equal(record.phase, "settlement");
  assert.equal(record.metadataActive, 1);
  assert.equal(record.metadataQueued, 0);
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 1, queued: 0 });
  assert.equal(fixture.provider.snapshot().active, 1);
  assert.equal(fixture.provider.snapshot().overdue, 1);
  assert.equal(fixture.provider.snapshot().debt, 0);

  finish.resolve(undefined);
  await done;
  assert.equal(fixture.provider.snapshot().firstContractViolation, record);
  assert.equal(fixture.provider.snapshot().contractViolations, 1);
  assert.equal(fixture.provider.snapshot().overdue, 0);
  assert.equal(fixture.provider.snapshot().debt, 0);
  await fixture.provider.drain();
});

void test("a thrown business error settles as rejected and an aborted business call as cancelled", async () => {
  const failing = deferred<unknown>();
  const rejected = controlledProvider({ business: failing.promise });
  const first = rejected.dispatch(secondId);
  await flush();
  failing.reject(new Error("UNKNOWN_DESTINATION"));
  const failed = await first;
  assert.equal(failed.state === "settled" ? failed.outcome : failed.state, "rejected");

  const aborted = deferred<unknown>();
  const cancelled = controlledProvider({ business: aborted.promise });
  const second = cancelled.dispatch(secondId);
  await flush();
  const acknowledgement = cancelled.provider.cancel(secondId, generation);
  assert.equal(cancelled.signals[0]?.aborted, true);
  aborted.reject(new Error("PROVIDER_CANCELLED"));
  const stopped = await second;
  assert.equal(stopped.state === "settled" ? stopped.outcome : stopped.state, "cancelled");
  assert.deepEqual(await acknowledgement, { accepted: true });
  assert.equal(rejected.provider.snapshot().debt, 0);
  assert.equal(cancelled.provider.snapshot().debt, 0);
});

void test("settlement queue expiry records its own phase and retains unresolved physical debt", async () => {
  const business = deferred<unknown>();
  const finish = deferred<undefined>();
  const fixture = controlledProvider({ business: business.promise, finish: finish.promise });
  const first = fixture.dispatch(firstId);
  const second = fixture.dispatch(secondId, 10);
  const done = Promise.all([first, second]);
  fixture.firstBegin.resolve(undefined);
  await flush();
  business.resolve("ready before expiry");
  await flush();
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 1, queued: 1 });

  fixture.clock.advance(15);
  await flush();
  const record = fixture.provider.snapshot().firstContractViolation;

  assert.ok(record);
  assert.equal(record.operationId, secondId);
  assert.equal(record.phase, "settlement_queue");
  assert.equal(record.metadataActive, 1);
  assert.equal(record.metadataQueued, 1);
  assert.equal(record.timing?.logicalStopObservedMs, 10);
  assert.equal(record.timing?.businessSettledMs, 0);
  assert.equal(record.timing?.settlementQueuedMs, 0);
  assert.equal(record.timing?.settlementDispatchedMs, null);
  assert.equal(fixture.provider.snapshot().debt, 1);

  finish.resolve(undefined);
  const results = await done;
  assert.equal(results[1]?.state, "unknown");
  assert.equal(fixture.provider.snapshot().debt, 1);
  assert.equal(fixture.provider.snapshot().firstContractViolation, record);
  await assert.rejects(fixture.provider.drain(), /PROVIDER_DEBT_REMAINS_CHARGED/u);
});

void test("provider violation separates business completion after abort from metadata admission", async () => {
  const business = deferred<unknown>();
  const finish = deferred<undefined>();
  const fixture = controlledProvider({ business: business.promise, finish: finish.promise });
  const done = fixture.dispatch(firstId, 10);
  fixture.firstBegin.resolve(undefined);
  await flush();
  fixture.clock.advance(10);
  await flush();
  fixture.clock.advance(2);
  business.resolve("late business completion");
  await flush();
  fixture.clock.advance(3);
  const record = fixture.provider.snapshot().firstContractViolation;

  assert.ok(record?.timing);
  assert.equal(record.phase, "settlement");
  assert.equal(record.logicalBudgetMs, 10);
  assert.equal(record.guardMs, 5);
  assert.equal(record.timing.logicalStopObservedMs, 10);
  assert.equal(record.timing.businessSettledMs, 12);
  assert.equal(record.timing.settlementQueuedMs, 12);
  assert.equal(record.timing.settlementDispatchedMs, 12);
  assert.deepEqual(fixture.provider.snapshot().mutations, { active: 1, queued: 0 });

  finish.resolve(undefined);
  const status = await done;
  assert.ok(status.state === "settled");
  assert.equal(status.outcome, "cancelled");
  assert.equal(fixture.provider.snapshot().firstContractViolation, record);
  assert.equal(fixture.signals.length, 1);
  assert.ok(fixture.signals.every((signal) => getEventListeners(signal, "abort").length === 0));
  await fixture.provider.drain();
});

void test("provider violation records late logical timer delivery separately from business propagation", async () => {
  class LateTimerClock extends ManualClock {
    override schedule(callback: () => void, milliseconds: number): () => void {
      return super.schedule(callback, milliseconds === 10 ? 12 : milliseconds);
    }
  }
  const business = deferred<unknown>();
  const finish = deferred<undefined>();
  const fixture = controlledProvider({
    clock: new LateTimerClock(),
    business: business.promise,
    finish: finish.promise,
  });
  const done = fixture.dispatch(firstId, 10);
  fixture.firstBegin.resolve(undefined);
  await flush();
  fixture.clock.advance(12);
  business.resolve("completion after observed abort");
  await flush();
  fixture.clock.advance(3);
  const record = fixture.provider.snapshot().firstContractViolation;

  assert.ok(record?.timing);
  assert.equal(record.logicalBudgetMs, 10);
  assert.equal(record.timing.logicalStopObservedMs, 12);
  assert.equal(record.timing.businessSettledMs, 12);
  assert.equal(record.timing.settlementDispatchedMs, 12);
  assert.equal(record.elapsedMs, 15);
  assert.equal(record.guardMs, 5);
  finish.resolve(undefined);
  const status = await done;
  assert.ok(status.state === "settled");
  assert.equal(status.outcome, "cancelled");
  assert.equal(fixture.signals.length, 1);
  assert.ok(fixture.signals.every((signal) => getEventListeners(signal, "abort").length === 0));
  await fixture.provider.drain();
});
