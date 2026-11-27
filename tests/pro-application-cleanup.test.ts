import assert from "node:assert/strict";
import test from "node:test";
import {
  ApplicationFixtureCleanupError,
  isExpectedUnidentifiedWorkerDebt,
  getApplicationCleanupReport,
  validateApplicationCleanupReport,
  validateTrustedWorkerFence,
  type ApplicationCleanupStage,
  type ApplicationCleanupCompletion,
  type ApplicationCleanupFailure,
} from "./pro/application-cleanup.ts";

const fixtureOwnerId = "00000000-0000-4000-8000-000000000001";
const workerGeneration = "00000000-0000-4000-8000-000000000002";
const providerGeneration = "00000000-0000-4000-8000-000000000003";
const foreignGeneration = "00000000-0000-4000-8000-000000000004";
const binding = {
  generation: workerGeneration,
  runtimeId: "owned-runtime",
  containerId: "a".repeat(64),
  artifactHash: "b".repeat(64),
};
const expectation = { fixtureOwnerId, workerGeneration };
function report() {
  const globalStages: readonly ApplicationCleanupStage[] = [
    "authority",
    "coordination_close",
    "source_probe_close",
    "postgres_probe_close",
    "agent_close",
    "admin_close",
    "provider_close",
  ];
  const workerStages: readonly ApplicationCleanupStage[] = [
    "worker_transition_draining",
    "worker_stop",
    "worker_fence",
    "worker_transition_orphan",
    "worker_fence_fallback",
  ];
  const completed: ApplicationCleanupCompletion[] = [{ stage: "authority", generation: null }];
  completed.push(...workerStages.map((stage) => ({ stage, generation: workerGeneration })));
  completed.push(
    ...globalStages
      .filter((stage) => stage !== "authority")
      .map((stage) => ({ stage, generation: null })),
  );
  const failures: ApplicationCleanupFailure[] = [
    {
      stage: "worker_retire",
      generation: workerGeneration,
      code: "UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED",
    },
  ];
  return {
    version: 1 as const,
    fixtureOwnerId,
    workers: [
      {
        binding: { ...binding },
        retired: false,
        trustedFence: {
          ...binding,
          action: "fenced" as const,
          proof: "trusted-port-returned-signed-receipt",
        },
      },
    ],
    provider: {
      providerId: "00000000-0000-4000-8000-000000000005",
      binding: { ...binding, generation: providerGeneration },
      fencingConfirmed: true,
    },
    completed,
    failures,
    unconfirmedCapacityReleased: false as const,
  };
}

void test("only the exact owned unknown-acquisition refusal with positive fencing and every close is accepted", () => {
  const error = new ApplicationFixtureCleanupError(report());
  assert.equal(error.message, "APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED");
  assert.equal(isExpectedUnidentifiedWorkerDebt(error, expectation), true);
  assert.equal(error.report.failures.length, 1);
  assert.equal(getApplicationCleanupReport(error), error.report);
  assert.equal(
    getApplicationCleanupReport(new Error("APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED")),
    null,
  );
  assert.equal(error.report.unconfirmedCapacityReleased, false);
});

void test("unknown debt plus any other cleanup failure is rejected even with a positive fence", () => {
  const stages: readonly ApplicationCleanupStage[] = [
    "authority",
    "worker_fence",
    "worker_fence_fallback",
    "worker_cleanup",
    "worker_stop",
    "worker_transition_draining",
    "worker_transition_orphan",
    "coordination_close",
    "source_probe_close",
    "postgres_probe_close",
    "agent_close",
    "admin_close",
    "provider_close",
    "evidence_write",
  ];
  for (const stage of stages) {
    const value = report();
    const generation = stage.startsWith("worker_") ? workerGeneration : null;
    value.completed = value.completed.filter((completion) => completion.stage !== stage);
    value.failures.push({
      stage,
      generation,
      code:
        stage === "provider_close"
          ? "PROVIDER_FIXTURE_FENCING_UNCONFIRMED"
          : "UNRELATED_CLEANUP_FAILED",
    });
    const error = new ApplicationFixtureCleanupError(value);
    assert.equal(isExpectedUnidentifiedWorkerDebt(error, expectation), false, stage);
    assert.equal(
      error.report.failures.length,
      2,
      "The additional failure must remain in the sole failure list",
    );
  }
});

void test("a refusal-looking message at the wrong stage or a different error code never qualifies", () => {
  for (const stage of [
    "authority",
    "provider_close",
    "worker_fence",
    "worker_transition_orphan",
  ] as const) {
    const value = report();
    value.failures = [
      {
        stage,
        generation: stage.startsWith("worker_") ? workerGeneration : null,
        code: "UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED",
      },
    ];
    value.completed = value.completed.filter((completion) => completion.stage !== stage);
    assert.equal(
      isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(value), expectation),
      false,
    );
  }
  const value = report();
  value.failures[0] = {
    stage: "worker_retire",
    generation: workerGeneration,
    code: "UNTRUSTED_RUNTIME_RECEIPT",
  };
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(value), expectation),
    false,
  );
});

void test("missing success evidence, unconfirmed provider fencing and unretired unrelated workers reject", () => {
  for (const stage of report().completed.map((completion) => completion.stage)) {
    const value = report();
    value.completed = value.completed.filter((completion) => completion.stage !== stage);
    assert.equal(
      isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(value), expectation),
      false,
      stage,
    );
  }
  const provider = report();
  provider.provider.fencingConfirmed = false;
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(provider), expectation),
    false,
  );
  const unconfirmed = report();
  const ownedWorker = unconfirmed.workers[0];
  assert.ok(ownedWorker);
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(
      new ApplicationFixtureCleanupError({
        ...unconfirmed,
        workers: [{ ...ownedWorker, trustedFence: null }],
      }),
      expectation,
    ),
    false,
  );
  const retired = report();
  const reordered = report();
  reordered.completed.reverse();
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(reordered), expectation),
    false,
  );
  const retiredWorker = retired.workers[0];
  assert.ok(retiredWorker);
  retiredWorker.retired = true;
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(retired), expectation),
    false,
  );
  const extra = report();
  extra.workers.push({
    ...extra.workers[0],
    binding: { ...binding, generation: foreignGeneration },
    retired: false,
    trustedFence: {
      ...binding,
      generation: foreignGeneration,
      action: "fenced",
      proof: "foreign-worker-receipt",
    },
  });
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(extra), expectation),
    false,
  );
});

void test("generic messages, plain objects, foreign owners and forged error instances cannot attest cleanup", () => {
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(
      new Error("APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED"),
      expectation,
    ),
    false,
  );
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(
      { message: "APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED", report: report() },
      expectation,
    ),
    false,
  );
  assert.equal(isExpectedUnidentifiedWorkerDebt(undefined, expectation), false);
  const error = new ApplicationFixtureCleanupError(report());
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(error, {
      fixtureOwnerId: foreignGeneration,
      workerGeneration,
    }),
    false,
  );
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(error, {
      fixtureOwnerId,
      workerGeneration: foreignGeneration,
    }),
    false,
  );
  const foreign = report();
  foreign.fixtureOwnerId = foreignGeneration;
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(new ApplicationFixtureCleanupError(foreign), expectation),
    false,
  );
  const forged: unknown = Object.create(ApplicationFixtureCleanupError.prototype);
  assert.equal(isExpectedUnidentifiedWorkerDebt(forged, expectation), false);
});

void test("duplicate, malformed, missing and foreign report evidence fails strict construction", () => {
  for (const mutate of [
    (value: ReturnType<typeof report>) => {
      const completion = value.completed[0];
      assert.ok(completion);
      value.completed.push({ ...completion });
    },
    (value: ReturnType<typeof report>) => {
      const failure = value.failures[0];
      assert.ok(failure);
      value.failures.push({ ...failure });
    },
    (value: ReturnType<typeof report>) => {
      const worker = value.workers[0];
      assert.ok(worker);
      value.workers.push({ ...worker });
    },
    (value: ReturnType<typeof report>) => {
      value.completed.push({ stage: "worker_retire", generation: workerGeneration });
    },
    (value: ReturnType<typeof report>) => {
      const worker = value.workers[0];
      assert.ok(worker);
      worker.trustedFence.generation = foreignGeneration;
    },
    (value: ReturnType<typeof report>) => {
      value.failures[0] = {
        stage: "worker_retire",
        generation: foreignGeneration,
        code: "UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED",
      };
    },
  ]) {
    const value = report();
    mutate(value);
    assert.throws(
      () => new ApplicationFixtureCleanupError(value),
      /APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED/u,
    );
  }
  for (const invalid of [
    {},
    null,
    { ...report(), failures: undefined },
    { ...report(), unexpected: true },
    { ...report(), completed: [{ stage: "arbitrary_stage", generation: null }] },
  ]) {
    assert.throws(
      () => new ApplicationFixtureCleanupError(invalid),
      /APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED/u,
    );
  }
});

void test("receipt validation binds every field and validated reports clone inputs without changing full-failure classification", () => {
  const receipt = { ...binding, action: "fenced", proof: "positive-trusted-port-receipt" };
  assert.equal(validateTrustedWorkerFence(binding, receipt).generation, workerGeneration);
  for (const changed of [
    { generation: foreignGeneration },
    { containerId: "c".repeat(64) },
    { artifactHash: "d".repeat(64) },
    { runtimeId: "foreign-runtime" },
    { action: "quiescent" },
    { proof: "" },
  ]) {
    assert.throws(() => validateTrustedWorkerFence(binding, { ...receipt, ...changed }));
  }
  const raw = report();
  const error = new ApplicationFixtureCleanupError(raw);
  raw.failures.push({
    stage: "provider_close",
    generation: null,
    code: "PROVIDER_FIXTURE_FENCING_UNCONFIRMED",
  });
  assert.equal(
    error.report.failures.length,
    1,
    "The immutable completed snapshot is isolated from later mutable input",
  );
  assert.equal(
    isExpectedUnidentifiedWorkerDebt(
      new ApplicationFixtureCleanupError({
        ...raw,
        completed: raw.completed.filter((completion) => completion.stage !== "provider_close"),
      }),
      expectation,
    ),
    false,
    "Classification of a report containing the real additional failure must reject",
  );
  assert.equal(Object.isFrozen(error.report.failures), true);
  assert.equal(Object.isFrozen(error.report.provider.binding), true);
  assert.equal(Object.isFrozen(error), true);
  assert.throws(() =>
    Object.defineProperty(error, "report", { value: validateApplicationCleanupReport(report()) }),
  );
});
