import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { AdmissionError, FairAdmission } from "../src/execution/application/admission.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceAdapter,
} from "../src/execution/application/generic-contracts.ts";
import { SourceFacades } from "../src/execution/application/source-facade.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import type { SourceOperationSettlement } from "../src/execution/application/source-operation-settlement.ts";
import { optionalSourcePolicy } from "../src/reference/application/optional-policy.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

void test("immediate admission refuses saturation and existing waiters without consuming queue ownership", async () => {
  const clock = new ManualClock();
  const admission = new FairAdmission(2, 8, 1, clock);
  const request = {
    tenant: "tenant-a",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
    waitForCapacity: false,
  };
  const first = await admission.acquire(request);
  const waiting = admission.acquire({ ...request, waitForCapacity: true });
  assert.equal(admission.active, 1);
  assert.equal(admission.queued, 1);
  await assert.rejects(admission.acquire(request), new AdmissionError("OVERLOADED"));
  await assert.rejects(
    admission.acquire({ ...request, root: true }),
    new AdmissionError("OVERLOADED"),
    "An immediate arrival cannot bypass an existing fair queue even when its reserved slot is free",
  );
  assert.equal(admission.active, 1);
  assert.equal(admission.queued, 1);

  first.release();
  const next = await waiting;
  assert.equal(admission.active, 1);
  assert.equal(admission.queued, 0);
  const root = await admission.acquire({ ...request, root: true });
  assert.equal(admission.active, 2);
  next.release();
  root.release();
  assert.equal(admission.active, 0);
  clock.advance(100);
  assert.equal(admission.queued, 0);
});

void test("immediate admission preserves cancellation, deadline, draining and runtime validation", async () => {
  const clock = new ManualClock();
  const admission = new FairAdmission(1, 8, 0, clock);
  const request = {
    tenant: "tenant-a",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
    waitForCapacity: false,
  };
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    admission.acquire({ ...request, signal: abort.signal }),
    new AdmissionError("CANCELLED"),
  );
  await assert.rejects(
    admission.acquire({ ...request, deadline: 0 }),
    new AdmissionError("DEADLINE_EXCEEDED"),
  );
  for (const value of [null, "false", 0, {}]) {
    const invalid = { ...request };
    Object.defineProperty(invalid, "waitForCapacity", { value });
    await assert.rejects(admission.acquire(invalid), /INVALID_ADMISSION_REQUEST/u);
  }
  admission.drain();
  await assert.rejects(admission.acquire(request), new AdmissionError("DRAINING"));
  assert.equal(admission.active, 0);
  assert.equal(admission.queued, 0);
});

function sourceFixture(optionalAdmission?: SourceAdapter["optionalAdmission"]) {
  const clock = new ManualClock();
  const settlements: Promise<unknown>[] = [];
  const running: ReturnType<typeof deferred<SourceOperationSettlement>>[] = [];
  let intents = 0;
  let starts = 0;
  let sequence = 0;
  const adapter: SourceAdapter = {
    id: "remote",
    kind: "http",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 32,
    maxBatchSize: 18,
    maxDurationMs: 1500,
    capacityScope: "local_io",
    start() {
      starts += 1;
      const settlement = deferred<SourceOperationSettlement>();
      running.push(settlement);
      return {
        result: Promise.resolve({ ok: true }),
        settled: settlement.promise,
        cancel() {
          // Cancellation cannot prove physical settlement of the held operation.
        },
      };
    },
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      intents += 1;
      return { generation: "component", sourceId, operationId: context.operationId };
    },
    async acquired() {
      // This pure adapter opens no socket or backend.
    },
    async settle() {
      // The original adapter settlement owns the only release path.
    },
  };
  const policy = optionalSourcePolicy(adapter, () => true, optionalAdmission);
  const sources = new SourceFacades([policy], clock, authority);

  function call(kind: CallContext["kind"]) {
    sequence += 1;
    const id = `admission-${sequence}`;
    const context = sources.context(
      callContext({
        requestId: id,
        operationId: id,
        tenantId: "tenant-a",
        kind,
        signal: new AbortController().signal,
        clock,
        deadlineAtMs: clock.now() + 900,
      }),
      { tenantId: "tenant-a", principalId: "actor", authScopeVersion: "v1", context: null },
      null,
      [adapter.id],
      1,
      (observation) => settlements.push(observation.settlement),
    );
    const result = context.call(adapter.id, {}, z.strictObject({ ok: z.literal(true) }));
    void result.then(
      () => sources.close(context),
      () => sources.close(context),
    );
    return result;
  }

  async function settle(index: number) {
    const operation = running[index];
    assert.ok(operation);
    operation.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
    await flush();
  }

  return {
    adapter,
    authority,
    policy,
    sources,
    clock,
    call,
    settle,
    counts: () => ({ intents, starts, observations: settlements.length }),
    async close() {
      sources.drain();
      for (const operation of running) {
        operation.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
      }
      await Promise.all(settlements);
    },
  };
}

void test("reference immediate optional policy refuses before intent or dispatch while physical ownership remains held", async () => {
  const run = sourceFixture("reject_if_busy");
  try {
    const first = run.call("group");
    await flush();
    await assert.rejects(run.call("group"), new AdmissionError("OVERLOADED"));
    assert.deepEqual(run.counts(), { intents: 1, starts: 1, observations: 1 });
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.queued, 0);
    assert.equal(run.policy.maxQueuedTasks, 32);
    assert.equal(run.policy.maxDurationMs, 1500);

    const required = run.call("root");
    await flush();
    assert.equal(run.sources.snapshot()[0]?.queued, 1);
    await assert.rejects(run.call("group"), new AdmissionError("OVERLOADED"));
    assert.deepEqual(run.counts(), { intents: 1, starts: 1, observations: 1 });
    await run.settle(0);
    assert.deepEqual(await first, { ok: true });
    assert.deepEqual(run.counts(), { intents: 2, starts: 2, observations: 2 });
    await run.settle(1);
    assert.deepEqual(await required, { ok: true });
    assert.equal(run.sources.snapshot()[0]?.active, 0);
    assert.equal(run.sources.snapshot()[0]?.queued, 0);
  } finally {
    await run.close();
  }
});

void test("default optional source policy retains the bounded queue and grants only after physical settlement", async () => {
  const run = sourceFixture();
  try {
    const first = run.call("group");
    await flush();
    const second = run.call("group");
    await flush();
    assert.equal(run.sources.snapshot()[0]?.queued, 1);
    assert.deepEqual(run.counts(), { intents: 1, starts: 1, observations: 1 });
    await run.settle(0);
    assert.deepEqual(await first, { ok: true });
    assert.deepEqual(run.counts(), { intents: 2, starts: 2, observations: 2 });
    await run.settle(1);
    assert.deepEqual(await second, { ok: true });
  } finally {
    await run.close();
  }
});

void test("source registration rejects invalid optional admission policies before any intent or dispatch", async () => {
  const run = sourceFixture();
  try {
    for (const optionalAdmission of [null, false, "immediate", {}, 1]) {
      assert.throws(
        () =>
          Reflect.construct(SourceFacades, [
            [{ ...run.adapter, optionalAdmission }],
            run.clock,
            run.authority,
          ]),
        /INVALID_SOURCE_REGISTRATION/u,
      );
    }
    assert.deepEqual(run.counts(), { intents: 0, starts: 0, observations: 0 });
  } finally {
    await run.close();
  }
});
