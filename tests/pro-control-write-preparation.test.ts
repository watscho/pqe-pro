import assert from "node:assert/strict";
import test from "node:test";
import {
  ControlWriteCoalescer,
  controlWriteDiagnosticsSchema,
} from "../src/execution/infrastructure/coordination/control-write-coalescer.ts";
import {
  ControlWritePreparationRecorder,
  controlWritePreparationSchema,
  controlWritePreparationSnapshotSchema,
} from "../src/execution/infrastructure/coordination/control-write-preparation.ts";
import { controlOperationV8Queries } from "../src/execution/infrastructure/coordination/operation-functions.ts";
import { deferred } from "./helpers.ts";

const commandId = "44444444-4444-4444-8444-444444444444";
const query = {
  ...controlOperationV8Queries.begin,
  values: [
    "11111111-1111-4111-8111-111111111111",
    "1",
    "22222222-2222-4222-8222-222222222222",
    commandId,
    "a".repeat(64),
    null,
    "private-operation",
    "data",
    "{}",
    null,
    6,
  ],
};

void test("preparation separates timer, executor and blocked checkout without releasing owned work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const entered = deferred<undefined>();
  const grant = deferred<undefined>();
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      entered.resolve(undefined);
      await grant.promise;

      for (const write of writes) {
        coalescer.observePreparation(write, true);
        write.prepare("confirmed")();
      }
    },
    () => now,
  );
  const result = coalescer.submit(commandId, query, (value) => value);
  now = 10;
  t.mock.timers.tick(1);
  now = 15;
  await entered.promise;

  assert.equal(coalescer.diagnostics().owned, 1);
  assert.equal(coalescer.diagnostics().preparation.observed, 0);
  now = 215;
  grant.resolve(undefined);
  assert.equal(await result, "confirmed");
  await coalescer.close();

  assert.equal(coalescer.diagnostics().owned, 0);
  assert.deepEqual(coalescer.diagnostics().preparation.maximum, {
    commandId,
    admission: "eligible",
    batchMs: 10,
    microtaskMs: 5,
    checkoutMs: 200,
    totalMs: 215,
  });
  controlWriteDiagnosticsSchema.parse(coalescer.diagnostics());
});

for (const unavailable of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
  void test(`unavailable diagnostic clock ${String(unavailable)} preserves command completion and ownership`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const coalescer = new ControlWriteCoalescer(
      async (writes) => {
        for (const write of writes) {
          coalescer.observePreparation(write, true);
          write.prepare("confirmed")();
        }
      },
      () => unavailable,
    );
    const result = coalescer.submit(commandId, query, (value) => value);
    t.mock.timers.tick(1);

    assert.equal(await result, "confirmed");
    await coalescer.close();
    assert.equal(coalescer.diagnostics().owned, 0);
    assert.deepEqual(coalescer.diagnostics().preparation, {
      observed: 0,
      unobserved: 1,
      firstSlow: null,
      maximum: null,
    });
  });
}

void test("a throwing diagnostic clock preserves executor rejection and close drains all owners", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const failure = new Error("ORIGINAL_EXECUTOR_FAILURE");
  const coalescer = new ControlWriteCoalescer(
    async () => {
      throw failure;
    },
    () => {
      throw new Error("PRIVATE_CLOCK_DETAIL");
    },
  );
  const result = coalescer.submit(commandId, query, (value) => value);
  const rejection = assert.rejects(result, (error: unknown) => error === failure);
  t.mock.timers.tick(1);
  await rejection;
  await coalescer.close();

  assert.equal(coalescer.diagnostics().owned, 0);
  assert.equal(coalescer.diagnostics().preparation.unobserved, 1);
  assert.equal(JSON.stringify(coalescer.diagnostics()).includes("PRIVATE"), false);
});

void test("preparation retains two immutable bounded records across many completed commands", () => {
  let now = 0;
  const recorder = new ControlWritePreparationRecorder(() => now);
  const observe = (index: number, elapsed: number) => {
    const owner = {};
    const id = `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`;
    recorder.queued(owner, id);
    recorder.flushed([owner]);
    recorder.executorStarted([owner]);
    now += elapsed;
    recorder.observe(owner, "eligible");
    recorder.discard([owner]);
  };
  observe(1, 60);
  const first = recorder.snapshot();
  observe(2, 120);

  for (let index = 3; index <= 256; index++) {
    observe(index, 1);
  }

  const last = recorder.snapshot();
  assert.equal(last.observed, 256);
  assert.equal(last.unobserved, 0);
  assert.equal(last.firstSlow, first.firstSlow);
  assert.equal(first.maximum?.totalMs, 60);
  assert.equal(last.maximum?.totalMs, 120);
  assert.equal(Object.isFrozen(last), true);
  assert.equal(Object.isFrozen(last.firstSlow), true);
  assert.equal(Object.isFrozen(last.maximum), true);
  assert.ok(Buffer.byteLength(JSON.stringify(last)) < 1024);
  controlWritePreparationSnapshotSchema.parse(last);
});

void test("clock reversal and missing checkout milestones remain explicitly unobserved", () => {
  let now = 10;
  const recorder = new ControlWritePreparationRecorder(() => now);
  const reversed = {};
  recorder.queued(reversed, commandId);
  recorder.flushed([reversed]);
  recorder.executorStarted([reversed]);
  now = 9;
  recorder.observe(reversed, "rejected");
  recorder.discard([reversed]);
  const missing = {};
  recorder.queued(missing, commandId);
  recorder.observe(missing, "eligible");
  recorder.discard([missing]);

  assert.deepEqual(recorder.snapshot(), {
    observed: 0,
    unobserved: 2,
    firstSlow: null,
    maximum: null,
  });
});

void test("queued close retains no stale preparation owner", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const coalescer = new ControlWriteCoalescer(
    async () => undefined,
    () => 0,
  );
  const result = coalescer.submit(commandId, query, (value) => value);
  const rejection = assert.rejects(result);
  await coalescer.close();
  await rejection;
  t.mock.timers.tick(1);

  assert.equal(coalescer.diagnostics().owned, 0);
  assert.equal(coalescer.diagnostics().preparation.unobserved, 1);
});

void test("preparation schemas reject raw SQL, foreign identifiers and invalid durations; legacy counters remain valid", () => {
  const record = {
    commandId,
    admission: "rejected",
    batchMs: 50,
    microtaskMs: 0,
    checkoutMs: 0,
    totalMs: 50,
  };
  controlWritePreparationSchema.parse(record);

  for (const invalid of [
    { ...record, query: "PRIVATE_SQL" },
    { ...record, commandId: "PRIVATE_OPERATION" },
    { ...record, batchMs: -1 },
    { ...record, checkoutMs: Number.POSITIVE_INFINITY },
    { ...record, admission: "committed" },
    { ...record, totalMs: 51 },
  ]) {
    assert.equal(controlWritePreparationSchema.safeParse(invalid).success, false);
  }

  controlWriteDiagnosticsSchema.parse({ queued: 0, active: 0, owned: 0, paired: 0, closed: false });
  assert.equal(
    controlWritePreparationSnapshotSchema.safeParse({
      observed: 0,
      unobserved: 0,
      firstSlow: record,
      maximum: record,
    }).success,
    false,
  );
  assert.equal(
    controlWriteDiagnosticsSchema.safeParse({
      queued: 1,
      active: 0,
      owned: 0,
      paired: 0,
      closed: false,
    }).success,
    false,
  );
});
