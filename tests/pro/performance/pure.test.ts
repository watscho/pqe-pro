import assert from "node:assert/strict";
import { captureControlActivity, controlActivitySchema } from "./controller-failure.ts";
import test from "node:test";
import {
  runPerformance,
  sampleBoundary,
  sanitizedFailure,
  originalAsyncFailure,
  failureText,
} from "./run.ts";
import { SourceFailure } from "../../../src/execution/application/source-failure.ts";
import { spawnSync } from "node:child_process";
import { retainedHeapProgram } from "./retained-heap.ts";
import { HttpsMilestones } from "../../../src/execution/infrastructure/http/https-milestones.ts";
import type { PostgresAcquisitionFailure } from "../../../src/execution/infrastructure/postgres/source.ts";
import {
  attemptAt,
  campaign,
  controlWitnessDurationSchema,
  parseControlWitnessDuration,
  compare,
  compareWindow,
  evidenceVersion,
  limits,
  attemptResultSchema,
  type WindowComparison,
  Quantiles,
  unexpected,
  transportCloseFailure,
  waitUntil,
  type Comparison,
} from "./model.ts";
import {
  componentCpu,
  componentMetrics,
  metrics,
  ObservationGateError,
  observationGateFactsSchema,
  sanitizedObservationGateFailure,
  sanitizedProviderSettlementFailure,
  validateSourceActivity,
  type Metrics,
} from "./observer.ts";

const activityGenerations = [1, 2, 3].map((value) => `00000000-0000-4000-8000-00000000000${value}`);

function activityRow() {
  return {
    application_name: `pqe.pro.${activityGenerations[0]}`,
    pid: 123,
    backend_start: "2026-10-27 07:00:00.123456+00",
    state: "idle in transaction",
    in_transaction: true,
    transaction_age_ms: 20,
    state_age_ms: 10,
  };
}

await test("an ordinary inter-statement idle snapshot is bounded active evidence rather than cleanup proof", () => {
  const row = activityRow();
  assert.deepEqual(validateSourceActivity([row], activityGenerations, "active"), [row]);
  assert.throws(
    () => validateSourceActivity([row], activityGenerations, "quiescent"),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
  assert.throws(
    () => validateSourceActivity([row], activityGenerations, "absent"),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
  const belowLimits = { ...row, transaction_age_ms: 2499.999, state_age_ms: 1499.999 };
  assert.deepEqual(validateSourceActivity([belowLimits], activityGenerations), [belowLimits]);
});

await test("active transaction observation rejects exact existing idle and total boundaries including aborted cleanup", () => {
  const row = activityRow();
  for (const changed of [
    { ...row, transaction_age_ms: 2000, state_age_ms: 1500 },
    { ...row, transaction_age_ms: 2500, state_age_ms: 10 },
    { ...row, state: "active", transaction_age_ms: 2500 },
    { ...row, transaction_age_ms: 2501 },
    {
      ...row,
      state: "idle in transaction (aborted)",
      transaction_age_ms: 2000,
      state_age_ms: 1500,
    },
    { ...row, state: "idle in transaction (aborted)", transaction_age_ms: 2500, state_age_ms: 1 },
  ]) {
    assert.throws(
      () => validateSourceActivity([changed], activityGenerations),
      /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
    );
  }
  const active = { ...row, state: "active", transaction_age_ms: 2499.999, state_age_ms: 2000 };
  assert.deepEqual(validateSourceActivity([active], activityGenerations), [active]);
  const abortedCleanup = {
    ...row,
    state: "idle in transaction (aborted)",
    transaction_age_ms: 2,
    state_age_ms: 1,
  };
  assert.deepEqual(validateSourceActivity([abortedCleanup], activityGenerations), [abortedCleanup]);
  assert.throws(
    () => validateSourceActivity([abortedCleanup], activityGenerations, "quiescent"),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
});

await test("quiescence requires idle backends without transactions and teardown still requires exact absence", () => {
  const idle = {
    ...activityRow(),
    state: "idle",
    in_transaction: false,
    transaction_age_ms: null,
    state_age_ms: 900000,
  };
  assert.deepEqual(validateSourceActivity([idle], activityGenerations, "quiescent"), [idle]);
  assert.deepEqual(validateSourceActivity([], activityGenerations, "quiescent"), []);
  assert.deepEqual(validateSourceActivity([], activityGenerations, "absent"), []);
  assert.throws(
    () => validateSourceActivity([idle], activityGenerations, "absent"),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
  assert.throws(
    () =>
      validateSourceActivity(
        [{ ...activityRow(), state: "active" }],
        activityGenerations,
        "quiescent",
      ),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
});

await test("an aborted transaction block may have no live transaction timestamp while still requiring bounded cleanup", () => {
  const row = {
    ...activityRow(),
    state: "idle in transaction (aborted)",
    in_transaction: false,
    transaction_age_ms: null,
    state_age_ms: 1499.999,
  };
  assert.deepEqual(validateSourceActivity([row], activityGenerations), [row]);
  assert.throws(
    () => validateSourceActivity([row], activityGenerations, "quiescent"),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
  for (const patch of [
    { state_age_ms: 1500 },
    { state_age_ms: 1501 },
    { state_age_ms: undefined },
    { transaction_age_ms: undefined },
    { in_transaction: true },
  ]) {
    assert.throws(() => validateSourceActivity([{ ...row, ...patch }], activityGenerations));
  }
});

await test("source observation rejects unowned duplicate or missing backend identities", () => {
  const row = activityRow();
  const generation = activityGenerations[0];
  assert.ok(generation);
  for (const rows of [
    [{ ...row, application_name: "pqe.pro.00000000-0000-4000-8000-000000000004" }],
    [row, { ...row, application_name: `pqe.probe.${activityGenerations[0]}` }],
  ]) {
    assert.throws(
      () => validateSourceActivity(rows, activityGenerations),
      /INDEPENDENT_POSTGRES_IDENTITY_GATE/u,
    );
  }
  for (const patch of [
    { pid: 0 },
    { pid: 2147483648 },
    { pid: undefined },
    { backend_start: "" },
    { backend_start: "not-a-backend-time" },
    { backend_start: undefined },
    { application_name: undefined },
    { state: "disabled" },
  ]) {
    assert.throws(() => validateSourceActivity([{ ...row, ...patch }], activityGenerations));
  }
  assert.throws(
    () => validateSourceActivity([row], [generation, generation]),
    /INDEPENDENT_POSTGRES_IDENTITY_GATE/u,
  );
});

await test("positive ages and transaction-state consistency are required before active acceptance", () => {
  const row = activityRow();
  for (const patch of [
    { state_age_ms: -1 },
    { state_age_ms: Number.POSITIVE_INFINITY },
    { state_age_ms: undefined },
    { transaction_age_ms: -1 },
    { transaction_age_ms: undefined },
    { transaction_age_ms: "20" },
    { transaction_age_ms: null },
    { in_transaction: false },
    { state: "idle" },
    { state_age_ms: 21 },
  ]) {
    assert.throws(() => validateSourceActivity([{ ...row, ...patch }], activityGenerations));
  }
  const idle = { ...row, state: "idle", in_transaction: false, transaction_age_ms: null };
  assert.deepEqual(validateSourceActivity([idle], activityGenerations), [idle]);
  const transition = { ...idle, state: "active", state_age_ms: 0.023 };
  assert.deepEqual(validateSourceActivity([transition], activityGenerations), [transition]);
  assert.throws(
    () => validateSourceActivity([{ ...transition, state_age_ms: 1500 }], activityGenerations),
    /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
  );
});

await test("source observation preserves six business and one probe connection per generation within a bounded record", () => {
  const rows = activityGenerations.flatMap((generation, worker) =>
    Array.from({ length: 7 }, (_, index) => ({
      ...activityRow(),
      application_name: index === 6 ? `pqe.probe.${generation}` : `pqe.pro.${generation}`,
      pid: 1000 + worker * 7 + index,
      state: "idle",
      in_transaction: false,
      transaction_age_ms: null,
    })),
  );
  assert.equal(validateSourceActivity(rows, activityGenerations, "quiescent").length, 21);
  assert.ok(Buffer.byteLength(JSON.stringify({ activity: rows }) + "\n") < 65536);
  for (const name of [`pqe.pro.${activityGenerations[0]}`, `pqe.probe.${activityGenerations[0]}`]) {
    assert.throws(
      () =>
        validateSourceActivity(
          [...rows, { ...rows[0], application_name: name, pid: 9999 }],
          activityGenerations,
        ),
      /INDEPENDENT_POSTGRES_CONNECTION_CAP_GATE/u,
    );
  }
  assert.throws(() =>
    validateSourceActivity(
      Array.from({ length: 29 }, (_, index) => ({ ...activityRow(), pid: index + 1 })),
      activityGenerations,
    ),
  );
});

void test("an early timer wake cannot shorten the frozen active interval", async () => {
  let now = 0;
  const waits: number[] = [];
  await waitUntil(
    12000,
    () => now,
    async (delayMs) => {
      waits.push(delayMs);
      now += waits.length === 1 ? 11999.5 : delayMs;
    },
  );
  assert.deepEqual(waits, [12000, 1]);
  assert.equal(now, 12000.5);
  assert.ok(now >= 12000, "The recorded interval crosses the unchanged acceptance boundary");
});

void test("an already reached monotonic boundary creates no additional timer", async () => {
  await waitUntil(
    12000,
    () => 12000,
    () => {
      throw new Error("REACHED_BOUNDARY_MUST_NOT_SCHEDULE");
    },
  );
});

function observationFixture(): Metrics {
  return {
    process: {
      memory: { rss: limits.rssBytes, heapUsed: limits.heapBytes },
      cpu: { user: 0, system: 0 },
      eventLoopP99Ms: null,
    },
    telemetry: { counters: {}, rejectedTelemetry: 0, recentPhases: [], recentTerminals: [] },
    resources: {
      owned: 1,
      preparations: 0,
      executions: 1,
      memoryBytes: 128,
      quarantine: 0,
      physical: { active: 13, debt: 0 },
      sources: [{ active: 1, queued: 0, debt: 0 }],
      postgres: {
        active: 6,
        cancelActive: 6,
        debt: 0,
        businessByKind: {},
        controlStatements: 0,
        pool: { total: 6, idle: 0, queued: 0 },
        probe: { total: 1, idle: 0, queued: 0 },
      },
      delivery: {
        active: 6,
        businessRequests: 0,
        debt: 0,
        verified: true,
        capacityScope: "local_and_remote",
      },
    },
  };
}

function observationFailure(value: unknown, workerIndex?: number): ObservationGateError {
  try {
    metrics(value, workerIndex);
  } catch (error) {
    assert.ok(error instanceof ObservationGateError);
    return error;
  }
  assert.fail("Expected the unchanged observation gate to reject the sample");
}

await test("sampler ownership failure retains the first exact pre-dispatch debt without changing gates", () => {
  const value = observationFixture();
  value.resources.sources[0] = { active: 1, queued: 0, debt: 1 };
  value.telemetry.firstPreDispatchDebt = {
    requestId: "query-1",
    operationId: "query-1:authorization:1",
    sourceId: "data",
    kind: "authorization",
    branch: "begin_unconfirmed",
    receiptKnown: false,
    authority: {
      disposition: "uncertain",
      code: "CONTROL_UNAVAILABLE",
      diagnostic: {
        rpcOutcome: "server",
        rpcElapsedMs: 80,
        lookupOutcome: "missing",
        lookupElapsedMs: 10,
      },
    },
  };
  const failure = sanitizedObservationGateFailure(observationFailure(value, 1));

  assert.ok(failure);
  assert.equal(failure.code, "MEMORY_OR_SOURCE_OWNERSHIP_GATE");
  assert.equal(failure.observation.violations.sourceDebt, true);
  assert.deepEqual(failure.observation.firstPreDispatchDebt, value.telemetry.firstPreDispatchDebt);
  assert.throws(() =>
    metrics({
      ...value,
      telemetry: {
        ...value.telemetry,
        firstPreDispatchDebt: { ...value.telemetry.firstPreDispatchDebt, credential: "SECRET" },
      },
    }),
  );
});

await test("sampler failure keeps bounded original source ownership traces after the phase ring advances", () => {
  const value = observationFixture();
  value.resources.sources[0] = { active: 1, queued: 0, debt: 1 };
  value.telemetry.recentSourceSpans = [
    {
      requestId: "query-1",
      operationId: "query-1:authorization:1",
      sourceId: "data",
      kind: "authorization",
      phase: "physical",
      outcome: "debt",
      elapsedMs: 750,
    },
  ];
  const failure = sanitizedObservationGateFailure(observationFailure(value, 2));
  assert.ok(failure);
  assert.deepEqual(failure.observation.recentSourceSpans, value.telemetry.recentSourceSpans);
  assert.equal(failure.observation.violations.sourceDebt, true);

  const trace = value.telemetry.recentSourceSpans[0];
  assert.ok(trace);
  assert.throws(() =>
    metrics({
      ...value,
      telemetry: { ...value.telemetry, recentSourceSpans: [{ ...trace, credential: "SECRET" }] },
    }),
  );
  assert.throws(() =>
    metrics({
      ...value,
      telemetry: { ...value.telemetry, recentSourceSpans: Array.from({ length: 33 }, () => trace) },
    }),
  );
});

await test("observation diagnostics identify every unchanged memory and ownership gate at its exact boundary", () => {
  type Reason = keyof NonNullable<
    ReturnType<typeof sanitizedObservationGateFailure>
  >["observation"]["violations"];
  const cases: readonly [Reason, (value: Metrics) => void][] = [
    [
      "rss",
      (value) => {
        value.process.memory.rss++;
      },
    ],
    [
      "heap",
      (value) => {
        value.process.memory.heapUsed++;
      },
    ],
    [
      "quarantine",
      (value) => {
        value.resources.quarantine = 1;
      },
    ],
    [
      "physicalDebt",
      (value) => {
        value.resources.physical.debt = 1;
      },
    ],
    [
      "postgresDebt",
      (value) => {
        value.resources.postgres.debt = 1;
      },
    ],
    [
      "deliveryDebt",
      (value) => {
        value.resources.delivery.debt = 1;
      },
    ],
    [
      "sourceDebt",
      (value) => {
        value.resources.sources = [{ active: 0, queued: 0, debt: 1 }];
      },
    ],
    [
      "postgresActive",
      (value) => {
        value.resources.postgres.active++;
      },
    ],
    [
      "cancelActive",
      (value) => {
        value.resources.postgres.cancelActive++;
      },
    ],
    [
      "poolTotal",
      (value) => {
        value.resources.postgres.pool.total++;
      },
    ],
    [
      "probeTotal",
      (value) => {
        value.resources.postgres.probe.total++;
      },
    ],
    [
      "deliveryActive",
      (value) => {
        value.resources.delivery.active++;
      },
    ],
    [
      "physicalActive",
      (value) => {
        value.resources.physical.active++;
      },
    ],
    [
      "deliveryUnverified",
      (value) => {
        value.resources.delivery.verified = false;
      },
    ],
  ];
  assert.deepEqual(metrics(observationFixture(), 0), observationFixture());
  for (const [reason, mutate] of cases) {
    const value = observationFixture();
    mutate(value);
    const error = observationFailure(value, 2);
    assert.equal(error.message, "MEMORY_OR_SOURCE_OWNERSHIP_GATE");
    const failure = sanitizedObservationGateFailure(error);
    assert.ok(failure);
    assert.equal(failure.code, "MEMORY_OR_SOURCE_OWNERSHIP_GATE");
    assert.equal(failure.observation.workerIndex, 2);
    assert.deepEqual(
      Object.entries(failure.observation.violations)
        .filter(([, violated]) => violated)
        .map(([key]) => key),
      [reason],
    );
    assert.deepEqual(failure.observation.memory, value.process.memory);
    assert.equal(failure.observation.resources.postgres.active, value.resources.postgres.active);
  }
});

await test("observation failure serialization excludes arbitrary labels, secret fields and error getters", () => {
  const value = observationFixture();
  value.resources.physical.debt = 1;
  value.telemetry.counters.SECRET_COUNTER = 1;
  value.resources.postgres.businessByKind.SECRET_SQL = 1;
  Object.assign(value, { secret: "SECRET_ROOT" });
  Object.assign(value.resources.delivery, { credential: "SECRET_CREDENTIAL" });
  const error = observationFailure(value);
  let getterReads = 0;
  for (const key of ["observation", "facts", "body", "message"]) {
    Object.defineProperty(error, key, {
      enumerable: true,
      get() {
        getterReads++;
        throw new Error("SECRET_GETTER");
      },
    });
  }
  const failure = sanitizedObservationGateFailure(error);
  assert.ok(failure);
  assert.equal("workerIndex" in failure.observation, false);
  assert.doesNotMatch(JSON.stringify({ type: "sampler_failure", ...failure }), /SECRET/u);
  assert.equal(getterReads, 0);
  failure.observation.resources.physical.debt = 999;
  assert.equal(sanitizedObservationGateFailure(error)?.observation.resources.physical.debt, 1);
  assert.equal(sanitizedObservationGateFailure(new Error("MEMORY_OR_SOURCE_OWNERSHIP_GATE")), null);
  assert.equal(
    sanitizedObservationGateFailure(Object.create(ObservationGateError.prototype)),
    null,
  );
});

await test("a fatal observation retains bounded phase timings and ACK reasons from its existing response", () => {
  const value = observationFixture();
  value.resources.sources[0] = { active: 1, queued: 0, debt: 1 };
  const phase = {
    phase: "source_settle_ack",
    kind: "authorization",
    outcome: "failed",
    reason: "control_unavailable",
    elapsedMs: 499.5,
    amount: 0,
  };
  value.telemetry.recentPhases = [
    { ...phase, reason: "SECRET_REASON" },
    Object.assign({ ...phase }, { requestId: "SECRET_REQUEST", credential: "SECRET_CREDENTIAL" }),
  ];
  const error = observationFailure(value, 2);
  const failure = sanitizedObservationGateFailure(error);
  assert.ok(failure);
  assert.deepEqual(failure.observation.recentPhases, [phase]);
  assert.doesNotMatch(JSON.stringify(failure), /SECRET/u);
  assert.equal(failure.observation.violations.sourceDebt, true);
  assert.equal(failure.observation.resources.sources[0]?.debt, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(failure)) < 65536);
  assert.throws(() =>
    observationGateFactsSchema.parse({
      ...failure.observation,
      recentPhases: Array.from({ length: 33 }, () => phase),
    }),
  );
  assert.throws(() =>
    observationGateFactsSchema.parse({
      ...failure.observation,
      recentPhases: [{ ...phase, reason: "SECRET_REASON" }],
    }),
  );
  const first = failure.observation.recentPhases?.[0];
  assert.ok(first);
  first.elapsedMs = 1;
  const unchanged = sanitizedObservationGateFailure(error);
  assert.equal(unchanged?.observation.recentPhases?.[0]?.elapsedMs, 499.5);
});

function acquisitionWitness(): PostgresAcquisitionFailure {
  return {
    version: 1,
    requestId: "request-with-unidentified-acquisition",
    operationId: "request-with-unidentified-acquisition:labels:2792",
    stage: "metadata",
    category: "transport",
    sqlState: null,
    elapsedMs: 251.5,
    remainingMs: -1.5,
    clientKnown: true,
    identityKnown: false,
    cancelled: true,
    cleanupForced: true,
  };
}

await test("fatal PostgreSQL debt preserves its correlated bounded acquisition witness without new observation I/O", () => {
  const value = observationFixture();
  const witness = acquisitionWitness();
  value.resources.postgres.debt = 1;
  value.resources.postgres.firstAcquisitionFailure = witness;
  const error = observationFailure(value, 1);
  const failure = sanitizedObservationGateFailure(error);
  assert.ok(failure);
  const retained = failure.observation.resources.postgres.firstAcquisitionFailure;
  assert.deepEqual(retained, witness);
  assert.equal(failure.observation.violations.postgresDebt, true);
  assert.equal(failure.observation.violations.rss, false);
  assert.ok(retained);
  retained.operationId = "mutated-observer-copy";
  assert.equal(
    sanitizedObservationGateFailure(error)?.observation.resources.postgres.firstAcquisitionFailure
      ?.operationId,
    witness.operationId,
  );
  Object.assign(witness, { requestId: "mutated-input-copy" });
  assert.equal(
    sanitizedObservationGateFailure(error)?.observation.resources.postgres.firstAcquisitionFailure
      ?.requestId,
    "request-with-unidentified-acquisition",
  );
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "sampler_failure", ...failure })) <= 65536);
});

await test("acquisition witness validation rejects secrets unknown categories and unbounded facts before retention", () => {
  const value = observationFixture();
  const witness = acquisitionWitness();
  value.resources.postgres.debt = 1;
  value.resources.postgres.firstAcquisitionFailure = witness;
  for (const changed of [
    { ...witness, password: "SECRET" },
    { ...witness, category: "SECRET_ERROR" },
    { ...witness, sqlState: "SECRET" },
    { ...witness, requestId: "x".repeat(65) },
    { ...witness, operationId: "x".repeat(257) },
    { ...witness, elapsedMs: Number.POSITIVE_INFINITY },
    { ...witness, remainingMs: Number.NaN },
  ]) {
    assert.throws(
      () =>
        metrics({
          ...value,
          resources: {
            ...value.resources,
            postgres: { ...value.resources.postgres, firstAcquisitionFailure: changed },
          },
        }),
      (error: unknown) => !(error instanceof ObservationGateError),
    );
  }
  const nullWitness = observationFixture();
  nullWitness.resources.postgres.firstAcquisitionFailure = null;
  assert.equal(metrics(nullWitness).resources.postgres.firstAcquisitionFailure, null);
});

await test("observation facts enforce numeric boolean and source-array bounds within the unchanged journal cap", () => {
  const value = observationFixture();
  value.resources.sources = Array.from({ length: 16 }, () => ({
    active: Number.MAX_SAFE_INTEGER,
    queued: Number.MAX_SAFE_INTEGER,
    debt: Number.MAX_SAFE_INTEGER,
  }));
  const failure = sanitizedObservationGateFailure(observationFailure(value, 0));
  assert.ok(failure);
  assert.equal(failure.observation.resources.sources.length, 16);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ type: "sampler_failure", ...failure }) + "\n") <= 65536,
  );
  const facts = failure.observation;
  for (const invalid of [
    { ...facts, workerIndex: -1 },
    { ...facts, workerIndex: 3 },
    { ...facts, workerIndex: 0.5 },
    { ...facts, secret: "SECRET" },
    { ...facts, memory: { ...facts.memory, sql: "SECRET" } },
    { ...facts, memory: { ...facts.memory, rss: "SECRET" } },
    { ...facts, memory: { ...facts.memory, rss: Number.POSITIVE_INFINITY } },
    { ...facts, memory: { ...facts.memory, rss: -1 } },
    { ...facts, memory: { ...facts.memory, rss: Number.MAX_SAFE_INTEGER + 1 } },
    { ...facts, violations: { ...facts.violations, sourceDebt: "SECRET" } },
    {
      ...facts,
      resources: {
        ...facts.resources,
        sources: [...facts.resources.sources, { active: 0, queued: 0, debt: 0 }],
      },
    },
  ]) {
    assert.throws(() => observationGateFactsSchema.parse(invalid));
  }
  assert.throws(
    () =>
      metrics({
        ...value,
        resources: { ...value.resources, physical: { active: "SECRET", debt: 0 } },
      }),
    (error: unknown) =>
      !(error instanceof ObservationGateError) && sanitizedObservationGateFailure(error) === null,
  );
});

await test("component CPU samples require the exact role and available unfenced physical pool", () => {
  const valid = {
    role: "control",
    process: { memory: { rss: 64000000, heapUsed: 32000000 }, cpu: { user: 100, system: 20 } },
    store: {
      pool: {
        total: 2,
        idle: 1,
        queued: 0,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
      },
      currentAuthority: true,
      operations: { debt: 0 },
    },
  };
  assert.equal(componentCpu(componentMetrics(valid, "control")), 120);
  const eventLoop = { idle: 600, active: 400, utilization: 0.4 };
  assert.deepEqual(
    componentMetrics({ ...valid, process: { ...valid.process, eventLoop } }, "control").process
      .eventLoop,
    eventLoop,
  );

  for (const utilization of [-1, NaN, Infinity, 1.1]) {
    assert.throws(() =>
      componentMetrics(
        { ...valid, process: { ...valid.process, eventLoop: { ...eventLoop, utilization } } },
        "control",
      ),
    );
  }

  assert.throws(() => componentMetrics(valid, "provider"), /COMPONENT_METRICS_ROLE_MISMATCH/u);
  assert.throws(() =>
    componentMetrics({ ...valid, store: { ...valid.store, currentAuthority: false } }, "control"),
  );
  assert.throws(() =>
    componentMetrics(
      { ...valid, store: { ...valid.store, pool: { ...valid.store.pool, fenced: true } } },
      "control",
    ),
  );
  assert.throws(() =>
    componentMetrics(
      { ...valid, store: { ...valid.store, pool: { ...valid.store.pool, total: 3 } } },
      "control",
    ),
  );
});

await test("provider metrics retain bounded mutation ownership without accepting source debt", () => {
  const valid = {
    role: "provider",
    process: { memory: { rss: 64000000, heapUsed: 32000000 }, cpu: { user: 100, system: 20 } },
    store: {
      pool: {
        total: 2,
        idle: 1,
        queued: 0,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
      },
      unknown: 0,
    },
    local: {
      active: 3,
      debt: 0,
      contractViolations: 0,
      businessCalls: 10,
      mutations: { active: 1, queued: 2 },
    },
  };
  assert.deepEqual(componentMetrics(valid, "provider").local?.mutations, { active: 1, queued: 2 });

  for (const mutations of [
    { active: 2, queued: 0 },
    { active: 0, queued: 65 },
  ]) {
    assert.throws(() =>
      componentMetrics({ ...valid, local: { ...valid.local, mutations } }, "provider"),
    );
  }

  assert.throws(() =>
    componentMetrics({ ...valid, local: { ...valid.local, debt: 1 } }, "provider"),
  );
  assert.throws(() =>
    componentMetrics({ ...valid, local: { ...valid.local, contractViolations: 1 } }, "provider"),
  );
  assert.throws(() =>
    componentMetrics(
      { ...valid, local: { active: 0, debt: 0, contractViolations: 0, businessCalls: 0 } },
      "provider",
    ),
  );
});

await test("soak remains one uninterrupted 7200 second 30 per second measured window after warmup", () => {
  const plan = campaign("soak");
  assert.equal(plan.length, 2);
  const active = plan[1];
  assert.ok(active);
  assert.equal(active.durationSeconds, 7200);
  assert.equal(active.rate, 30);
  assert.equal(active.durationSeconds * active.rate, 216000);
  assert.equal(active.cancellation, true);
  assert.equal(plan[0]?.measured, false);
  assert.notEqual(campaign("smoke")[0]?.durationSeconds, active.durationSeconds);
});

await test("balanced schedule distributes every variant, domain, tenant and worker without worker/variant affinity", () => {
  const plan = campaign("soak")[1];
  assert.ok(plan);
  const buckets = new Map<string, number>();
  let intentions = 0;
  for (let index = 0; index < 720; index++) {
    const attempt = attemptAt(plan, index);
    const key = `${attempt.variant}:${attempt.domain}:${attempt.tenant}:${attempt.worker}`;
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
    intentions += Number(attempt.cancellationIntent);
    assert.equal(attempt.dueMs, (index * 1000) / 30);
  }
  assert.equal(buckets.size, 72);
  assert.deepEqual(new Set(buckets.values()), new Set([10]));
  assert.equal(intentions, 216);
});

await test("stress repeats every frozen offered rate three times and comparison rotates isolated order", () => {
  const stress = campaign("stress").filter((window) => window.measured);
  assert.deepEqual(
    stress.map((window) => window.rate),
    [15, 15, 15, 30, 30, 30, 60, 60, 60, 120, 120, 120],
  );
  const comparison = campaign("comparison").filter((window) => window.measured);
  const rotated = ["B", "C", "D", "C", "D", "B", "D", "B", "C"];
  assert.deepEqual(
    comparison.map((window) => window.variant),
    [...rotated, ...rotated],
  );
  assert.equal(comparison.length, 18);
  assert.equal(
    campaign("comparison").reduce((total, window) => total + window.durationSeconds, 0),
    1200,
  );
  const counts = new Map<string, number>();
  for (const window of comparison) {
    assert.equal(window.domain, "mixed");
    const perWindow = new Map<string, number>();
    for (let index = 0; index < window.rate * window.durationSeconds; index++) {
      const attempt = attemptAt(window, index);
      perWindow.set(attempt.domain, (perWindow.get(attempt.domain) ?? 0) + 1);
      const key = `${attempt.domain}:${attempt.variant}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    assert.deepEqual([...perWindow.values()], [900, 900]);
  }
  assert.equal(counts.size, 6);
  assert.deepEqual(new Set(counts.values()), new Set([5400]));
  assert.ok(
    comparison.every(
      (window) => !window.cancellation && window.rate === 30 && window.durationSeconds === 60,
    ),
  );
});

await test("tenant-skew campaign gives tenant one exactly ninety percent without removing other tenants", () => {
  const plan = campaign("skew")[1];
  assert.ok(plan);
  const counts = [0, 0, 0, 0];
  for (let index = 0; index < 300; index++) {
    const tenant = attemptAt(plan, index).tenant;
    counts[tenant - 1] = (counts[tenant - 1] ?? 0) + 1;
  }
  assert.deepEqual(counts, [270, 10, 10, 10]);
});

await test("cancellation intent and firing never silently relabel a completion or unexpected abort", () => {
  const full = {
    evidenceVersion,
    rootRequestId: "request-full",
    requestIds: ["request-full"],
    outcome: "full" as const,
    rows: 18,
    errorCells: 0,
    skippedCells: 0,
    overloadSkippedCells: 0,
    firstMs: 10,
    fullMs: 20,
    elapsedMs: 20,
    cancellationFired: false,
    transportClose: "closed" as const,
    httpBoundaries: 1,
  };
  assert.equal(unexpected(full, true, false), false);
  assert.equal(
    unexpected({ ...full, outcome: "cancelled", cancellationFired: true }, true, false),
    false,
  );
  assert.equal(
    unexpected({ ...full, outcome: "cancelled", cancellationFired: false }, true, false),
    true,
  );
  assert.equal(
    unexpected({ ...full, outcome: "cancelled", cancellationFired: true }, false, false),
    true,
  );
  assert.equal(unexpected({ ...full, outcome: "rejected" }, false, true), false);
  assert.equal(
    unexpected(
      { ...full, outcome: "partial", skippedCells: 18, overloadSkippedCells: 18 },
      false,
      true,
    ),
    false,
  );
  assert.equal(
    unexpected(
      { ...full, outcome: "partial", skippedCells: 18, overloadSkippedCells: 0 },
      false,
      true,
    ),
    true,
  );
  assert.equal(unexpected({ ...full, outcome: "deadline" }, true, false), true);
  assert.equal(unexpected({ ...full, firstMs: null }, false, false), true);
  assert.equal(unexpected({ ...full, transportClose: "failed" }, true, true), true);
  assert.equal(transportCloseFailure(new DOMException("Aborted", "AbortError"), true), "aborted");
  assert.equal(transportCloseFailure(new DOMException("Aborted", "AbortError"), false), "failed");
  assert.equal(transportCloseFailure(new Error("AbortError"), true), "failed");
  assert.equal(transportCloseFailure(new TypeError("Reader failure"), true), "failed");
});

await test("fixed quantile intervals include every sample and never weaken a boundary through rounding", () => {
  const values = new Quantiles();
  assert.throws(() => values.p95(), /MISSING_LATENCY_SAMPLES/u);
  for (let index = 1; index <= 100; index++) {
    values.add(index + 0.01);
  }
  assert.deepEqual(values.p95(), { lowerMs: 95, upperMs: 95.1, count: 100 });
  assert.throws(() => values.add(Number.NaN), /LATENCY_SAMPLE_OUT_OF_BOUNDS/u);
});

await test("comparison enforces benefit, latency, CPU, RSS and exact D auth/HTTP/business costs", () => {
  const quantile = (value: number) => ({ lowerMs: value, upperMs: value, count: 100 });
  const b: Comparison = {
    variant: "B",
    domain: "catalog",
    first: quantile(600),
    full: quantile(600),
    root: quantile(10),
    failures: 0,
    attempts: 100,
    rootCalls: 100,
    groupCalls: 100,
    authorizationCalls: 100,
    deliveryCalls: 100,
    httpBoundaries: 100,
  };
  const c: Comparison = { ...b, variant: "C", first: quantile(10) };
  const d: Comparison = { ...c, variant: "D", authorizationCalls: 200, httpBoundaries: 200 };
  assert.deepEqual(compare(b, c, d), []);
  const window = (value: Comparison): WindowComparison => ({
    scope: "fixed-variant-balanced-domains",
    variant: value.variant,
    attempts: value.attempts * 2,
    cpuMicrosecondsPerAttempt: 100,
    rssPeakBytes: 100,
    domains: [
      value,
      { ...value, domain: "work", groupCalls: value.attempts * 4, deliveryCalls: 0 },
    ],
  });
  const baseline = window(b);
  const progressive = window(c);
  const control = window(d);
  assert.deepEqual(compareWindow(baseline, progressive, control), []);
  assert.ok(
    compareWindow(baseline, { ...progressive, cpuMicrosecondsPerAttempt: 111 }, control).includes(
      "C_CPU_VS_B",
    ),
  );
  assert.ok(
    compareWindow(baseline, { ...progressive, rssPeakBytes: 121 }, control).includes("C_RSS_VS_D"),
  );
  assert.ok(
    compareWindow(
      baseline,
      { ...progressive, domains: progressive.domains.slice(0, 1) },
      control,
    ).includes("COMPARISON_WINDOW_MISMATCH"),
  );
  assert.ok(compare(b, { ...c, first: quantile(21) }, d).includes("C_FIRST_VS_D"));
  assert.ok(compare(b, { ...c, root: quantile(15.6) }, d).includes("C_ROOT_VS_B"));
  assert.ok(
    compare(b, c, { ...d, authorizationCalls: 100 }).includes(
      "BUSINESS_CALL_OR_HTTP_AUTH_BOUNDARY_MISMATCH",
    ),
  );
  assert.ok(
    compare(b, { ...c, groupCalls: 101 }, d).includes(
      "BUSINESS_CALL_OR_HTTP_AUTH_BOUNDARY_MISMATCH",
    ),
  );
  assert.deepEqual(compare(b, { ...c, domain: "work" }, d), ["COMPARISON_COHORT_MISMATCH"]);
  const work = { domain: "work" as const, groupCalls: 400, deliveryCalls: 0 };
  assert.deepEqual(compare({ ...b, ...work }, { ...c, ...work }, { ...d, ...work }), []);
});

await test("quiescent inspector program parses without executing any diagnostic or Docker action", () => {
  const checked = spawnSync(process.execPath, ["--input-type=module", "--check"], {
    input: retainedHeapProgram,
    encoding: "utf8",
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(retainedHeapProgram, /global\.gc\(\);global\.gc\(\)/u);
  assert.doesNotMatch(retainedHeapProgram, /0\.0\.0\.0/u);
});

await test("qualification v2 requires initial-first unique public request identities and rejects historical DTOs", () => {
  const value = {
    evidenceVersion,
    rootRequestId: "root-1",
    requestIds: ["root-1", "groups-1"],
    outcome: "full",
    firstMs: 1,
    fullMs: 2,
    elapsedMs: 3,
    cancellationFired: false,
    transportClose: "closed",
    httpBoundaries: 2,
    rows: 18,
    errorCells: 0,
    skippedCells: 0,
    overloadSkippedCells: 0,
  };
  attemptResultSchema.parse(value);
  for (const change of [
    { evidenceVersion: 1 },
    { requestIds: ["root-1", "root-1"] },
    { rootRequestId: "foreign" },
    { requestIds: ["root-1", "groups-1", "third"] },
  ]) {
    assert.throws(() => attemptResultSchema.parse({ ...value, ...change }));
  }
});

await test("control witness accepts only the two explicit diagnostic durations without coercion", () => {
  assert.equal(parseControlWitnessDuration(undefined), 120);
  assert.equal(parseControlWitnessDuration("120"), 120);
  assert.equal(parseControlWitnessDuration("600"), 600);
  for (const value of ["", "60", "121", "7200", " 600", "600.0", null, 120, 600, true, {}, []]) {
    assert.throws(() => parseControlWitnessDuration(value));
  }
  for (const value of [0, 60, 121, 600.5, 7200]) {
    assert.throws(() => controlWitnessDurationSchema.parse(value));
  }
});

await test("long control witness remains one bounded unmeasured nominal window", () => {
  const expected = {
    id: "warmup",
    durationSeconds: 120,
    rate: 30,
    mix: "balanced",
    variant: "mixed",
    domain: "mixed",
    cancellation: false,
    measured: false,
  };
  assert.deepEqual(campaign("control-witness"), [expected]);
  assert.deepEqual(campaign("control-witness", 120), [expected]);
  assert.deepEqual(campaign("control-witness", 600), [
    { ...expected, id: "control-witness-600s", durationSeconds: 600 },
  ]);
});

await test("diagnostic duration cannot alter any release or smoke window", () => {
  for (const mode of ["comparison", "stress", "skew", "soak", "smoke"] as const) {
    for (const seconds of [120, 600] as const) {
      assert.throws(() => campaign(mode, seconds), {
        message: "CONTROL_WITNESS_DURATION_MODE_REJECTED",
      });
    }
  }
});

await test("duration misuse and foreign witness targets reject before evidence or database I/O", async () => {
  await assert.rejects(
    runPerformance({ profile: "pg17", mode: "soak", controlWitnessDuration: 600 }),
    { message: "CONTROL_WITNESS_DURATION_MODE_REJECTED" },
  );
  await assert.rejects(
    runPerformance({ profile: "pg18", mode: "control-witness", controlWitnessDuration: 600 }),
    { message: "CONTROL_WITNESS_EXACT_PG17_REQUIRED" },
  );
});

await test("control activity identifies the bounded command mutex without accepting query text", () => {
  const activity = {
    pid: 100,
    application: "pqe.pro.control",
    role: "pqe_control_writer_1",
    state: "active",
    waitType: "Lock",
    waitEvent: "advisory",
    queryAgeMs: 10,
    transactionAgeMs: 11,
    blockers: [99],
    operation: "command_lock",
  };

  assert.deepEqual(controlActivitySchema.parse([activity]), [activity]);
  assert.equal(
    controlActivitySchema.safeParse([{ ...activity, operation: "SELECT private_body" }]).success,
    false,
  );
  assert.equal(
    controlActivitySchema.safeParse([{ ...activity, query: "private query text" }]).success,
    false,
  );
});

function controlTransportWitness() {
  const trace = new HttpsMilestones(
    {
      now: () => 0,
      schedule() {
        throw new Error("OBSERVATION_MUST_NOT_SCHEDULE");
      },
    },
    0,
  );
  trace.budgets(200, 450);
  trace.mark("requestCreatedMs");
  trace.mark("logicalTimerArmedMs");
  trace.socket(false);
  trace.mark("tlsReadyMs");
  trace.mark("dispatchAttemptedMs");
  trace.mark("responseHeadersMs");
  trace.mark("decodedBodyEndedMs");
  trace.mark("requestClosedMs");
  trace.mark("originalCompletedMs");
  trace.mark("logicalSettledMs");
  const milestones = trace.snapshot();
  assert.ok(milestones);

  return {
    timing: {
      requestId: "request",
      operationId: "request:authorization:1",
      requestKind: "authorization",
      command: "begin_registered",
      outcome: "uncertain",
      queueMs: 0,
      rpcMs: 0,
      lookupMs: 0,
      totalMs: 0,
      timingUnavailable: false,
    },
    milestones,
  };
}

await test("fatal ownership evidence preserves bounded transport facts while successful samples stay unchanged", () => {
  const value = observationFixture();
  const witness = controlTransportWitness();
  const authorityIntentTimings = {
    records: [],
    omitted: 0,
    firstUncertainTransport: witness,
    maximumTransport: witness,
  };
  const clean = {
    ...value,
    resources: { ...value.resources, authorityIntentTimings },
  };
  assert.deepEqual(metrics(clean), value);
  const failed = {
    ...clean,
    resources: { ...clean.resources, quarantine: 1 },
  };
  const failure = sanitizedObservationGateFailure(observationFailure(failed, 1));
  assert.ok(failure);
  assert.deepEqual(failure.observation.authorityTransport?.firstUncertainTransport, witness);
  assert.equal(failure.observation.violations.quarantine, true);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "sampler_failure", ...failure })) < 65536);
});

await test("invalid optional transport evidence cannot replace or expose the original resource failure", () => {
  const value = observationFixture();
  value.resources.quarantine = 1;
  const witness = controlTransportWitness();
  const failure = sanitizedObservationGateFailure(
    observationFailure({
      ...value,
      resources: {
        ...value.resources,
        authorityIntentTimings: {
          firstUncertainTransport: { ...witness, headers: "SECRET_AUTHORIZATION" },
        },
      },
    }),
  );
  assert.ok(failure);
  assert.equal(failure.observation.violations.quarantine, true);
  assert.equal(failure.observation.authorityTransport, undefined);
  assert.doesNotMatch(JSON.stringify(failure), /SECRET/u);
});

function providerActivityFixture() {
  return {
    pid: 123,
    application: `pqe.provider.${activityGenerations[0]}`,
    role: "pqe_provider_writer_1",
    state: "active",
    waitType: "IO",
    waitEvent: "WalSync",
    queryAgeMs: 53,
    transactionAgeMs: 55,
    blockers: [],
    operation: "provider_finish",
  };
}

await test("provider activity retains physical wait facts for its exact application family", () => {
  const row = providerActivityFixture();

  for (const role of ["pqe_provider_writer_1", "pqe_provider_writer_2", "pqe_provider_writer_3"]) {
    for (const operation of [
      "provider_begin",
      "provider_finish",
      "provider_fence",
      "commit",
      "other",
    ]) {
      const observed = { ...row, role, operation };
      assert.deepEqual(controlActivitySchema.parse([observed]), [observed]);
    }
  }
});

await test("activity rejects foreign or mismatched provider ownership and raw query fields", async () => {
  const row = providerActivityFixture();
  const invalid = [
    { ...row, application: "pqe.provider.SECRET" },
    { ...row, application: "foreign.provider" },
    { ...row, application: "pqe.pro.control" },
    { ...row, role: "pqe_control_writer_1" },
    { ...row, role: "pqe_provider_writer_4" },
    { ...row, operation: "begin_registered" },
    { ...row, operation: "SELECT SECRET" },
    { ...row, query: "SELECT SECRET" },
  ];

  for (const untrusted of invalid) {
    const result = await captureControlActivity(async () => [row, untrusted]);
    assert.deepEqual(result, { status: "validation_failed", value: null });
    assert.doesNotMatch(JSON.stringify(result), /SECRET/u);
  }

  const control = { ...row, application: "pqe.pro.control", role: "pqe_control_writer_1" };
  assert.equal(controlActivitySchema.safeParse([control]).success, false);
  assert.deepEqual(controlActivitySchema.parse([{ ...control, operation: "commit" }]), [
    { ...control, operation: "commit" },
  ]);
});

await test("mixed activity keeps the existing twelve-backend bound and rejects a whole overflow batch", async () => {
  const provider = providerActivityFixture();
  const control = {
    ...provider,
    application: "pqe.pro.control",
    role: "pqe_control_writer_1",
    operation: "settle",
  };
  const admitted = Array.from({ length: 12 }, (_value, index) => ({
    ...(index % 2 === 0 ? provider : control),
    pid: index + 1,
  }));
  assert.deepEqual(controlActivitySchema.parse(admitted), admitted);

  const overflow = [...admitted, { ...provider, pid: 13 }];
  assert.deepEqual(await captureControlActivity(async () => overflow), {
    status: "validation_failed",
    value: null,
  });
});

function providerSettlementFixture() {
  return {
    role: "provider",
    process: {
      memory: { rss: 64000000, heapUsed: 32000000 },
      cpu: { user: 100, system: 20 },
      eventLoop: { idle: 200, active: 50, utilization: 0.2 },
    },
    store: {
      pool: {
        total: 2,
        idle: 0,
        queued: 1,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
      },
      unknown: 0,
    },
    local: {
      active: 3,
      debt: 0,
      contractViolations: 1,
      businessCalls: 10,
      mutations: { active: 1, queued: 2 },
      firstContractViolation: {
        operationId: "a".repeat(64),
        generation: activityGenerations[0],
        phase: "settlement",
        elapsedMs: 739.6,
        phaseElapsedMs: 53.4,
        logicalBudgetMs: 607.2,
        guardMs: 100,
        overdueMs: 32.4,
        metadataActive: 1,
        metadataQueued: 2,
      },
    },
  };
}

function providerSettlementError(value: unknown): Error {
  let observed: unknown;

  try {
    componentMetrics(value, "provider");
  } catch (error) {
    observed = error;
  }

  assert.ok(observed instanceof Error);
  assert.equal(observed.message, "PROVIDER_SETTLEMENT_BOUND");

  return observed;
}

await test("sampling attribution preserves each original exception and a fixed transport code", async () => {
  for (const phase of [
    "worker_0_metrics",
    "worker_1_metrics",
    "worker_2_metrics",
    "control_metrics",
    "provider_metrics",
    "source_activity",
  ] as const) {
    const original = new Error("TEST_RESPONSE_LIMIT");
    await assert.rejects(
      sampleBoundary(phase, async () => {
        throw original;
      }),
      (error: unknown) => error === original,
    );
    const facts = sanitizedFailure(original, {});
    assert.equal(facts.code, "QUALIFICATION_BOUNDARY_FAILED");
    assert.ok("samplingPhase" in facts);
    assert.equal(facts.samplingPhase, phase);
    assert.ok("qualificationCode" in facts);
    assert.equal(facts.qualificationCode, "TEST_RESPONSE_LIMIT");
  }
});

await test("sampling success performs one original read and preserves its result identity", async () => {
  const value = Object.freeze({ observation: "owned" });
  let calls = 0;
  const result = await sampleBoundary("control_metrics", async () => {
    calls++;

    return value;
  });
  assert.equal(result, value);
  assert.equal(calls, 1);
});

await test("worker sampling retains each existing bounded HTTPS source-port code", async () => {
  for (const code of [
    "UPSTREAM_ERROR",
    "UPSTREAM_TIMEOUT",
    "INVALID_RESULT",
    "RESPONSE_LIMIT",
  ] as const) {
    const original = new SourceFailure("invalid_response", code);
    await assert.rejects(
      sampleBoundary("worker_1_metrics", async () => {
        throw original;
      }),
      (error: unknown) => error === original,
    );
    const facts = sanitizedFailure(original, {});
    assert.ok("qualificationCode" in facts);
    assert.equal(facts.qualificationCode, code);
    assert.ok("samplingPhase" in facts);
    assert.equal(facts.samplingPhase, "worker_1_metrics");
  }
});

await test("nested sampling attribution keeps the innermost physical read and sanitized SQLSTATE", async () => {
  const original = Object.assign(new Error("PRIVATE_DATABASE_DETAIL"), { code: "57014" });
  await assert.rejects(
    sampleBoundary("control_metrics", async () =>
      sampleBoundary("source_activity", async () => {
        throw original;
      }),
    ),
    (error: unknown) => error === original,
  );
  const facts = sanitizedFailure(original, {});
  assert.ok("samplingPhase" in facts);
  assert.equal(facts.samplingPhase, "source_activity");
  assert.ok("diagnostic" in facts);
  assert.equal(facts.diagnostic?.sqlState, "57014");
  assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/u);
});

await test("sampling failure facts omit arbitrary messages and do not invoke message getters", async () => {
  let reads = 0;
  const original = new Error("PRIVATE_MESSAGE");
  Object.defineProperty(original, "stack", {
    get() {
      reads++;
      throw new Error("PRIVATE_STACK_GETTER");
    },
  });
  Object.defineProperty(original, "message", {
    get() {
      reads++;
      throw new Error("PRIVATE_GETTER");
    },
  });
  await assert.rejects(
    sampleBoundary("provider_metrics", async () => {
      throw original;
    }),
    (error: unknown) => error === original,
  );
  const facts = sanitizedFailure(original, {});
  assert.ok("samplingPhase" in facts);
  assert.equal(facts.samplingPhase, "provider_metrics");
  assert.equal("qualificationCode" in facts, false);
  assert.equal(failureText(original, "message"), undefined);
  assert.equal(failureText(original, "stack"), undefined);
  assert.equal(reads, 0);
  assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/u);
  assert.ok(Buffer.byteLength(JSON.stringify(facts)) < 4096);
});

await test("Node native stack access preserves frozen frames while hostile error names are never read", () => {
  const error = new Error("PRIVATE_DETAIL");
  error.stack = "PRIVATE_DETAIL\n at observer (/tests/pro/performance/run.ts:42:7)";
  const facts = sanitizedFailure(error, { "tests/pro/performance/run.ts": "a".repeat(64) });
  assert.ok("sourceFrames" in facts);
  assert.deepEqual(facts.sourceFrames, [{ file: "tests/pro/performance/run.ts", line: 42 }]);
  assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/u);

  let reads = 0;
  const hostile = new Error("PRIVATE_NAME");
  Object.defineProperty(hostile, "name", {
    get() {
      reads++;
      throw new Error("PRIVATE_NAME_GETTER");
    },
  });
  assert.equal(failureText(hostile, "stack"), undefined);
  assert.equal(reads, 0);
});

await test("native stack formatting rejects object message and name values before user coercion", async () => {
  let calls = 0;
  const hostile = {
    toString() {
      calls++;
      throw new Error("PRIVATE_COERCION");
    },
  };
  const proxy = new Proxy(hostile, {
    get() {
      calls++;
      throw new Error("PRIVATE_PROPERTY");
    },
  });

  for (const key of ["message", "name"] as const) {
    for (const value of [hostile, proxy]) {
      const original = new Error("PRIVATE_NATIVE_ERROR");
      Object.defineProperty(original, key, { value });
      await assert.rejects(
        sampleBoundary("provider_metrics", async () => {
          throw original;
        }),
        (error: unknown) => error === original,
      );
      assert.equal(failureText(original, "stack"), undefined);
      const facts = sanitizedFailure(original, {});
      assert.ok("samplingPhase" in facts);
      assert.equal(facts.samplingPhase, "provider_metrics");
      assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/u);
    }
  }

  assert.equal(calls, 0);
});

await test("native errors and causes with proxy prototypes retain failure ownership without invoking traps", async () => {
  let traps = 0;
  const prototype = new Proxy(Error.prototype, {
    getPrototypeOf() {
      traps++;
      throw new Error("PRIVATE_PROTOTYPE");
    },
    get() {
      traps++;
      throw new Error("PRIVATE_PROPERTY");
    },
    getOwnPropertyDescriptor() {
      traps++;
      throw new Error("PRIVATE_DESCRIPTOR");
    },
  });
  const original = new Error("PRIVATE_ERROR");
  const intermediate: unknown = Object.create(prototype);
  assert.ok(typeof intermediate === "object" && intermediate !== null);
  Object.setPrototypeOf(original, intermediate);
  const outer = new Error("PRIVATE_OUTER", { cause: original });

  for (const failure of [original, outer]) {
    let caught: unknown;

    try {
      await sampleBoundary("worker_0_metrics", async () => {
        throw failure;
      });
    } catch (error) {
      caught = error;
    }

    assert.equal(caught, failure);
    assert.equal(originalAsyncFailure(failure, "PERFORMANCE_SAMPLER_FAILED"), failure);
    const facts = sanitizedFailure(failure, {});
    assert.ok("samplingPhase" in facts);
    assert.equal(facts.samplingPhase, "worker_0_metrics");
    assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/u);
  }

  assert.equal(traps, 0);
});

await test("sampling a thrown proxy retains only its fixed phase without invoking any proxy trap", async () => {
  let traps = 0;
  const proxy = new Proxy(new Error("PRIVATE_PROXY"), {
    get() {
      traps++;
      throw new Error("PRIVATE_GET");
    },
    getPrototypeOf() {
      traps++;
      throw new Error("PRIVATE_PROTOTYPE");
    },
    getOwnPropertyDescriptor() {
      traps++;
      throw new Error("PRIVATE_DESCRIPTOR");
    },
  });
  let caught: unknown;

  try {
    await sampleBoundary("control_metrics", async () => {
      throw proxy;
    });
  } catch (error) {
    caught = error;
  }

  assert.equal(caught, proxy);
  assert.equal(failureText(proxy, "message"), undefined);
  assert.deepEqual(sanitizedFailure(proxy, {}), {
    code: "QUALIFICATION_BOUNDARY_FAILED",
    samplingPhase: "control_metrics",
    sourceFrames: [],
    missingLocalFile: false,
  });
  assert.equal(
    originalAsyncFailure(proxy, "PERFORMANCE_SAMPLER_FAILED").message,
    "PERFORMANCE_SAMPLER_FAILED",
  );
  assert.equal(traps, 0);
});

await test("known provider-bound failures retain their original evidence ahead of generic sampling facts", async () => {
  const original = providerSettlementError(providerSettlementFixture());
  const before = sanitizedFailure(original, {});
  await assert.rejects(
    sampleBoundary("provider_metrics", async () => {
      throw original;
    }),
    (error: unknown) => error === original,
  );
  assert.deepEqual(sanitizedFailure(original, {}), before);
  assert.equal(before.code, "PROVIDER_SETTLEMENT_BOUND");
});

await test("settlement failure retains its already-read provider snapshot without changing the failure", () => {
  const observed = providerSettlementFixture();
  const failure = sanitizedProviderSettlementFailure(providerSettlementError(observed));
  assert.ok(failure);
  assert.equal(failure.code, "PROVIDER_SETTLEMENT_BOUND");
  assert.equal(failure.observation.violations, 1);
  assert.deepEqual(failure.observation.first, observed.local.firstContractViolation);
  assert.deepEqual(failure.observation.component?.local?.mutations, { active: 1, queued: 2 });
  assert.deepEqual(failure.observation.component?.store.pool, observed.store.pool);
  assert.deepEqual(failure.observation.component?.process, observed.process);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "sampler_failure", ...failure })) < 65536);
});

await test("provider settlement evidence preserves bounded transaction phases without widening capacity", () => {
  const observed = providerSettlementFixture();
  const transaction = {
    kind: "finish",
    operationId: observed.local.firstContractViolation.operationId,
    phase: "commit",
    elapsedMs: 103,
    phaseElapsedMs: 99,
    phases: { checkout: 1, begin: 1, work: 2, commit: 99, rollback: null, release: null },
    outcome: null,
  };
  const transactions = {
    active: [transaction],
    recent: [],
    maximum: null,
    firstOverrun: { operationId: transaction.operationId, active: [transaction] },
    unavailable: 0,
  };
  const input = { ...observed, store: { ...observed.store, transactions } };
  const failure = sanitizedProviderSettlementFailure(providerSettlementError(input));
  assert.ok(failure);
  assert.deepEqual(failure.observation.component?.store.transactions, transactions);
  assert.equal(
    failure.observation.first?.overdueMs,
    observed.local.firstContractViolation.overdueMs,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(failure)) < 65536);

  assert.throws(() =>
    componentMetrics(
      {
        ...input,
        store: {
          ...input.store,
          transactions: { ...transactions, active: [transaction, transaction, transaction] },
        },
      },
      "provider",
    ),
  );
});

await test("provider failure facts exclude private fields, error getters and later snapshot mutation", () => {
  const observed = providerSettlementFixture();
  Object.assign(observed, { credential: "SECRET_ROOT" });
  Object.assign(observed.process, { environment: "SECRET_ENVIRONMENT" });
  Object.assign(observed.store.pool, { password: "SECRET_PASSWORD" });
  const error = providerSettlementError(observed);
  let getterReads = 0;

  for (const key of ["message", "body", "observation"]) {
    Object.defineProperty(error, key, {
      enumerable: true,
      get() {
        getterReads++;
        throw new Error("SECRET_GETTER");
      },
    });
  }

  observed.local.mutations.queued = 64;
  const failure = sanitizedProviderSettlementFailure(error);
  assert.ok(failure);
  assert.doesNotMatch(JSON.stringify(failure), /SECRET/u);
  assert.equal(getterReads, 0);
  assert.equal(failure.observation.component?.local?.mutations.queued, 2);
  const component = failure.observation.component;
  assert.ok(component?.local);
  component.local.mutations.queued = 63;
  assert.equal(
    sanitizedProviderSettlementFailure(error)?.observation.component?.local?.mutations.queued,
    2,
  );
  assert.equal(sanitizedProviderSettlementFailure(new Error("PROVIDER_SETTLEMENT_BOUND")), null);
});

await test("provider settlement observation preserves existing physical and memory rejection bounds", () => {
  const observed = providerSettlementFixture();
  const invalid = [
    { ...observed, role: "control" },
    { ...observed, store: { pool: { ...observed.store.pool, fenced: true } } },
    { ...observed, store: { pool: { ...observed.store.pool, total: 3 } } },
    {
      ...observed,
      process: {
        ...observed.process,
        memory: { ...observed.process.memory, rss: 192 * 1024 * 1024 + 1 },
      },
    },
    { ...observed, local: { ...observed.local, mutations: { active: 2, queued: 0 } } },
  ];

  for (const value of invalid) {
    assert.throws(() => componentMetrics(value, "provider"));
  }
});

await test("sample and failed ownership evidence retain bounded metadata attempt costs", () => {
  const value = observationFixture();
  const counters = {
    policy: "once_after_not_started" as const,
    controlAttempts: 31,
    lookupAttempts: 2,
    redispatchAttempts: 3,
  };
  value.resources.authorityMetadataDispatches = counters;
  assert.deepEqual(metrics(value).resources.authorityMetadataDispatches, counters);
  value.resources.quarantine = 1;
  const failure = sanitizedObservationGateFailure(observationFailure(value, 1));
  assert.ok(failure);
  assert.deepEqual(failure.observation.resources.authorityMetadataDispatches, counters);
  assert.equal(failure.observation.violations.quarantine, true);
  assert.throws(() =>
    metrics({
      ...value,
      resources: {
        ...value.resources,
        authorityMetadataDispatches: { ...counters, controlAttempts: Number.MAX_SAFE_INTEGER + 1 },
      },
    }),
  );
  assert.throws(() =>
    metrics({
      ...value,
      resources: {
        ...value.resources,
        authorityMetadataDispatches: { ...counters, credential: "PRIVATE" },
      },
    }),
  );
});
