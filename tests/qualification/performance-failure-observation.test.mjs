import assert from "node:assert/strict";
import test from "node:test";
import {
  AttemptFailureObservations,
  FirstAttemptFailureObservation,
} from "../pro/performance/failure-observation.ts";
import { attemptAt, campaign, evidenceVersion } from "../pro/performance/model.ts";

function input(change = {}) {
  return {
    window: "smoke-not-soak",
    attempt: { ...attemptAt(campaign("smoke")[0], 66), cancellationIntent: false },
    result: {
      evidenceVersion,
      rootRequestId: "request-root",
      requestIds: ["request-root"],
      outcome: "partial",
      rows: 18,
      errorCells: 18,
      skippedCells: 0,
      overloadSkippedCells: 0,
      firstMs: 10,
      fullMs: 1010,
      elapsedMs: 1011,
      cancellationFired: false,
      transportClose: "closed",
      httpBoundaries: 1,
    },
    generation: "00000000-0000-4000-8000-000000000001",
    stress: false,
    ...change,
  };
}

function comparisonFailure(window, outcome, requestId, index, worker) {
  const base = input();
  const partial = outcome === "partial";

  return {
    ...base,
    window,
    attempt: { ...base.attempt, index, worker, variant: partial ? "C" : "D" },
    result: {
      ...base.result,
      outcome,
      rootRequestId: requestId,
      requestIds: partial ? [requestId] : [requestId, requestId + "-enrichment"],
      fullMs: partial ? base.result.fullMs : null,
      errorCells: partial ? 18 : 0,
      httpBoundaries: partial ? 1 : 2,
    },
  };
}

for (const firstOutcome of ["failed", "partial"]) {
  test(`comparison warmup retains both outcome classes when ${firstOutcome} arrives first`, async () => {
    const observer = new AttemptFailureObservations(true);
    const otherOutcome = firstOutcome === "failed" ? "partial" : "failed";
    const first = comparisonFailure("warmup", firstOutcome, "request-first", 1796, 1);
    const other = comparisonFailure("warmup", otherOutcome, "request-other", 3127, 2);
    const firstRead = Promise.withResolvers();
    const readAfter = [];
    let reads = 0;

    const primary = observer.capture(first, async () => {
      reads++;
      return await firstRead.promise;
    });
    const complement = await observer.capture(other, async () => {
      reads++;
      return raw("request-other");
    });

    assert.equal(complement.primary, false);
    assert.equal(complement.diagnostic.index, 3127);
    assert.equal(
      await observer.capture(other, () => assert.fail("Repeated complement read")),
      null,
    );
    assert.equal(await observer.capture(first, () => assert.fail("Repeated primary read")), null);

    firstRead.resolve(raw("request-first"));
    const primaryRecord = await primary;

    assert.equal(primaryRecord.primary, true);
    assert.equal(primaryRecord.diagnostic.index, 1796);
    assert.equal(reads, 2);

    const settled = await Array.fromAsync(
      observer.captureAfterAttempts(async (worker) => {
        readAfter.push(worker);
        return raw(worker === 1 ? "request-first" : "request-other");
      }),
    );

    assert.deepEqual(readAfter, [1, 2]);
    assert.deepEqual(
      settled.map((record) => [record.stage, record.requestId]),
      [
        ["after_original_attempts", "request-first"],
        ["after_original_attempts", "request-other"],
      ],
    );
    assert.deepEqual(
      await Array.fromAsync(
        observer.captureAfterAttempts(() => assert.fail("Repeated settled read")),
      ),
      [],
    );
  });
}

test("measured comparisons and other campaigns keep the original single failure capture", async () => {
  for (const [comparison, window] of [
    [true, "comparison-mixed-1-1-B"],
    [false, "warmup"],
  ]) {
    const observer = new AttemptFailureObservations(comparison);
    const first = comparisonFailure(window, "failed", "request-first", 10, 1);
    const other = comparisonFailure(window, "partial", "request-other", 20, 2);

    assert.equal((await observer.capture(first, async () => raw("request-first"))).primary, true);
    assert.equal(
      await observer.capture(other, () => assert.fail("Unexpected extra metrics read")),
      null,
    );
    const settled = await Array.fromAsync(
      observer.captureAfterAttempts(async () => raw("request-first")),
    );

    assert.deepEqual(
      settled.map((record) => record.requestId),
      ["request-first"],
    );
  }
});

function preDispatchDebt(requestId = "request-root") {
  return {
    requestId,
    operationId: `${requestId}:authorization:1`,
    sourceId: "data",
    kind: "authorization",
    branch: "begin_unconfirmed",
    receiptKnown: false,
    authority: {
      disposition: "uncertain",
      code: "CONTROL_UNAVAILABLE",
      diagnostic: {
        rpcOutcome: "timeout",
        rpcElapsedMs: 200,
        lookupOutcome: "missing",
        lookupElapsedMs: 20,
      },
    },
  };
}

for (const requestId of ["request-root", "earlier-request"]) {
  test(`retained pre-dispatch debt keeps explicit worker scope and correlation for ${requestId}`, async () => {
    const value = raw();
    value.telemetry.recentPhases = [];
    value.telemetry.recentSourceSpans = [];
    value.telemetry.firstPreDispatchDebt = preDispatchDebt(requestId);
    const result = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    const debt = result.workerFirstPreDispatchDebt;

    assert.equal(debt.scope, "worker");
    assert.equal(
      debt.correlation,
      requestId === "request-root" ? "same_request" : "different_request",
    );
    assert.equal(debt.record.operationId, `${requestId}:authorization:1`);
    assert.equal(debt.record.authority.diagnostic.lookupOutcome, "missing");
    assert.equal(
      result.status,
      requestId === "request-root" ? "captured" : "no_correlated_records",
    );
    value.telemetry.firstPreDispatchDebt.authority.diagnostic.rpcOutcome = "SECRET_BODY";
    assert.equal(debt.record.authority.diagnostic.rpcOutcome, "timeout");
  });
}

test("private pre-dispatch debt capture rejects foreign source, malformed correlation and leaking facts", async () => {
  for (const invalid of [
    { ...preDispatchDebt(), sourceId: "private-source" },
    { ...preDispatchDebt(), operationId: "request-root:authorization:1:extra" },
    { ...preDispatchDebt(), receiptKnown: true },
    { ...preDispatchDebt(), credential: "SECRET" },
    {
      ...preDispatchDebt(),
      authority: { ...preDispatchDebt().authority, body: "SECRET" },
    },
  ]) {
    const value = raw();
    value.telemetry.firstPreDispatchDebt = invalid;
    const result = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    assert.equal(result.status, "validation_failed");
    assert.equal(result.workerFirstPreDispatchDebt, null);
    assert.doesNotMatch(JSON.stringify(result), /SECRET|private-source/u);
  }
});

function raw(requestId = "request-root", sequence = "4") {
  const operationId = `${requestId}:delivery:${sequence}`;
  return {
    ignoredSecret: "SECRET_ROOT",
    telemetry: {
      firstGroupAdmissionRejection: null,
      preparationDiagnostics: { records: [], pending: 0, omitted: 0 },
      recentPhases: [
        {
          requestId,
          operationId,
          phase: "loader",
          kind: "group",
          outcome: "failed",
          reason: "deadline",
          elapsedMs: 1000,
          amount: 0,
        },
      ],
      recentSourceSpans: [
        {
          requestId,
          operationId,
          sourceId: "delivery",
          kind: "group",
          phase: "logical",
          outcome: "failed",
          elapsedMs: 1000,
        },
      ],
      counters: { SECRET_COUNTER: 1 },
    },
    resources: {
      authorityIntentTimings: { records: [], omitted: 0 },
      owned: 1,
      preparations: 0,
      executions: 1,
      memoryBytes: 4096,
      quarantine: 0,
      physical: { active: 0, debt: 0 },
      sources: [
        { id: "data", active: 0, queued: 0, debt: 0 },
        { id: "delivery", active: 1, queued: 0, debt: 0, ignoredSecret: "SECRET_SOURCE" },
      ],
      postgres: {
        preparationDiagnostics: [],
        active: 0,
        cancelActive: 0,
        debt: 0,
        pool: { total: 1, idle: 1, queued: 0 },
        probe: { total: 1, idle: 1, queued: 0 },
        businessByKind: { SECRET_QUERY: 1 },
      },
      delivery: { active: 0, debt: 0, verified: true, credential: "SECRET_CREDENTIAL" },
    },
  };
}

function cachedControl() {
  return {
    role: "control",
    ready: true,
    store: {
      ready: true,
      ledger: "not_sampled",
      firstFailure: null,
      pool: {
        total: 2,
        idle: 2,
        queued: 0,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
        firstFailure: null,
      },
    },
  };
}

test("healthy campaigns perform no settled worker or coordinator diagnostic reads", async () => {
  const observer = new AttemptFailureObservations(true);
  const records = await Array.fromAsync(
    observer.captureAfterAttempts(
      () => assert.fail("No worker failure was claimed"),
      () => assert.fail("Healthy traffic must not read coordinator diagnostics"),
    ),
  );

  assert.deepEqual(records, []);
});

test("healthy windows preserve finalization ownership for a later first failure", async () => {
  for (const comparison of [true, false]) {
    const observer = new AttemptFailureObservations(comparison);
    const order = [];

    for (const readControl of [undefined, () => assert.fail("Healthy coordinator read")]) {
      assert.deepEqual(
        await Array.fromAsync(
          observer.captureAfterAttempts(() => assert.fail("Healthy worker read"), readControl),
        ),
        [],
      );
    }

    await observer.capture(
      comparisonFailure("comparison-mixed-1-1-B", "failed", "request-later", 10, 1),
      async () => raw("request-later"),
    );

    const records = await Array.fromAsync(
      observer.captureAfterAttempts(
        async (worker) => {
          order.push(`worker-${worker}`);

          return raw("request-later");
        },
        async () => {
          order.push("control");

          return cachedControl();
        },
      ),
    );

    assert.deepEqual(order, ["worker-1", "control"]);
    assert.equal(records.length, 2);
    assert.equal(records[0].type, "attempt_failure_diagnostics");
    assert.equal(records[0].requestId, "request-later");
    assert.equal(records[0].stage, "after_original_attempts");
    assert.equal(records[1].type, "control_failure_diagnostics");
    assert.equal(records[1].status, "captured");
    assert.equal(records[1].stage, "after_original_attempts");
    assert.deepEqual(
      await Array.fromAsync(
        observer.captureAfterAttempts(
          () => assert.fail("Repeated settled worker read"),
          () => assert.fail("Repeated settled coordinator read"),
        ),
      ),
      [],
    );
  }
});

test("settled coordinator capture follows both worker captures and never observes pending original work", async () => {
  const observer = new AttemptFailureObservations(true);
  const primary = comparisonFailure("warmup", "failed", "request-first", 10, 1);
  const complement = comparisonFailure("warmup", "partial", "request-other", 20, 2);
  const originalWork = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const order = [];
  let controlReads = 0;

  await observer.capture(primary, async () => raw("request-first"));
  await observer.capture(complement, async () => raw("request-other"));

  const records = observer.captureAfterAttempts(
    async (worker) => {
      order.push(`worker-${worker}-started`);
      entered.resolve();
      await originalWork.promise;
      order.push(`worker-${worker}-settled`);

      return raw(worker === 1 ? "request-first" : "request-other");
    },
    async () => {
      controlReads++;
      order.push("control");

      return cachedControl();
    },
  );
  const pending = records.next();

  await entered.promise;
  assert.equal(controlReads, 0);
  originalWork.resolve();

  assert.equal((await pending).value.requestId, "request-first");
  assert.equal(controlReads, 0);
  assert.equal((await records.next()).value.requestId, "request-other");
  assert.equal(controlReads, 0);

  const control = (await records.next()).value;

  assert.equal(control.type, "control_failure_diagnostics");
  assert.equal(control.stage, "after_original_attempts");
  assert.equal(control.status, "captured");
  assert.equal(control.activityStatus, "not_requested");
  assert.equal(control.control.ready, true);
  assert.equal(controlReads, 1);
  assert.deepEqual(order, [
    "worker-1-started",
    "worker-1-settled",
    "worker-2-started",
    "worker-2-settled",
    "control",
  ]);
  assert.equal((await records.next()).done, true);
});

test("concurrent settled finalizers leave both delayed worker reads with one owner", async () => {
  const observer = new AttemptFailureObservations(true);
  const primaryEntered = Promise.withResolvers();
  const complementaryEntered = Promise.withResolvers();
  const primaryResult = Promise.withResolvers();
  const complementaryResult = Promise.withResolvers();
  const order = [];
  let controlReads = 0;

  await observer.capture(comparisonFailure("warmup", "failed", "request-first", 10, 1), async () =>
    raw("request-first"),
  );
  await observer.capture(comparisonFailure("warmup", "partial", "request-other", 20, 2), async () =>
    raw("request-other"),
  );

  const readWorker = async (worker) => {
    order.push(`worker-${worker}-started`);

    if (worker === 1) {
      primaryEntered.resolve();
      await primaryResult.promise;
    } else {
      complementaryEntered.resolve();
      await complementaryResult.promise;
    }

    order.push(`worker-${worker}-settled`);

    return raw(worker === 1 ? "request-first" : "request-other");
  };
  const readControl = async () => {
    controlReads++;
    order.push("control");

    return cachedControl();
  };
  const owner = Array.fromAsync(observer.captureAfterAttempts(readWorker, readControl));

  await primaryEntered.promise;

  const peer = Array.fromAsync(observer.captureAfterAttempts(readWorker, readControl));

  try {
    const next = await Promise.race([
      peer.then(() => "peer_finished"),
      complementaryEntered.promise.then(() => "worker_reads_split"),
    ]);

    assert.equal(next, "peer_finished");
    assert.equal(controlReads, 0);
    assert.deepEqual(order, ["worker-1-started"]);

    primaryResult.resolve();
    await complementaryEntered.promise;
    assert.equal(controlReads, 0);

    complementaryResult.resolve();

    const records = await owner;

    assert.deepEqual(await peer, []);
    assert.equal(records.length, 3);
    assert.equal(records[2].status, "captured");
    assert.equal(controlReads, 1);
    assert.deepEqual(order, [
      "worker-1-started",
      "worker-1-settled",
      "worker-2-started",
      "worker-2-settled",
      "control",
    ]);
  } finally {
    primaryResult.resolve();
    complementaryResult.resolve();
    await Promise.all([owner, peer]);
  }
});

test("concurrent settled finalizers claim exactly one coordinator read before awaiting it", async () => {
  const observer = new AttemptFailureObservations(true);
  const controlEntered = Promise.withResolvers();
  const controlResult = Promise.withResolvers();
  let reads = 0;

  await observer.capture(comparisonFailure("warmup", "failed", "request-first", 10, 1), async () =>
    raw("request-first"),
  );
  await observer.capture(comparisonFailure("warmup", "partial", "request-other", 20, 2), async () =>
    raw("request-other"),
  );

  const readControl = async () => {
    reads++;
    controlEntered.resolve();

    return await controlResult.promise;
  };
  const readWorker = async (worker) => raw(worker === 1 ? "request-first" : "request-other");
  const first = Array.fromAsync(observer.captureAfterAttempts(readWorker, readControl));
  const second = Array.fromAsync(observer.captureAfterAttempts(readWorker, readControl));

  await controlEntered.promise;
  assert.equal(reads, 1);
  controlResult.resolve(cachedControl());

  const records = (await Promise.all([first, second])).flat();

  assert.equal(records.filter((record) => record.type === "control_failure_diagnostics").length, 1);
  assert.equal(records.filter((record) => record.type === "attempt_failure_diagnostics").length, 2);
  assert.deepEqual(
    await Array.fromAsync(
      observer.captureAfterAttempts(
        () => assert.fail("Repeated worker read"),
        () => assert.fail("Repeated coordinator read"),
      ),
    ),
    [],
  );
});

for (const status of ["capture_failed", "validation_failed"]) {
  test(`settled coordinator ${status} stays sanitized and never retries`, async () => {
    const observer = new AttemptFailureObservations(false);
    let reads = 0;

    await observer.capture(input(), async () => raw());

    const records = await Array.fromAsync(
      observer.captureAfterAttempts(
        async () => raw(),
        async () => {
          reads++;

          if (status === "capture_failed") {
            throw new Error("SECRET_CONTROL_ERROR");
          }

          return { ...cachedControl(), privateBody: "SECRET_CONTROL_BODY" };
        },
      ),
    );
    const control = records.find((record) => record.type === "control_failure_diagnostics");

    assert.equal(control.status, status);
    assert.equal(control.control, null);
    assert.equal(control.activityStatus, "not_requested");
    assert.equal(reads, 1);
    assert.doesNotMatch(JSON.stringify(records), /SECRET_CONTROL/u);
    assert.deepEqual(
      await Array.fromAsync(
        observer.captureAfterAttempts(
          () => assert.fail("Repeated worker read"),
          () => assert.fail("Failed coordinator capture must not retry"),
        ),
      ),
      [],
    );
  });
}

test("early return from settled diagnostics starts no coordinator read or detached promise", async () => {
  const observer = new AttemptFailureObservations(false);
  let reads = 0;

  await observer.capture(input(), async () => raw());

  const records = observer.captureAfterAttempts(
    async () => raw(),
    async () => {
      reads++;

      return cachedControl();
    },
  );

  assert.equal((await records.next()).value.type, "attempt_failure_diagnostics");
  await records.return();
  assert.equal(reads, 0);
});

test("an abandoned finalization owner cannot transfer remaining reads to another iterator", async () => {
  const observer = new AttemptFailureObservations(true);

  await observer.capture(comparisonFailure("warmup", "failed", "request-first", 10, 1), async () =>
    raw("request-first"),
  );
  await observer.capture(comparisonFailure("warmup", "partial", "request-other", 20, 2), async () =>
    raw("request-other"),
  );

  const owner = observer.captureAfterAttempts(
    async (worker) => {
      assert.equal(worker, 1);

      return raw("request-first");
    },
    () => assert.fail("An abandoned owner must not start coordinator I/O"),
  );

  assert.equal((await owner.next()).value.requestId, "request-first");
  await owner.return();

  assert.deepEqual(
    await Array.fromAsync(
      observer.captureAfterAttempts(
        () => assert.fail("Finalization ownership must not transfer after early return"),
        () => assert.fail("Finalization ownership must not transfer coordinator I/O"),
      ),
    ),
    [],
  );
});

function groupAdmissionRejection(requestId = "request-root", phase = "source_queue") {
  return {
    requestId,
    operationId: `${requestId}:reviews:7`,
    kind: "group",
    phase,
    outcome: "rejected",
    reason: "overloaded",
    elapsedMs: 100,
    amount: 0,
  };
}

function preparation(requestId = "request-root", sequence = "4") {
  return {
    requestId,
    operationId: `${requestId}:authorization:${sequence}`,
    kind: "authorization",
    sourceId: "data",
    phases: [
      {
        phase: "source_queue",
        outcome: "success",
        reason: "none",
        elapsedMs: 1,
        amount: 0,
      },
      {
        phase: "source_intent_ack",
        outcome: "success",
        reason: "none",
        elapsedMs: 12,
        amount: 0,
      },
      {
        phase: "source_dispatch",
        outcome: "observed",
        reason: "none",
        elapsedMs: 0,
        amount: 1,
      },
    ],
    logical: { outcome: "failed", elapsedMs: 195 },
    physical: null,
  };
}

function postgresPreparation(requestId = "request-root", sequence = "4") {
  return {
    version: 1,
    requestId,
    operationId: `${requestId}:authorization:${sequence}`,
    kind: "authorization",
    adapterStartedAtMs: 1000,
    initialRemainingMs: 200,
    sessionCacheHit: false,
    poolCheckoutStartMs: 0,
    poolCheckoutEndMs: 40,
    metadataEndMs: 60,
    acquiredAckEndMs: null,
    beginEndMs: null,
    tenantScopeEndMs: null,
    businessDispatchMs: null,
    businessEndMs: null,
    rollbackEndMs: null,
    logicalStopMs: 195,
    failureMs: null,
    physicalFinishedMs: null,
    retainedBecause: "deadline",
    stage: "acquired_ack",
    stageAtStop: "acquired_ack",
    failureStage: null,
    physicalState: "pending",
    timingUnavailable: false,
  };
}

test("failure snapshot preserves correlated phases, spans and facade-versus-adapter ownership facts only", async () => {
  const snapshot = raw();
  snapshot.telemetry.recentPhases.push({
    ...snapshot.telemetry.recentPhases[0],
    requestId: "other",
    operationId: "other:delivery:5",
  });
  snapshot.telemetry.recentSourceSpans.push({
    ...snapshot.telemetry.recentSourceSpans[0],
    requestId: "other",
    operationId: "other:delivery:5",
  });
  const original = input();
  const before = structuredClone(original);
  const record = await new FirstAttemptFailureObservation().capture(original, async () => snapshot);
  assert.equal(record.status, "captured");
  assert.equal(record.requestId, original.result.rootRequestId);
  assert.equal(record.workerIndex, original.attempt.worker);
  assert.equal(record.generation, original.generation);
  assert.equal(record.recentPhases.length, 1);
  assert.equal(record.recentSourceSpans.length, 1);
  assert.equal(record.resources.sources.find((source) => source.id === "delivery").active, 1);
  assert.equal(record.resources.delivery.active, 0);
  assert.equal(record.resources.postgres.active, 0);
  assert.doesNotMatch(JSON.stringify(record), /SECRET|credential|businessByKind|ignoredSecret/u);
  assert.deepEqual(original, before);
});

test("an early source rejection survives empty success rings in both failure reads", async () => {
  for (const phase of ["source_queue", "source_intent_ack"]) {
    const observer = new FirstAttemptFailureObservation();
    const value = raw();
    value.telemetry.recentPhases = [];
    value.telemetry.recentSourceSpans = [];
    value.telemetry.firstGroupAdmissionRejection = groupAdmissionRejection("request-root", phase);

    const first = await observer.capture(input(), async () => value);
    const settled = await observer.captureAfterAttempts(async () => value);

    assert.equal(first.status, "captured");
    assert.equal(first.recentPhases.length, 0);
    assert.equal(first.recentSourceSpans.length, 0);
    assert.deepEqual(first.workerFirstGroupAdmissionRejection, {
      scope: "worker",
      correlation: "same_request",
      record: value.telemetry.firstGroupAdmissionRejection,
    });
    assert.deepEqual(
      settled.workerFirstGroupAdmissionRejection,
      first.workerFirstGroupAdmissionRejection,
    );
    assert.notEqual(
      first.workerFirstGroupAdmissionRejection.record,
      value.telemetry.firstGroupAdmissionRejection,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 65536);
  }
});

test("an earlier worker rejection is explicitly distinct from the current request", async () => {
  const observer = new FirstAttemptFailureObservation();
  const value = raw();
  value.telemetry.recentPhases = [];
  value.telemetry.recentSourceSpans = [];
  value.telemetry.firstGroupAdmissionRejection = groupAdmissionRejection("earlier-request");

  const result = await observer.capture(input(), async () => value);

  assert.equal(result.status, "no_correlated_records");
  assert.equal(result.workerFirstGroupAdmissionRejection.scope, "worker");
  assert.equal(result.workerFirstGroupAdmissionRejection.correlation, "different_request");
  assert.equal(result.workerFirstGroupAdmissionRejection.record.requestId, "earlier-request");
  assert.equal(result.workerFirstGroupAdmissionRejection.record.phase, "source_queue");
});

test("retained admission rejection validation excludes corrupt, secret and accessor fields", async () => {
  for (const change of [
    { operationId: null },
    { operationId: "different-request:reviews:7" },
    { operationId: "request-root:reviews:7:extra" },
    { kind: "root" },
    { phase: "source_settle_ack" },
    { outcome: "success" },
    { reason: "deadline" },
    { elapsedMs: Number.NaN },
    { credential: "SECRET_VALUE" },
  ]) {
    const observer = new FirstAttemptFailureObservation();
    const value = raw();
    value.telemetry.firstGroupAdmissionRejection = { ...groupAdmissionRejection(), ...change };

    const result = await observer.capture(input(), async () => value);

    assert.equal(result.status, "validation_failed");
    assert.equal(result.workerFirstGroupAdmissionRejection, null);
    assert.doesNotMatch(JSON.stringify(result), /SECRET_VALUE/u);
  }

  const value = raw();
  const rejection = groupAdmissionRejection();
  let getterCalls = 0;
  Object.defineProperty(rejection, "requestId", {
    enumerable: true,
    get() {
      getterCalls++;
      return "request-root";
    },
  });
  value.telemetry.firstGroupAdmissionRejection = rejection;
  const observer = new FirstAttemptFailureObservation();
  const result = await observer.capture(input(), async () => value);

  assert.equal(result.status, "validation_failed");
  assert.equal(result.workerFirstGroupAdmissionRejection, null);
  assert.equal(getterCalls, 0);
});

test("missing producer evidence is explicit validation failure rather than invented absence", async () => {
  const observer = new FirstAttemptFailureObservation();
  const value = raw();
  delete value.telemetry.firstGroupAdmissionRejection;

  const result = await observer.capture(input(), async () => value);

  assert.equal(result.status, "validation_failed");
  assert.equal(result.workerFirstGroupAdmissionRejection, null);
});

test("both control witness plans preserve first and settled failure diagnostics", async () => {
  for (const seconds of [120, 600]) {
    const plan = campaign("control-witness", seconds)[0];
    assert.ok(plan);

    const observer = new FirstAttemptFailureObservation();
    let reads = 0;
    const read = async () => {
      reads++;
      return raw();
    };
    const first = await observer.capture(
      input({
        window: plan.id,
        attempt: { ...attemptAt(plan, 0), cancellationIntent: false },
      }),
      read,
    );
    const settled = await observer.captureAfterAttempts(read);

    assert.equal(first.status, "captured");
    assert.equal(first.window, plan.id);
    assert.equal(first.stage, "first_failure");
    assert.equal(settled.status, "captured");
    assert.equal(settled.window, plan.id);
    assert.equal(settled.stage, "after_original_attempts");
    assert.equal(reads, 2);
    assert.equal(await observer.captureAfterAttempts(read), null);
    assert.equal(reads, 2);
  }
});

test("unknown diagnostic windows fail closed before reading worker telemetry", async () => {
  for (const window of ["control-witness-601s", "control-witness-600s-extra", "unknown"]) {
    const observer = new FirstAttemptFailureObservation();
    let reads = 0;

    await assert.rejects(
      observer.capture(input({ window }), async () => {
        reads++;
        return raw();
      }),
    );

    assert.equal(reads, 0);
    assert.equal(await observer.captureAfterAttempts(async () => raw()), null);
  }
});

test("one campaign claims the first failure synchronously before concurrent attempts or later windows", async () => {
  const observer = new FirstAttemptFailureObservation();
  let finish;
  let calls = 0;
  const pending = observer.capture(input(), () => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  assert.equal(
    await observer.capture(input({ window: "warmup" }), async () => {
      calls++;
      return raw();
    }),
    null,
  );
  assert.equal(calls, 1);
  finish(raw());
  assert.equal((await pending).status, "captured");
  assert.equal(
    await observer.capture(input(), async () => {
      calls++;
      return raw();
    }),
    null,
  );
  assert.equal(calls, 1);
});

test("successful, expected cancellation and stress admission outcomes perform no diagnostic I/O or claim", async () => {
  const observer = new FirstAttemptFailureObservation();
  const base = input();
  let calls = 0;
  const read = async () => {
    calls++;
    return raw();
  };
  for (const value of [
    input({ result: { ...base.result, outcome: "full", errorCells: 0 } }),
    input({
      attempt: { ...base.attempt, cancellationIntent: true },
      result: { ...base.result, outcome: "cancelled", cancellationFired: true },
    }),
    input({ stress: true, result: { ...base.result, outcome: "rejected" } }),
    input({
      stress: true,
      result: { ...base.result, errorCells: 0, skippedCells: 18, overloadSkippedCells: 18 },
    }),
  ]) {
    assert.equal(await observer.capture(value, read), null);
  }
  assert.equal(calls, 0);
  assert.equal((await observer.capture(base, read)).status, "captured");
  assert.equal(calls, 1);
});

test("capture failure emits a fixed status without error messages and never retries", async () => {
  const observer = new FirstAttemptFailureObservation();
  const original = input();
  let calls = 0;
  const record = await observer.capture(original, async () => {
    calls++;
    throw new Error("SECRET_NETWORK_BODY");
  });
  assert.equal(record.status, "capture_failed");
  assert.equal(original.result.outcome, "partial");
  assert.equal(original.result.errorCells, 18);
  assert.doesNotMatch(JSON.stringify(record), /SECRET|message|stack/u);
  assert.equal(
    await observer.capture(original, async () => {
      calls++;
      return raw();
    }),
    null,
  );
  assert.equal(calls, 1);
});

test("snapshot validation rejects overfull rings, unknown fields, arbitrary labels and malformed resource facts", async () => {
  for (const corrupt of [
    (value) => {
      value.telemetry.recentPhases = Array.from(
        { length: 33 },
        () => value.telemetry.recentPhases[0],
      );
    },
    (value) => {
      value.telemetry.recentSourceSpans = Array.from(
        { length: 33 },
        () => value.telemetry.recentSourceSpans[0],
      );
    },
    (value) => {
      value.telemetry.recentPhases[0].reason = "SECRET_REASON";
    },
    (value) => {
      value.telemetry.recentPhases[0].message = "SECRET_MESSAGE";
    },
    (value) => {
      value.telemetry.recentSourceSpans[0].sourceId = "SECRET_SOURCE";
    },
    (value) => {
      value.telemetry.recentSourceSpans[0].operationId = "foreign:delivery:4";
    },
    (value) => {
      value.telemetry.recentSourceSpans[0].operationId = "request-root:SECRET_TASK:4";
    },
    (value) => {
      value.resources.delivery.active = -1;
    },
    (value) => {
      value.resources.postgres.active = "SECRET_COUNT";
    },
    (value) => {
      value.resources.sources[0].id = "SECRET_SOURCE";
    },
    (value) => {
      value.resources.sources = Array.from({ length: 17 }, () => value.resources.sources[0]);
    },
  ]) {
    const value = raw();
    corrupt(value);
    const record = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    assert.equal(record.status, "validation_failed");
    assert.deepEqual(record.recentPhases, []);
    assert.deepEqual(record.recentSourceSpans, []);
    assert.equal("resources" in record, false);
    assert.doesNotMatch(JSON.stringify(record), /SECRET/u);
  }
});

test("snapshot validation never invokes accessors in telemetry or resource trees", async () => {
  for (const target of [
    (value) => value.telemetry,
    (value) => value.telemetry.recentPhases[0],
    (value) => value.resources.delivery,
    (value) => value.resources.sources[0],
  ]) {
    const value = raw();
    let reads = 0;
    Object.defineProperty(target(value), "secretGetter", {
      enumerable: true,
      get() {
        reads++;
        throw new Error("SECRET_GETTER");
      },
    });
    const record = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    assert.equal(record.status, "validation_failed");
    assert.equal(reads, 0);
  }
});

test("D correlates both actual boundaries and reports ring eviction or unavailable public identity explicitly", async () => {
  const base = input();
  const d = input({
    result: {
      ...base.result,
      requestIds: ["request-root", "request-enrichment"],
      httpBoundaries: 2,
    },
  });
  const record = await new FirstAttemptFailureObservation().capture(d, async () =>
    raw("request-enrichment"),
  );
  assert.equal(record.status, "captured");
  assert.equal(record.recentSourceSpans[0].requestId, "request-enrichment");
  const unrelated = await new FirstAttemptFailureObservation().capture(input(), async () =>
    raw("other"),
  );
  assert.equal(unrelated.status, "no_correlated_records");
  assert.deepEqual(unrelated.recentPhases, []);
  const unavailable = await new FirstAttemptFailureObservation().capture(
    input({ result: { ...base.result, rootRequestId: null, requestIds: [] } }),
    async () => {
      assert.fail("An unavailable public identity cannot be correlated");
    },
  );
  assert.equal(unavailable.status, "request_id_unavailable");
});

test("a validated response header correlates preparation failure before a root snapshot exists", async () => {
  const base = input();
  const original = input({
    result: {
      ...base.result,
      outcome: "invalid",
      rootRequestId: null,
      requestIds: ["header-only"],
    },
  });
  const before = structuredClone(original);
  let reads = 0;
  const record = await new FirstAttemptFailureObservation().capture(original, async () => {
    reads++;
    const value = raw("header-only");
    value.telemetry.recentPhases[0].kind = "authorization";
    value.telemetry.recentPhases[0].phase = "source_intent_ack";
    value.telemetry.recentPhases[0].operationId = "header-only:authorization:4";
    value.telemetry.recentSourceSpans[0].operationId = "header-only:authorization:4";
    value.telemetry.recentSourceSpans[0].kind = "authorization";
    value.telemetry.recentSourceSpans[0].sourceId = "data";
    return value;
  });
  assert.equal(reads, 1);
  assert.equal(record.status, "captured");
  assert.equal(record.requestId, null, "No nonexistent root identity is invented");
  assert.deepEqual(record.requestIds, ["header-only"]);
  assert.equal(record.recentPhases[0].requestId, "header-only");
  assert.equal(record.recentSourceSpans[0].requestId, "header-only");
  assert.doesNotMatch(JSON.stringify(record), /SECRET|credential|businessByKind|ignoredSecret/u);
  assert.deepEqual(original, before);
});

test("maximum allowed telemetry rings and numeric source facts fit the unchanged 65536 byte record cap", async () => {
  const id = "r".repeat(64);
  const value = raw(id, "9".repeat(180));
  value.telemetry.recentPhases = Array.from({ length: 32 }, () => value.telemetry.recentPhases[0]);
  value.telemetry.recentSourceSpans = Array.from(
    { length: 32 },
    () => value.telemetry.recentSourceSpans[0],
  );
  value.resources.sources = Array.from({ length: 16 }, () => ({
    id: "delivery",
    active: Number.MAX_SAFE_INTEGER,
    queued: Number.MAX_SAFE_INTEGER,
    debt: Number.MAX_SAFE_INTEGER,
  }));
  const base = input();
  const record = await new FirstAttemptFailureObservation().capture(
    input({ result: { ...base.result, rootRequestId: id, requestIds: [id] } }),
    async () => value,
  );
  assert.equal(record.status, "captured");
  assert.equal(record.recentPhases.length, 32);
  assert.equal(record.recentSourceSpans.length, 32);
  assert.equal(record.resources.sources.length, 16);
  assert.ok(Buffer.byteLength(JSON.stringify(record) + "\n") <= 65536);
});

test("retained preparation facts survive empty global rings and complete in one later owned read", async () => {
  const observer = new FirstAttemptFailureObservation();
  const first = raw();
  first.telemetry.recentPhases = [];
  first.telemetry.recentSourceSpans = [];
  first.telemetry.preparationDiagnostics.records = [preparation()];
  first.telemetry.preparationDiagnostics.pending = 1;
  const firstBefore = structuredClone(first);
  const captured = await observer.capture(input(), async () => first);
  assert.equal(captured.status, "captured");
  assert.equal(captured.stage, "first_failure");
  assert.equal(captured.preparationDiagnostics.telemetry.records[0].physical, null);
  assert.deepEqual(first, firstBefore);

  const settled = structuredClone(first);
  settled.telemetry.preparationDiagnostics.pending = 0;
  const retained = settled.telemetry.preparationDiagnostics.records[0];
  retained.phases.push({
    phase: "source_acquired_ack",
    outcome: "success",
    reason: "none",
    elapsedMs: 4,
    amount: 0,
  });
  retained.phases.push({
    phase: "source_settle_ack",
    outcome: "success",
    reason: "none",
    elapsedMs: 3,
    amount: 0,
  });
  retained.physical = { outcome: "settled", elapsedMs: 450 };
  let calls = 0;
  const final = await observer.captureAfterAttempts(async (workerIndex) => {
    calls++;
    assert.equal(workerIndex, input().attempt.worker);
    return settled;
  });
  assert.equal(final.stage, "after_original_attempts");
  assert.equal(final.status, "captured");
  assert.deepEqual(final.requestIds, captured.requestIds);
  assert.equal(final.preparationDiagnostics.telemetry.records[0].physical.elapsedMs, 450);
  assert.equal(captured.preparationDiagnostics.telemetry.records[0].physical, null);
  assert.equal(
    await observer.captureAfterAttempts(async () => {
      calls++;
      return settled;
    }),
    null,
  );
  assert.equal(calls, 1);
});

test("later preparation capture performs no I/O without a first unexpected attempt", async () => {
  const observer = new FirstAttemptFailureObservation();
  let calls = 0;
  assert.equal(
    await observer.captureAfterAttempts(async () => {
      calls++;
      return raw();
    }),
    null,
  );
  assert.equal(calls, 0);
});

test("one later failure read is synchronously claimed and its failure never retries", async () => {
  const observer = new FirstAttemptFailureObservation();
  await observer.capture(input(), async () => raw());
  let finish;
  let calls = 0;
  const pending = observer.captureAfterAttempts(() => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  assert.equal(
    await observer.captureAfterAttempts(async () => {
      calls++;
      return raw();
    }),
    null,
  );
  finish(raw());
  assert.equal((await pending).status, "captured");
  assert.equal(calls, 1);

  const failing = new FirstAttemptFailureObservation();
  await failing.capture(input(), async () => raw());
  const failure = await failing.captureAfterAttempts(async () => {
    throw new Error("SECRET_LATE_CAPTURE_FAILURE");
  });
  assert.equal(failure.status, "capture_failed");
  assert.doesNotMatch(JSON.stringify(failure), /SECRET|message|stack/u);
  assert.equal(await failing.captureAfterAttempts(async () => raw()), null);
});

test("preparation capture validates new producer fields and rejects corrupt or foreign facts", async () => {
  for (const corrupt of [
    (value) => {
      delete value.telemetry.preparationDiagnostics;
    },
    (value) => {
      delete value.resources.postgres.preparationDiagnostics;
    },
    (value) => {
      value.telemetry.preparationDiagnostics.records = Array.from({ length: 7 }, () =>
        preparation(),
      );
    },
    (value) => {
      value.telemetry.preparationDiagnostics.records = [
        { ...preparation(), sourceId: "SECRET_FOREIGN_SOURCE" },
      ];
    },
    (value) => {
      value.telemetry.preparationDiagnostics.records = [
        { ...preparation(), operationId: "foreign:authorization:4" },
      ];
    },
    (value) => {
      value.telemetry.preparationDiagnostics.records = [
        { ...preparation(), password: "SECRET_CREDENTIAL" },
      ];
    },
    (value) => {
      value.telemetry.preparationDiagnostics.records = [preparation()];
      value.telemetry.preparationDiagnostics.records[0].phases[0].kind = "authorization";
    },
    (value) => {
      value.resources.postgres.preparationDiagnostics = Array.from({ length: 7 }, () => ({}));
    },
  ]) {
    const value = raw();
    corrupt(value);
    const captured = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    assert.equal(captured.status, "validation_failed");
    assert.doesNotMatch(JSON.stringify(captured), /SECRET|credential|password/u);
  }
});

test("preparation capture does not invoke accessors nested in retained phase records", async () => {
  const value = raw();
  const retained = preparation();
  let accessed = false;
  Object.defineProperty(retained.phases[0], "elapsedMs", {
    enumerable: true,
    get() {
      accessed = true;
      throw new Error("SECRET_ACCESSOR");
    },
  });
  value.telemetry.preparationDiagnostics.records = [retained];
  const captured = await new FirstAttemptFailureObservation().capture(input(), async () => value);
  assert.equal(captured.status, "validation_failed");
  assert.equal(accessed, false);
  assert.doesNotMatch(JSON.stringify(captured), /SECRET|accessor/u);
});

test("PostgreSQL preparation capture keeps a late positively settled pre-SQL failure distinct from debt", async () => {
  const observer = new FirstAttemptFailureObservation();
  const value = raw();
  value.telemetry.recentPhases = [];
  value.telemetry.recentSourceSpans = [];
  value.resources.postgres.preparationDiagnostics = [postgresPreparation()];
  const first = await observer.capture(input(), async () => value);
  assert.equal(first.status, "captured");
  assert.equal(first.preparationDiagnostics.postgres[0].physicalState, "pending");
  assert.equal(first.preparationDiagnostics.postgres[0].stageAtStop, "acquired_ack");
  assert.equal(first.preparationDiagnostics.postgres[0].businessDispatchMs, null);

  const finalValue = structuredClone(value);
  const diagnostic = finalValue.resources.postgres.preparationDiagnostics[0];
  Object.assign(diagnostic, {
    acquiredAckEndMs: 230,
    failureMs: 230,
    rollbackEndMs: 300,
    physicalFinishedMs: 320,
    stage: "finished",
    failureStage: "acquired_ack",
    physicalState: "settled",
  });
  const final = await observer.captureAfterAttempts(async () => finalValue);
  assert.equal(final.status, "captured");
  assert.equal(final.preparationDiagnostics.postgres[0].physicalState, "settled");
  assert.equal(final.preparationDiagnostics.postgres[0].businessDispatchMs, null);
  assert.equal(final.resources.postgres.debt, 0);
  assert.equal(first.preparationDiagnostics.postgres[0].physicalState, "pending");
});

test("failure observation preserves strictly validated process CPU without treating it as query CPU", async () => {
  const value = raw();
  const cpu = {
    scope: "process_all_threads",
    poolCheckoutStartUs: 1000,
    poolCheckoutEndUs: 2000,
    acquiredAckEndUs: null,
    logicalStopUs: 3000,
    failureUs: null,
    physicalFinishedUs: null,
    unavailable: false,
  };
  value.resources.postgres.preparationDiagnostics = [{ ...postgresPreparation(), cpu }];

  const captured = await new FirstAttemptFailureObservation().capture(input(), async () => value);
  assert.equal(captured.status, "captured");
  assert.deepEqual(captured.preparationDiagnostics.postgres[0].cpu, cpu);

  value.resources.postgres.preparationDiagnostics[0].cpu.rawError = "PRIVATE";
  const invalid = await new FirstAttemptFailureObservation().capture(input(), async () => value);
  assert.equal(invalid.status, "validation_failed");
});

test("PostgreSQL preparation records reject duplicate originals, foreign correlation and private fields", async () => {
  for (const records of [
    [postgresPreparation(), postgresPreparation()],
    [{ ...postgresPreparation(), operationId: "foreign:authorization:4" }],
    [{ ...postgresPreparation(), sql: "SECRET_SQL" }],
    [{ ...postgresPreparation(), poolCheckoutEndMs: 10, metadataEndMs: 5 }],
  ]) {
    const value = raw();
    value.resources.postgres.preparationDiagnostics = records;
    const result = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    assert.equal(result.status, "validation_failed");
    assert.doesNotMatch(JSON.stringify(result), /SECRET|sql/u);
  }
});

test("maximum rings and six retained preparation bundles fit the unchanged complete record limit", async () => {
  const id = "r".repeat(64);
  const sequence = "9".repeat(176);
  const value = raw(id, sequence);
  const rejection = groupAdmissionRejection(id);
  const operationPrefix = `${id}:reviews:`;
  rejection.operationId = operationPrefix + "9".repeat(256 - operationPrefix.length);
  rejection.elapsedMs = 86400000;
  value.telemetry.firstGroupAdmissionRejection = rejection;
  value.telemetry.recentPhases = Array.from({ length: 32 }, () => value.telemetry.recentPhases[0]);
  value.telemetry.recentSourceSpans = Array.from(
    { length: 32 },
    () => value.telemetry.recentSourceSpans[0],
  );
  for (let index = 0; index < 6; index++) {
    const uniqueSequence = `${index + 1}${sequence.slice(1)}`;
    const retained = preparation(id, uniqueSequence);
    retained.phases.push(
      {
        phase: "source_acquired_ack",
        outcome: "success",
        reason: "none",
        elapsedMs: 100,
        amount: 0,
      },
      {
        phase: "source_settle_ack",
        outcome: "success",
        reason: "none",
        elapsedMs: 50,
        amount: 0,
      },
    );
    retained.physical = { outcome: "settled", elapsedMs: 1000 };
    value.telemetry.preparationDiagnostics.records.push(retained);
    value.resources.postgres.preparationDiagnostics.push({
      ...postgresPreparation(id, uniqueSequence),
      cpu: {
        scope: "process_all_threads",
        poolCheckoutStartUs: 0,
        poolCheckoutEndUs: 1000,
        acquiredAckEndUs: null,
        logicalStopUs: 2000,
        failureUs: null,
        physicalFinishedUs: null,
        unavailable: false,
      },
    });
  }
  const original = input();
  const result = await new FirstAttemptFailureObservation().capture(
    input({ result: { ...original.result, rootRequestId: id, requestIds: [id] } }),
    async () => value,
  );
  assert.equal(result.status, "captured");
  assert.equal(result.recentPhases.length, 32);
  assert.equal(result.recentSourceSpans.length, 32);
  assert.equal(result.preparationDiagnostics.telemetry.records.length, 6);
  assert.equal(result.preparationDiagnostics.postgres.length, 6);
  assert.deepEqual(result.workerFirstGroupAdmissionRejection, {
    scope: "worker",
    correlation: "same_request",
    record: rejection,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(result) + "\n") <= 65536);
});

function authorityIntent(requestId = "request-root", sequence = "1") {
  return {
    requestId,
    operationId: `${requestId}:authorization:${sequence}`,
    requestKind: "authorization",
    command: "begin_registered",
    outcome: "success",
    queueMs: 90,
    rpcMs: 18,
    lookupMs: null,
    totalMs: 108,
    timingUnavailable: false,
  };
}

test("failed preparation captures successful intent queue/RPC timing without unrelated request data", async () => {
  const value = raw();
  value.resources.authorityIntentTimings = {
    records: [authorityIntent(), authorityIntent("other")],
    omitted: 9,
  };
  const result = await new FirstAttemptFailureObservation().capture(input(), async () => value);
  assert.equal(result.status, "captured");
  assert.deepEqual(result.preparationDiagnostics.authority, {
    records: [authorityIntent()],
    omitted: 9,
  });
  value.resources.authorityIntentTimings.records[0].queueMs = 1;
  assert.equal(result.preparationDiagnostics.authority.records[0].queueMs, 90);
  assert.doesNotMatch(JSON.stringify(result.preparationDiagnostics.authority), /other|SECRET/u);
});

test("intent evidence rejects secret fields, impossible intervals and an oversized or accessor-backed ring", async () => {
  for (const records of [
    [{ ...authorityIntent(), token: "SECRET" }],
    [{ ...authorityIntent(), totalMs: 1 }],
    Array.from({ length: 33 }, (_, index) => authorityIntent("request-root", String(index + 1))),
  ]) {
    const value = raw();
    value.resources.authorityIntentTimings = { records, omitted: 0 };
    const result = await new FirstAttemptFailureObservation().capture(input(), async () => value);
    assert.equal(result.status, "validation_failed");
    assert.doesNotMatch(JSON.stringify(result), /SECRET/u);
  }
  const value = raw();
  Object.defineProperty(value.resources, "authorityIntentTimings", {
    enumerable: true,
    get() {
      throw new Error("SECRET_GETTER");
    },
  });
  const invalid = await new FirstAttemptFailureObservation().capture(input(), async () => value);
  assert.equal(invalid.status, "validation_failed");
});

test("a maximum correlated intent ring fits the existing failure record byte bound", async () => {
  const value = raw();
  value.resources.authorityIntentTimings = {
    records: Array.from({ length: 32 }, (_, index) =>
      authorityIntent("request-root", String(index + 1)),
    ),
    omitted: Number.MAX_SAFE_INTEGER,
  };
  const result = await new FirstAttemptFailureObservation().capture(input(), async () => value);
  assert.equal(result.status, "captured");
  assert.equal(result.preparationDiagnostics.authority.records.length, 32);
  assert.ok(Buffer.byteLength(JSON.stringify(result) + "\n") <= 65536);
});
