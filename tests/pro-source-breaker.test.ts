import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import type {
  SourceAdapter,
  SourceOperation,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
const response = z.strictObject({ ok: z.literal(true) });

function cancelFixtureOperation(): void {
  // Controllable fixture gates own physical settlement; cancellation alone never resolves them.
}

function fixture(prepareIntent?: () => Promise<void>) {
  const clock = new ManualClock();
  const observations: SourceObservation[] = [];
  let starts = 0;
  let intents = 0;
  let settlements = 0;
  let feature = true;
  let next: () => SourceOperation = () => ({
    result: Promise.resolve({ ok: true }),
    settled: Promise.resolve(settled),
    cancel: cancelFixtureOperation,
  });
  const adapter: SourceAdapter = {
    id: "remote",
    kind: "http",
    capacityScope: "local_io",
    capacity: 2,
    rootReserve: 0,
    maxQueuedTasks: 8,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    breaker: { samples: 2, failureRatio: 0.5, cooldownMs: 100 },
    featureEnabled: () => feature,
    start() {
      starts++;
      return next();
    },
  };
  const sources = new SourceFacades([adapter], clock, {
    healthy: () => true,
    async begin(context, sourceId) {
      intents++;
      await prepareIntent?.();
      return { generation: "component", sourceId, operationId: context.operationId };
    },
    async acquired() {
      // The fixture dispatches no external resource acquisition.
    },
    async settle() {
      settlements++;
    },
  });
  function task(
    controller = new AbortController(),
    allowed: readonly string[] = ["remote"],
    maxCalls = 1,
  ) {
    return sources.context(
      callContext({
        clock,
        signal: controller.signal,
        tenantId: "tenant-a",
        kind: "group",
        requestId: `breaker-${intents}`,
        operationId: `breaker-${intents}`,
        deadlineAtMs: clock.now() + 1000,
      }),
      { tenantId: "tenant-a", principalId: "actor-a", authScopeVersion: "v1", context: null },
      null,
      allowed,
      maxCalls,
      (observation) => observations.push(observation),
    );
  }
  function call(controller = new AbortController()) {
    const context = task(controller);
    const result = context.call("remote", {}, response);
    void result.then(
      () => sources.close(context),
      () => sources.close(context),
    );
    return result;
  }
  return {
    sources,
    clock,
    call,
    task,
    counts: () => ({ starts, intents }),
    settlements: () => settlements,
    behavior(value: () => SourceOperation) {
      next = value;
    },
    enabled(value: boolean) {
      feature = value;
    },
    async physical() {
      await Promise.all(observations.map((observation) => observation.settlement));
    },
  };
}

void test("source allowlists and per-task call tokens reject before intent or adapter dispatch", async () => {
  const run = fixture();
  const forbidden = run.task(new AbortController(), []);
  await assert.rejects(forbidden.call("remote", {}, response), /BUSINESS_CALL_BUDGET/u);
  assert.deepEqual(run.counts(), { starts: 0, intents: 0 });
  const permitted = run.task();
  assert.deepEqual(await permitted.call("remote", {}, response), { ok: true });
  await assert.rejects(permitted.call("remote", {}, response), /BUSINESS_CALL_BUDGET/u);
  await run.physical();
  assert.deepEqual(run.counts(), { starts: 1, intents: 1 });
  run.sources.close(forbidden);
  run.sources.close(permitted);
});

void test("expired and closed source contexts receive no queue, intent or physical grant", async () => {
  const run = fixture();
  const expired = run.task();
  const closed = run.task();
  run.sources.close(closed);
  assert.throws(() => closed.call("remote", {}, response), /TASK_CLOSED/u);
  run.clock.advance(1000);
  assert.throws(() => expired.call("remote", {}, response), /DEADLINE_EXCEEDED/u);
  assert.deepEqual(run.counts(), { starts: 0, intents: 0 });
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.queued, 0);
  run.sources.close(expired);
});

void test("intent acknowledgement arriving on the deadline settles without a late source dispatch", async () => {
  const intent = deferred<undefined>();
  const run = fixture(() => intent.promise);
  const rejected = assert.rejects(run.call(), /DEADLINE_EXCEEDED/u);
  await flush();
  assert.deepEqual(run.counts(), { starts: 0, intents: 1 });
  run.clock.advance(1000);
  intent.resolve(undefined);
  await rejected;
  await run.physical();
  assert.deepEqual(run.counts(), { starts: 0, intents: 1 });
  assert.equal(run.settlements(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.debt, 0);
});

function failed(category: SourceFailure["category"]): SourceOperation {
  return {
    result: Promise.reject(new SourceFailure(category, "UPSTREAM_ERROR")),
    settled: Promise.resolve(settled),
    cancel: cancelFixtureOperation,
  };
}

void test("breaker admits one half-open physical probe and keeps it owned after local cancellation", async () => {
  const run = fixture();
  run.behavior(() => failed("transport"));
  for (let index = 0; index < 2; index++) {
    await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
    await run.physical();
  }
  await assert.rejects(run.call(), /CIRCUIT_OPEN/u);
  assert.deepEqual(run.counts(), { starts: 2, intents: 2 });
  run.clock.advance(100);
  const value = deferred<unknown>();
  const cleanup = deferred<SourceSettlement>();
  run.behavior(() => ({
    result: value.promise,
    settled: cleanup.promise,
    cancel: cancelFixtureOperation,
  }));
  const controller = new AbortController();
  const probe = run.call(controller);
  const rejected = assert.rejects(probe, /CANCELLED/u);
  await flush();
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "half_open");
  await assert.rejects(run.call(), /CIRCUIT_OPEN/u);
  controller.abort(new TaskFailure("CANCELLED"));
  await rejected;
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  await assert.rejects(run.call(), /CIRCUIT_OPEN/u);
  assert.deepEqual(run.counts(), { starts: 3, intents: 3 });
  value.resolve({ ok: true });
  cleanup.resolve(settled);
  await run.physical();
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  run.behavior(() => ({
    result: Promise.resolve({ ok: true }),
    settled: Promise.resolve(settled),
    cancel: cancelFixtureOperation,
  }));
  await run.call();
  await run.physical();
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "closed");
  assert.deepEqual(run.counts(), { starts: 4, intents: 4 });
});

void test("local cancellation and business rejection do not open the provider-health breaker", async () => {
  const run = fixture();
  for (let index = 0; index < 6; index++) {
    const value = deferred<unknown>();
    const cleanup = deferred<SourceSettlement>();
    run.behavior(() => ({
      result: value.promise,
      settled: cleanup.promise,
      cancel: cancelFixtureOperation,
    }));
    const controller = new AbortController();
    const pending = run.call(controller);
    const rejected = assert.rejects(pending, /CANCELLED/u);
    await flush();
    controller.abort(new TaskFailure("CANCELLED"));
    await rejected;
    value.reject(new SourceFailure("transport", "UPSTREAM_ERROR"));
    cleanup.resolve(settled);
    await run.physical();
    assert.equal(run.sources.snapshot()[0]?.breaker.state, "closed");
  }
  run.behavior(() => failed("rejected"));
  for (let index = 0; index < 6; index++) {
    await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
    await run.physical();
  }
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "closed");
  assert.deepEqual(run.counts(), { starts: 12, intents: 12 });
  run.enabled(false);
  await assert.rejects(run.call(), /FEATURE_DISABLED/u);
  assert.deepEqual(run.counts(), { starts: 12, intents: 12 });
});

for (const code of ["GROUP_TIMEOUT", "DEADLINE_EXCEEDED"] as const) {
  void test(`a service that lets the time of a call run out opens the breaker: ${code}`, async () => {
    const run = fixture();
    async function interrupted(answer?: SourceFailure | "ready") {
      const value = deferred<unknown>();
      const cleanup = deferred<SourceSettlement>();
      run.behavior(() => ({
        result: value.promise,
        settled: cleanup.promise,
        cancel: cancelFixtureOperation,
      }));
      const controller = new AbortController();
      const rejected = assert.rejects(run.call(controller), new RegExp(code, "u"));
      await flush();
      if (answer === "ready") {
        value.resolve({ ok: true });
        await flush();
      }
      controller.abort(new TaskFailure(code));
      await rejected;
      value.reject(answer instanceof SourceFailure ? answer : new TaskFailure("CANCELLED"));
      cleanup.resolve(settled);
      await run.physical();
      return run.sources.snapshot()[0]?.breaker.state;
    }
    // An answer that had arrived, or a refusal of the request, says that the service works.
    for (let index = 0; index < 3; index++) {
      assert.equal(await interrupted("ready"), "closed");
      assert.equal(await interrupted(new SourceFailure("rejected", "UPSTREAM_ERROR")), "closed");
    }
    assert.equal(await interrupted(), "open");
    await assert.rejects(run.call(), /CIRCUIT_OPEN/u);

    // A probe that runs out of time closes nothing: the pause starts again.
    run.clock.advance(100);
    assert.equal(await interrupted(), "open");
    await assert.rejects(run.call(), /CIRCUIT_OPEN/u);
    run.clock.advance(100);
    run.behavior(() => ({
      result: Promise.resolve({ ok: true }),
      settled: Promise.resolve(settled),
      cancel: cancelFixtureOperation,
    }));
    await run.call();
    await run.physical();
    assert.equal(run.sources.snapshot()[0]?.breaker.state, "closed");
  });
}

// The group and the source have the same deadline here, so either timer can run first.
void test("a timeout opens the breaker when the timer of the source runs before that of the group", async () => {
  const run = fixture();
  async function interrupted(after?: TaskFailure) {
    const value = deferred<unknown>();
    const cleanup = deferred<SourceSettlement>();
    const controller = new AbortController();
    run.behavior(() => ({
      result: value.promise,
      settled: cleanup.promise,
      cancel: () => value.reject(new TaskFailure("CANCELLED")),
    }));
    const rejected = assert.rejects(run.call(controller), /UPSTREAM_TIMEOUT/u);
    await flush();
    run.clock.advance(1000);
    await rejected;
    if (after) {
      controller.abort(after);
    }
    cleanup.resolve(settled);
    await run.physical();
    return run.sources.snapshot()[0]?.breaker.state;
  }
  assert.equal(await interrupted(), "closed");
  // A client that leaves after the deadline does not excuse the service.
  assert.equal(await interrupted(new TaskFailure("CANCELLED")), "open");
});

void test("an adapter that reports its own timeout counts as a failure of the service", async () => {
  const run = fixture();
  run.behavior(() => ({
    result: Promise.reject(new TaskFailure("UPSTREAM_TIMEOUT")),
    settled: Promise.resolve(settled),
    cancel: cancelFixtureOperation,
  }));
  for (let index = 0; index < 2; index++) {
    await assert.rejects(run.call(), /UPSTREAM_TIMEOUT/u);
    await run.physical();
  }
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "open");
});

void test("a failed half-open probe reopens the circuit without replaying the source operation", async () => {
  const run = fixture();
  run.behavior(() => failed("server"));
  for (let index = 0; index < 2; index++) {
    await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
    await run.physical();
  }
  run.clock.advance(100);
  await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
  await run.physical();
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "open");
  await assert.rejects(run.call(), /CIRCUIT_OPEN/u);
  assert.deepEqual(run.counts(), { starts: 3, intents: 3 });
});

void test("feature disable after persisted intent prevents dispatch and settles the known no-I/O intent", async () => {
  const intent = deferred<undefined>();
  const run = fixture(() => intent.promise);
  const pending = run.call();
  const rejected = assert.rejects(pending, /FEATURE_DISABLED/u);
  await flush();
  run.enabled(false);
  intent.resolve(undefined);
  await rejected;
  await run.physical();
  assert.deepEqual(run.counts(), { starts: 0, intents: 1 });
  assert.equal(run.settlements(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
});

void test("a late failure from the previous breaker epoch cannot poison the recovered window", async () => {
  const run = fixture();
  const original = deferred<unknown>();
  run.behavior(() => ({
    result: original.promise,
    settled: Promise.resolve(settled),
    cancel: cancelFixtureOperation,
  }));
  const pending = run.call();
  const rejected = assert.rejects(pending, /UPSTREAM_ERROR/u);
  await flush();
  run.behavior(() => failed("transport"));
  for (let index = 0; index < 2; index++) {
    await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
    await flush();
  }
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "open");
  run.clock.advance(100);
  run.behavior(() => ({
    result: Promise.resolve({ ok: true }),
    settled: Promise.resolve(settled),
    cancel: cancelFixtureOperation,
  }));
  await run.call();
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "closed");
  original.reject(new SourceFailure("server", "UPSTREAM_ERROR"));
  await rejected;
  await run.physical();
  run.behavior(() => failed("server"));
  await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
  await run.physical();
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "closed");
  await assert.rejects(run.call(), /UPSTREAM_ERROR/u);
  await run.physical();
  assert.equal(run.sources.snapshot()[0]?.breaker.state, "open");
  assert.deepEqual(run.counts(), { starts: 6, intents: 6 });
});

void test("a closed scope cannot use an already granted source lease", async () => {
  const run = fixture();
  const context = run.task();
  const rejected = assert.rejects(context.call("remote", {}, response), /CANCELLED/u);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  run.sources.close(context);
  await rejected;
  assert.deepEqual(run.counts(), { intents: 0, starts: 0 });
  assert.equal(run.sources.snapshot()[0]?.active, 0);
});

void test("closing during begin settles the acknowledged intent without starting the adapter", async () => {
  const intent = deferred<undefined>();
  const run = fixture(() => intent.promise);
  const context = run.task();
  const rejected = assert.rejects(context.call("remote", {}, response), /CANCELLED/u);
  await flush();
  run.sources.close(context);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  intent.resolve(undefined);
  await rejected;
  await run.physical();
  assert.deepEqual(run.counts(), { intents: 1, starts: 0 });
  assert.equal(run.settlements(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
});
