import { referenceBrowser } from "../../scripts/qualification/reference-browser-contract.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Cohorts } from "../../tests/pro/performance/cohorts.ts";
import { RootObservations } from "../../tests/pro/performance/observer.ts";
import { attemptAt, evidenceVersion } from "../../tests/pro/performance/model.ts";
import { scanPerformanceJournal } from "../../scripts/qualification/final-receipts.mjs";

const browserProfile = {
  type: "browser_profile",
  browserVersion: referenceBrowser.browserVersion,
  artifact: referenceBrowser,
  proxyProtocol: { browser: "h2", upstream: "http/1.1", maximumConcurrentStreams: 128 },
  measurement: "browser_dom_commit",
  tlsBypass: false,
};

const generations = [1, 2, 3].map((value) => `00000000-0000-4000-8000-00000000000${value}`);
const plan = {
  id: "synthetic-mixed",
  rate: 6,
  durationSeconds: 2,
  mix: "balanced",
  variant: "D",
  domain: "mixed",
  cancellation: false,
  measured: true,
};

function fixture(variant = "D") {
  const selectedPlan = { ...plan, variant };
  const cohorts = new Cohorts(12);
  const roots = new Map();
  const entries = Array.from({ length: 12 }, (_, index) => {
    const attempt = attemptAt(selectedPlan, index);
    const root = `root-${index}`;
    const second = `second-${index}`;
    const result = {
      evidenceVersion,
      rootRequestId: root,
      requestIds: variant === "D" ? [root, second] : [root],
      outcome: "full",
      firstMs: 10,
      fullMs: 600,
      elapsedMs: 601,
      cancellationFired: false,
      transportClose: "closed",
      httpBoundaries: variant === "D" ? 2 : 1,
      rows: 18,
      errorCells: 0,
      skippedCells: 0,
      overloadSkippedCells: 0,
    };
    cohorts.add(attempt, result);
    roots.set(root, { worker: attempt.worker, rootElapsedMs: 5 });
    if (variant === "D") {
      roots.set(second, { worker: attempt.worker, rootElapsedMs: null });
    }
    const tasks =
      attempt.domain === "catalog"
        ? ["reviews", "delivery"]
        : ["activity", "owners", "labels", "audit"];
    const operation = (id, task, sequence) => ({
      generation: generations[attempt.worker],
      operationId: `${id}:${task}:${sequence}`,
      sourceId: task === "delivery" ? "delivery" : "data",
      phase: "settled",
      acquired: true,
      unknownRemoteOutcomes: 0,
    });
    const operations = [
      operation(root, "authorization", 1),
      operation(root, "root", 2),
      ...(variant === "D" ? [operation(second, "authorization", 3)] : []),
      ...tasks.map((task, offset) => operation(variant === "D" ? second : root, task, offset + 4)),
    ];
    return { attempt, result, operations };
  });
  return { cohorts, roots, entries, plan: selectedPlan };
}

test("mixed-domain comparison joins root IDs and settled-intent attribution without per-domain CPU attribution", () => {
  const f = fixture();
  for (const entry of f.entries) {
    f.cohorts.attributeIntents(entry.attempt.index, entry.operations, generations);
  }
  f.cohorts.finish(f.roots);
  const [catalog, work] = f.cohorts.comparisons("D");
  assert.equal(catalog.domain, "catalog");
  assert.equal(catalog.attempts, 6);
  assert.equal(catalog.root.count, 6);
  assert.equal(catalog.rootCalls, 6);
  assert.equal(catalog.groupCalls, 6);
  assert.equal(catalog.deliveryCalls, 6);
  assert.equal(catalog.authorizationCalls, 12);
  assert.equal(catalog.httpBoundaries, 12);
  assert.equal(work.groupCalls, 24);
  assert.equal(work.deliveryCalls, 0);
  assert.equal("cpuMicrosecondsPerAttempt" in catalog, false);
  const pooled = new Cohorts();
  pooled.merge(f.cohorts);
  pooled.merge(f.cohorts);
  assert.equal(pooled.comparisons("D")[0].root.count, 12);
});

test("mixed-domain joins reject missing duplicate foreign roots and wrong workers or enrichment root timing", () => {
  for (const corrupt of [
    (f) => f.roots.delete("root-0"),
    (f) => f.roots.set("foreign-root", { worker: 0, rootElapsedMs: 5 }),
    (f) => f.roots.set("root-0", { worker: 2, rootElapsedMs: 5 }),
    (f) => f.roots.set("root-0", { worker: 0, rootElapsedMs: null }),
    (f) => f.roots.set("second-0", { worker: 0, rootElapsedMs: 5 }),
  ]) {
    const f = fixture();
    for (const entry of f.entries) {
      f.cohorts.attributeIntents(entry.attempt.index, entry.operations, generations);
    }
    corrupt(f);
    assert.throws(() => f.cohorts.finish(f.roots), /COMPARISON_/u);
  }
  const f = fixture();
  const first = f.entries[0];
  assert.throws(() => f.cohorts.add({ ...first.attempt, index: 12 }, first.result), /COMPARISON_/u);
});

test("comparison intent attribution requires full outcomes without cancellation, errors or skips", () => {
  const first = fixture().entries[0];
  for (const patch of [
    { outcome: "partial" },
    { cancellationFired: true },
    { errorCells: 1 },
    { skippedCells: 1 },
  ]) {
    assert.throws(
      () => new Cohorts(12).add(first.attempt, { ...first.result, ...patch }),
      /COMPARISON_REQUEST_ID_COVERAGE/u,
    );
  }
  assert.throws(
    () => new Cohorts(12).add({ ...first.attempt, cancellationIntent: true }, first.result),
    /COMPARISON_REQUEST_ID_COVERAGE/u,
  );
});

test("settled-intent witnesses reject missing extra duplicate foreign unsettled and unacquired operations", () => {
  for (const corrupt of [
    (rows) => rows.pop(),
    (rows) => rows.push({ ...rows[0], operationId: "foreign:root:77" }),
    (rows) => rows.push({ ...rows[0], operationId: rows[0].operationId.replace(":1", ":999") }),
    (rows) => {
      rows[0].generation = generations[2];
    },
    (rows) => {
      rows[0].phase = "running";
    },
    (rows) => {
      rows[0].acquired = false;
    },
    (rows) => {
      rows[0].unknownRemoteOutcomes = 1;
    },
    (rows) => {
      rows[0].sourceId = "delivery";
    },
    (rows) => {
      rows[0].operationId = rows[0].operationId.replace("authorization", "root");
    },
  ]) {
    const f = fixture();
    const rows = structuredClone(f.entries[0].operations);
    corrupt(rows);
    assert.throws(() => f.cohorts.attributeIntents(0, rows, generations));
  }
  const f = fixture();
  f.cohorts.attributeIntents(0, f.entries[0].operations, generations);
  assert.throws(
    () => f.cohorts.attributeIntents(0, f.entries[0].operations, generations),
    /COMPARISON_INTENT_WITNESS_ID/u,
  );
  assert.throws(() => new Cohorts(1801), /COMPARISON_JOIN_BOUND/u);
});

test("bounded terminal observations allow identical overlapping samples but reject duplicate or changed identities", () => {
  const empty = generations.map(() => ({ telemetry: { recentTerminals: [] } }));
  const values = structuredClone(empty);
  values[0].telemetry.recentTerminals.push({ requestId: "root-1", rootElapsedMs: 5 });
  const roots = new RootObservations(2);
  roots.seed(empty);
  roots.observe(values);
  roots.observe(values);
  roots.verify(1);
  assert.equal(roots.records.size, 1);
  const changed = structuredClone(values);
  changed[0].telemetry.recentTerminals[0].rootElapsedMs = 6;
  assert.throws(() => roots.observe(changed), /ROOT_OBSERVATION_CHANGED/u);
  values[0].telemetry.recentTerminals.push({ requestId: "root-1", rootElapsedMs: 5 });
  assert.throws(() => roots.observe(values), /ROOT_OBSERVATION_/u);
});

function rawComparison() {
  const f = fixture("B");
  for (const entry of f.entries) {
    f.cohorts.attributeIntents(entry.attempt.index, entry.operations, generations);
  }
  f.cohorts.finish(f.roots);
  const component = (role, user) => ({
    role,
    process: {
      memory: { rss: 8000000, heapUsed: 2000000 },
      cpu: { user, system: 0 },
    },
    store: {
      pool: {
        total: 1,
        idle: 1,
        queued: 0,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
      },
    },
  });
  const sample = (monotonicMs, completed) => ({
    type: "sample",
    monotonicMs,
    activity: [],
    workers: generations.map((generation, worker) => {
      const entries = f.entries.filter((entry) => entry.attempt.worker === worker);
      const calls = completed ? entries.flatMap((entry) => entry.operations) : [];
      const task = (operation) => operation.operationId.split(":")[1];
      return {
        generation,
        process: {
          memory: { rss: 8000000, heapUsed: 2000000 },
          cpu: { user: completed ? 100 : 0, system: 0 },
        },
        resources: {
          owned: 0,
          preparations: 0,
          executions: 0,
          memoryBytes: 0,
          quarantine: 0,
          physical: { active: 0, debt: 0 },
          sources: [{ active: 0, queued: 0, debt: 0 }],
          postgres: {
            active: 0,
            cancelActive: 0,
            debt: 0,
            pool: { total: 0, idle: 0, queued: 0 },
            probe: { total: 0, idle: 0, queued: 0 },
            businessByKind: {
              root: calls.filter((row) => task(row) === "root").length,
              authorization: calls.filter((row) => task(row) === "authorization").length,
              group: calls.filter(
                (row) => row.sourceId === "data" && !["root", "authorization"].includes(task(row)),
              ).length,
            },
          },
          delivery: {
            active: 0,
            businessRequests: calls.filter((row) => row.sourceId === "delivery").length,
            debt: 0,
            verified: true,
            capacityScope: "local_and_remote",
          },
        },
        telemetry: {
          recentTerminals: completed
            ? entries.map((entry) => ({ requestId: entry.result.rootRequestId, rootElapsedMs: 5 }))
            : [],
        },
      };
    }),
    components: {
      control: component("control", completed ? 100 : 0),
      provider: component("provider", completed ? 50 : 0),
    },
  });
  const heap = (phase) => ({
    type: "retained_heap",
    phase,
    values: generations.map((generation) => ({
      generation,
      heapUsedBytes: 1000000,
      garbageCollections: 2,
    })),
  });
  const summary = {
    type: "window_summary",
    id: plan.id,
    attempted: 12,
    offered: 12,
    dropped: 0,
    outcomes: { full: 12 },
    cancellationIntended: 0,
    cancellationFired: 0,
    maxSchedulingLagMs: 0,
    actualActiveSeconds: 2.125,
    comparison: {
      scope: "fixed-variant-balanced-domains",
      variant: "B",
      attempts: 12,
      cpuMicrosecondsPerAttempt: 400 / 12,
      rssPeakBytes: 8000000,
      domains: f.cohorts.comparisons("B"),
    },
    cpuMicroseconds: { workers: 300, control: 100, provider: 50 },
    cohorts: f.cohorts.summaries(),
  };
  const records = [
    {
      type: "worker_bindings",
      evidenceVersion,
      workers: generations.map((generation) => ({
        binding: {
          generation,
          artifactHash: "a".repeat(64),
          containerId: "b".repeat(64),
          runtimeId: "synthetic-runtime",
        },
      })),
    },
    {
      type: "dataset",
      rows: ["catalog", "work"].flatMap((domain) =>
        [1, 2, 3, 4].map((tenant) => ({ domain, tenant_id: `tenant-${tenant}`, count: 25000 })),
      ),
    },
    sample(1000, false),
    heap("baseline"),
    {
      type: "active_window_start",
      window: plan.id,
      monotonicMs: 1100,
      durationSeconds: 2,
      rate: 6,
      measured: true,
      cancellation: false,
    },
    sample(1200, false),
    ...f.entries.map((entry) => ({
      type: "attempt",
      window: plan.id,
      ...entry.attempt,
      ...entry.result,
    })),
    sample(2200, true),
    sample(3200, true),
    {
      type: "active_window_end",
      window: plan.id,
      monotonicMs: 3225,
      actualActiveSeconds: 2.125,
      offered: 12,
      attempted: 12,
      dropped: 0,
    },
    ...f.entries.map((entry) => ({
      type: "operation_intents",
      window: plan.id,
      index: entry.attempt.index,
      operations: entry.operations,
    })),
    summary,
    heap("final"),
    {
      type: "retired",
      proof: {
        operations: { unsettled: 0, unknown: 0 },
        provider: { unsettled: 0 },
        allocations: generations.map((id) => ({ id, state: "retired", units: 19 })),
      },
    },
  ];
  return { records, plan: f.plan };
}

// The runner writes its clean control preflight as the first journal record.
const controlPreflight = {
  type: "control_preflight",
  operations: { acquiring: 0, running: 0, debt: 0, unidentified: 0 },
  clean: true,
};

async function scanRaw(f) {
  const reader = {
    async jsonl(_path, consume) {
      for (const row of [controlPreflight, browserProfile, ...f.records]) {
        await consume(row);
      }
    },
  };
  return await scanPerformanceJournal(reader, "synthetic-memory-only", [f.plan], undefined, {
    browserArtifact: referenceBrowser,
  });
}

test("raw collector recomputes mixed-domain root histograms, corroborated attribution and whole-window CPU from raw records", async () => {
  const observed = await scanRaw(rawComparison());
  assert.equal(observed.pooledComparisons[0].domains[0].root.count, 6);
  assert.equal(observed.pooledComparisons[0].cpuMicrosecondsPerAttempt, 400 / 12);
  assert.deepEqual(observed.windows[0].mixCounts, { "B:catalog": 6, "B:work": 6 });
});

test("raw collector rejects fabricated domain summaries, root identities, cost deltas and ledger witnesses", async () => {
  for (const corrupt of [
    (rows) => {
      rows.find((row) => row.type === "worker_bindings").evidenceVersion = 1;
    },
    (rows) => {
      rows.find((row) => row.type === "attempt").requestIds[0] = "foreign";
    },
    (rows) => {
      rows.find(
        (row) => row.type === "sample" && row.monotonicMs === 2200,
      ).workers[0].telemetry.recentTerminals[0].requestId = "foreign";
    },
    (rows) => {
      rows.find(
        (row) => row.type === "sample" && row.monotonicMs === 3200,
      ).workers[0].telemetry.recentTerminals[0].rootElapsedMs = 6;
    },
    (rows) => {
      rows.find((row) => row.type === "window_summary").comparison.domains[0].root.upperMs = 99;
    },
    (rows) => {
      rows.find((row) => row.type === "window_summary").comparison.cpuMicrosecondsPerAttempt = 1;
    },
    (rows) => {
      rows.find((row) => row.type === "window_summary").comparison.domains[0].rootCalls = 99;
    },
    (rows) => {
      rows.find((row) => row.type === "operation_intents").operations.pop();
    },
    (rows) => {
      const proof = rows.find((row) => row.type === "operation_intents");
      rows.splice(rows.indexOf(proof), 0, structuredClone(proof));
    },
    (rows) => {
      rows.find((row) => row.type === "sample" && row.monotonicMs === 3200).workers[0].resources
        .delivery.businessRequests++;
    },
    (rows) => {
      rows.find((row) => row.type === "window_summary").cohorts = [];
    },
  ]) {
    const f = rawComparison();
    corrupt(f.records);
    await assert.rejects(scanRaw(f));
  }
});
