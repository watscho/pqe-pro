import { referenceBrowser } from "../../scripts/qualification/reference-browser-contract.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink, link, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import {
  EvidenceReader,
  scanPerformanceJournal,
  validatePipeline,
  validateNativeCommand,
  inspectFinalEvidence,
  main,
  inspectReviewReceipt,
  inspectPipelineArtifacts,
  inspectObligationCoverage,
  typedProofRequiredPaths,
  publishFinalReceipt,
  inspectPerformance,
} from "../../scripts/qualification/final-receipts.mjs";
import { attemptAt, evidenceVersion, limits } from "../../tests/pro/performance/model.ts";
import { activeQualification } from "../../tests/pro/active-qualification.ts";
import { matchAssertionRecords } from "../../scripts/qualification/gate-coverage.mjs";
import { expectedControlWriterWalPolicy } from "../../scripts/qualification/control-writer-wal.mjs";

const browserProfile = {
  type: "browser_profile",
  browserVersion: referenceBrowser.browserVersion,
  artifact: referenceBrowser,
  proxyProtocol: { browser: "h2", upstream: "http/1.1", maximumConcurrentStreams: 128 },
  measurement: "browser_dom_commit",
  tlsBypass: false,
};

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-final-receipts-")));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const directory = "docs/evidence/pro/owned-run";
  await mkdir(join(root, directory), { recursive: true });
  return {
    root,
    directory,
    reader: new EvidenceReader(root),
    async put(name, value) {
      const path = join(directory, name);
      await writeFile(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
      return path;
    },
  };
}

void test("instrumented performance cannot become release evidence by claiming passed status", async (t) => {
  const f = await fixture(t);
  await f.put("performance-result.json", { status: "passed" });

  for (const instrumentation of [
    { diagnosticOnly: true },
    { diagnosticOnly: false, diagnosticInstrumentation: {} },
    { diagnosticOnly: false, workerCpuObservation: {} },
    { diagnosticOnly: false, controlCpuObservation: {} },
    { diagnosticOnly: false, controlCpuObservation: null },
  ]) {
    await f.put("performance-frozen.json", instrumentation);
    await assert.rejects(
      inspectPerformance(new EvidenceReader(f.root), f.directory, "pg17", "comparison", {}),
      /FINAL_PERFORMANCE_DIAGNOSTIC_EXCLUDED/u,
    );
  }
});

void test("final performance collection rejects missing, stale or forged physical resources", async (t) => {
  const f = await fixture(t);
  const resources = {
    NanoCpus: 1000000000,
    Memory: 536870912,
    MemorySwap: 1073741824,
    CpuPeriod: 0,
    CpuQuota: 0,
    CpuShares: 0,
    CpusetCpus: "",
    PidsLimit: null,
    ShmSize: 67108864,
  };
  const candidate = {
    runId: "00000000-0000-4000-8000-000000000001",
    inputs: { "producer.ts": "a".repeat(64) },
    browserArtifact: referenceBrowser,
    packageSha256: "b".repeat(64),
    imageIds: [1, 2, 3].map((index) => `sha256:${String(index).repeat(64)}`),
  };
  const artifacts = { production: true, packageSha256: candidate.packageSha256 };
  for (const [index, role] of ["worker", "control", "provider"].entries()) {
    artifacts[role] = {
      production: true,
      artifactHash: "c".repeat(64),
      image: candidate.imageIds[index],
    };
  }
  const frozen = {
    evidenceVersion,
    runId: candidate.runId,
    candidateInputs: candidate.inputs,
    referenceBrowser,
    artifacts,
    profile: "pg17",
    mode: "comparison",
    source: {
      id: activeQualification.ids.pg17,
      resources,
      settings: {
        fsync: "on",
        fullPageWrites: "on",
        synchronousCommit: "on",
        walSyncMethod: "fdatasync",
        walInitZero: "on",
        walRecycle: "on",
        sharedBuffers: "32MB",
        walBuffers: "1MB",
        trackIoTiming: "off",
        trackWalIoTiming: "off",
        commitDelayUs: 0,
        commitSiblings: 5,
      },
    },
    control: {
      id: activeQualification.ids.control,
      writerWalPolicy: expectedControlWriterWalPolicy(activeQualification.qualificationSet),
      workerTransport: "owned_bridge",
      resources: { ...resources, NanoCpus: 2000000000 },
      settings: {
        fsync: "on",
        fullPageWrites: "on",
        synchronousCommit: "on",
        walSyncMethod: "fdatasync",
        walInitZero:
          activeQualification.qualificationSet === "candidate-20261101-rc9" ||
          activeQualification.qualificationSet === "candidate-20261104-rc10"
            ? "off"
            : "on",
        walRecycle:
          activeQualification.qualificationSet === "candidate-20261101-rc9" ||
          activeQualification.qualificationSet === "candidate-20261104-rc10"
            ? "off"
            : "on",
        sharedBuffers: "32MB",
        walBuffers: "1MB",
        trackIoTiming: "on",
        trackWalIoTiming: "on",
        commitDelayUs: 0,
        commitSiblings: 5,
      },
    },
    recordsPerDomain: 100000,
    tenants: 4,
    workers: 3,
    pageSize: 18,
    providerDelayMs: 600,
    provider: { workerTransport: "owned_bridge" },
    limits,
  };
  await f.put("performance-result.json", { evidenceVersion });

  for (const provider of [undefined, {}, { workerTransport: "host" }]) {
    await f.put("performance-frozen.json", { ...frozen, provider });
    await assert.rejects(
      inspectPerformance(new EvidenceReader(f.root), f.directory, "pg17", "comparison", candidate),
      /FINAL_PERFORMANCE_FROZEN_BINDING/u,
    );
  }

  for (const change of [
    { source: {} },
    { control: { ...frozen.control, resources: undefined } },
    { control: { ...frozen.control, resources: { ...resources } } },
    { control: { ...frozen.control, resources: { ...resources, NanoCpus: 4000000000 } } },
    { source: { resources: { ...resources, NanoCpus: 2000000000 } } },
    { source: { resources: { ...resources, CpuQuota: 50000 } } },
    { source: { resources: { ...resources, unreviewed: true } } },
  ]) {
    await f.put("performance-frozen.json", { ...frozen, ...change });
    await assert.rejects(
      inspectPerformance(new EvidenceReader(f.root), f.directory, "pg17", "comparison", candidate),
      /PRO_PROFILE_RESOURCE_GUARD/u,
    );
  }

  for (const change of [
    { source: { ...frozen.source, settings: undefined } },
    { source: { ...frozen.source, settings: { ...frozen.source.settings, fsync: "off" } } },
    {
      control: {
        ...frozen.control,
        settings: { ...frozen.control.settings, walSyncMethod: "open_datasync" },
      },
    },
    {
      control: {
        ...frozen.control,
        settings: { ...frozen.control.settings, synchronousCommit: "off" },
      },
    },
  ]) {
    await f.put("performance-frozen.json", { ...frozen, ...change });
    await assert.rejects(
      inspectPerformance(new EvidenceReader(f.root), f.directory, "pg17", "comparison", candidate),
      /PRO_PROFILE_DURABILITY_GUARD/u,
    );
  }

  for (const source of ["source", "control"]) {
    for (const parameter of ["walInitZero", "walRecycle"]) {
      const incorrectValue = frozen[source].settings[parameter] === "on" ? "off" : "on";

      for (const value of [undefined, incorrectValue]) {
        const settings = { ...frozen[source].settings };

        if (value === undefined) {
          delete settings[parameter];
        } else {
          settings[parameter] = value;
        }

        await f.put("performance-frozen.json", {
          ...frozen,
          [source]: { ...frozen[source], settings },
        });
        await assert.rejects(
          inspectPerformance(
            new EvidenceReader(f.root),
            f.directory,
            "pg17",
            "comparison",
            candidate,
          ),
          /PRO_PROFILE_DURABILITY_GUARD/u,
        );
      }
    }

    await f.put("performance-frozen.json", {
      ...frozen,
      [source]: { ...frozen[source], id: "00000000-0000-4000-8000-000000000099" },
    });
    await assert.rejects(
      inspectPerformance(new EvidenceReader(f.root), f.directory, "pg17", "comparison", candidate),
      /FINAL_PERFORMANCE_SOURCE_IDENTITY/u,
    );
  }

  await f.put("performance-frozen.json", frozen);
  if (frozen.control.writerWalPolicy !== null) {
    for (const writerWalPolicy of [
      undefined,
      null,
      { ...frozen.control.writerWalPolicy, database: "foreign" },
      { ...frozen.control.writerWalPolicy, roles: [] },
    ]) {
      await f.put("performance-frozen.json", {
        ...frozen,
        control: { ...frozen.control, writerWalPolicy },
      });
      await assert.rejects(
        inspectPerformance(
          new EvidenceReader(f.root),
          f.directory,
          "pg17",
          "comparison",
          candidate,
        ),
        /CONTROL_WRITER_WAL_POLICY_MISMATCH/u,
      );
    }
  }

  await f.put("performance-frozen.json", frozen);
  await assert.rejects(
    inspectPerformance(new EvidenceReader(f.root), f.directory, "pg17", "comparison", candidate),
    /FINAL_PERFORMANCE_NOT_PASSED/u,
  );
});
const generations = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
];
const plan = {
  id: "tiny",
  rate: 1,
  durationSeconds: 2,
  mix: "balanced",
  variant: "mixed",
  domain: "mixed",
  cancellation: false,
  measured: true,
};
function sourceResources() {
  const pool = { total: 0, idle: 0, queued: 0 };
  return {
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
      businessByKind: {},
      pool: { ...pool },
      probe: { ...pool },
    },
    delivery: {
      active: 0,
      businessRequests: 0,
      debt: 0,
      verified: true,
      capacityScope: "local_and_remote",
    },
  };
}
function componentSample(role, user) {
  return {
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
  };
}
function quiescentRecord() {
  return {
    type: "quiescent",
    durable: {
      operations: { unsettled: 0, unknown: 0 },
      provider: { unsettled: 0 },
      allocations: generations.map((id) => ({ id, state: "active", units: 19 })),
    },
    activity: [],
    providerLocal: {
      active: 0,
      debt: 0,
      contractViolations: 0,
      firstContractViolation: null,
      businessCalls: 900,
      mutations: { active: 0, queued: 0 },
    },
  };
}
// The runner writes this record first, before bindings, dataset, browser profile and samples.
function controlPreflightRecord() {
  return {
    type: "control_preflight",
    operations: { acquiring: 0, running: 0, debt: 0, unidentified: 0 },
    clean: true,
  };
}
function sourceActivity() {
  return {
    application_name: `pqe.pro.${generations[0]}`,
    pid: 1234,
    backend_start: "2026-10-27 07:37:50.278566+00",
    state: "idle in transaction",
    in_transaction: true,
    transaction_age_ms: 20,
    state_age_ms: 10,
  };
}
function journal() {
  const heap = (phase, delta) => ({
    type: "retained_heap",
    phase,
    values: generations.map((generation) => ({
      generation,
      heapUsedBytes: 1000000 + delta,
      garbageCollections: 2,
    })),
  });
  const sample = (time) => ({
    type: "sample",
    monotonicMs: time,
    activity: [],
    workers: generations.map((generation) => ({
      generation,
      process: { memory: { rss: 8000000, heapUsed: 2000000 }, cpu: { user: 100, system: 0 } },
      resources: sourceResources(),
      telemetry: { recentTerminals: [] },
    })),
    components: {
      control: componentSample("control", 100),
      provider: componentSample("provider", 50),
    },
  });
  const attempt = (index) => ({
    type: "attempt",
    window: "tiny",
    ...attemptAt(plan, index),
    evidenceVersion,
    rootRequestId: `root-${index}`,
    requestIds: [`root-${index}`],
    outcome: "full",
    firstMs: 1,
    fullMs: 2,
    elapsedMs: 3,
    cancellationFired: false,
    transportClose: "closed",
    httpBoundaries: 1,
    rows: 18,
    errorCells: 0,
    skippedCells: 0,
    overloadSkippedCells: 0,
  });
  return [
    {
      type: "worker_bindings",
      evidenceVersion,
      workers: generations.map((generation) => ({
        binding: {
          generation,
          artifactHash: "a".repeat(64),
          containerId: "b".repeat(64),
          runtimeId: "owned-runtime",
        },
      })),
    },
    {
      type: "dataset",
      rows: ["catalog", "work"].flatMap((domain) =>
        [1, 2, 3, 4].map((tenant) => ({ domain, tenant_id: `tenant-${tenant}`, count: 25000 })),
      ),
    },
    sample(1000),
    heap("baseline", 0),
    attempt(0),
    sample(2000),
    attempt(1),
    {
      type: "window_summary",
      id: "tiny",
      attempted: 2,
      offered: 2,
      dropped: 0,
      outcomes: { full: 2 },
      cancellationIntended: 0,
      cancellationFired: 0,
      maxSchedulingLagMs: 1,
      actualActiveSeconds: 2.125,
      comparison: null,
      cpuMicroseconds: { workers: 200, control: 100, provider: 50 },
      cohorts: ["B:catalog", "C:catalog"].map((key) => ({
        key,
        attempts: 1,
        outcomes: { full: 1 },
        initialSamples: 1,
        completeSamples: 1,
        firstP95: { lowerMs: 0.9, upperMs: 1, count: 1 },
        fullP95: { lowerMs: 1.9, upperMs: 2, count: 1 },
      })),
    },
    heap("final", 25),
    {
      type: "retired",
      proof: {
        operations: { unsettled: 0, unknown: 0 },
        provider: { unsettled: 0 },
        allocations: generations.map((id) => ({ id, state: "retired", units: 19 })),
      },
    },
  ];
}
async function scan(f, records, lead = [controlPreflightRecord()]) {
  const path = await f.put(
    "performance.jsonl",
    [...lead, browserProfile, ...records].map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  return await scanPerformanceJournal(f.reader, path, [plan], undefined, {
    browserArtifact: referenceBrowser,
  });
}

test("owned evidence rejects traversal, foreign paths, symlink substitution and hardlinked aliases", async (t) => {
  const f = await fixture(t);
  const path = await f.put("receipt.json", { present: true });
  assert.deepEqual(await f.reader.json(path), { present: true });
  await assert.rejects(
    f.reader.json("docs/evidence/pro/owned-run/../owned-run/receipt.json"),
    /FINAL_EVIDENCE_PATH/u,
  );
  await assert.rejects(f.reader.json("package.json"), /FINAL_EVIDENCE_PATH/u);
  await symlink(join(f.root, path), join(f.root, f.directory, "alias.json"));
  await assert.rejects(f.reader.json(join(f.directory, "alias.json")), /FINAL_EVIDENCE_SYMLINK/u);
  await link(join(f.root, path), join(f.root, f.directory, "hard.json"));
  await assert.rejects(f.reader.json(path), /FINAL_EVIDENCE_FILE_BOUND/u);
});

test("bounded evidence rejects duplicate JSON keys, malformed UTF8, oversized frames and truncated JSONL", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.reader.json(await f.put("duplicate.json", '{"passed":true,"passed":false}')),
    /FINAL_EVIDENCE_INVALID_JSON/u,
  );
  const malformed = join(f.directory, "utf8.json");
  await writeFile(join(f.root, malformed), Buffer.from([123, 34, 0xff, 34, 58, 49, 125]));
  await assert.rejects(f.reader.json(malformed), /FINAL_EVIDENCE_INVALID_JSON/u);
  await assert.rejects(
    f.reader.jsonl(await f.put("oversized.jsonl", '"' + "a".repeat(65536) + '"\n'), () => {}),
    /FINAL_JOURNAL_FRAME_BOUND/u,
  );
  await assert.rejects(
    f.reader.jsonl(await f.put("truncated.jsonl", '{"type":"sample"}'), () => {}),
    /FINAL_JOURNAL_TRUNCATED/u,
  );
});

test("raw evidence hashes detect replaced bytes and reject mismatched explicit review references", async (t) => {
  const f = await fixture(t);
  const path = await f.put("raw.json", { observed: 17 });
  await f.reader.json(path);
  const entry = f.reader.entries.get(path);
  assert.equal(
    entry.sha256,
    createHash("sha256")
      .update(await readFile(join(f.root, path)))
      .digest("hex"),
  );
  await assert.rejects(
    f.reader.verify({ path, sha256: "0".repeat(64) }),
    /FINAL_EVIDENCE_HASH_MISMATCH/u,
  );
  await f.put("raw.json", { observed: 18 });
  await assert.rejects(f.reader.json(path), /FINAL_EVIDENCE_CHANGED/u);
});

test("streamed journal derives actual memory, retained growth, outcomes and tenant counts without intended-duration substitution", async (t) => {
  const f = await fixture(t);
  const result = await scan(f, journal());
  assert.equal(result.rssMaxBytes, 8000000);
  assert.equal(result.heapMaxBytes, 2000000);
  assert.equal(result.retainedHeapGrowthBytes, 25);
  assert.equal(result.sampleSpanSeconds, 1);
  assert.equal(result.windows[0].summary.actualActiveSeconds, 2.125);
  assert.deepEqual(result.windows[0].tenants, [2, 0, 0, 0]);
  assert.equal(
    result.dataset.reduce((sum, row) => sum + row.count, 0),
    200000,
  );
  assert.equal(result.forcedGcDuringActive, null);
  assert.equal(result.sourceSettlementVerified, false);
});

test("collector distinguishes bounded active transactions from strict quiescence and rejects missing independent evidence", async (t) => {
  const evaluate = async (rows) => await scan(await fixture(t), rows);
  const active = journal();
  active[2].activity = [sourceActivity()];
  await evaluate(active);
  for (const activity of [
    [{ ...sourceActivity(), transaction_age_ms: undefined }],
    [{ ...sourceActivity(), state_age_ms: undefined }],
    [{ ...sourceActivity(), transaction_age_ms: 2500 }],
    [{ ...sourceActivity(), transaction_age_ms: 2000, state_age_ms: 1500 }],
    [{ ...sourceActivity(), application_name: `pqe.pro.${"f".repeat(36)}` }],
  ]) {
    const rows = journal();
    rows[2].activity = activity;
    await assert.rejects(evaluate(rows));
  }
  const missing = journal();
  delete missing[2].activity;
  await assert.rejects(evaluate(missing));
  const quiet = journal();
  quiet.splice(3, 0, quiescentRecord());
  await evaluate(quiet);
  const live = journal();
  live.splice(3, 0, { ...quiescentRecord(), activity: [sourceActivity()] });
  await assert.rejects(evaluate(live), /INDEPENDENT_POSTGRES_CLEANUP_GATE/u);
});

test("collector rejects raw debt, source cap breaches and falsely quiescent durable or local ownership", async (t) => {
  const evaluate = async (rows) => await scan(await fixture(t), rows);
  const mutations = [
    (row) => {
      row.resources.quarantine = 1;
    },
    (row) => {
      row.resources.physical.active = 14;
    },
    (row) => {
      row.resources.physical.debt = 1;
    },
    (row) => {
      row.resources.sources[0].debt = 1;
    },
    (row) => {
      row.resources.postgres.active = 7;
    },
    (row) => {
      row.resources.postgres.cancelActive = 7;
    },
    (row) => {
      row.resources.postgres.debt = 1;
    },
    (row) => {
      row.resources.postgres.pool.total = 7;
    },
    (row) => {
      row.resources.postgres.probe.total = 2;
    },
    (row) => {
      row.resources.delivery.active = 7;
    },
    (row) => {
      row.resources.delivery.debt = 1;
    },
    (row) => {
      row.resources.delivery.verified = false;
    },
  ];
  for (const mutate of mutations) {
    const rows = journal();
    mutate(rows[2].workers[0]);
    await assert.rejects(evaluate(rows));
  }
  for (const mutate of [
    (proof) => {
      proof.durable.operations.unsettled = 1;
    },
    (proof) => {
      proof.durable.operations.unknown = 1;
    },
    (proof) => {
      proof.durable.provider.unsettled = 1;
    },
    (proof) => {
      proof.durable.allocations[0].id = generations[1];
    },
    (proof) => {
      proof.durable.allocations[0].state = "orphan";
    },
    (proof) => {
      proof.durable.allocations[0].units = 0;
    },
    (proof) => {
      proof.providerLocal.active = 1;
    },
    (proof) => {
      proof.providerLocal.debt = 1;
    },
    (proof) => {
      proof.providerLocal.contractViolations = 1;
    },
    (proof) => {
      proof.providerLocal.firstContractViolation = { code: "LATE_SETTLEMENT" };
    },
    (proof) => {
      proof.providerLocal.mutations.active = 1;
    },
    (proof) => {
      proof.providerLocal.mutations.queued = 1;
    },
    (proof) => {
      proof.providerLocal.businessCalls = -1;
    },
    (proof) => {
      proof.providerLocal.unexpected = 0;
    },
    (proof) => {
      delete proof.providerLocal;
    },
  ]) {
    const rows = journal();
    const proof = quiescentRecord();
    mutate(proof);
    rows.splice(3, 0, proof);
    await assert.rejects(evaluate(rows));
  }
  const owned = journal();
  owned[2].workers[0].resources.owned = 1;
  owned.splice(3, 0, quiescentRecord());
  await assert.rejects(evaluate(owned), /FINAL_QUIESCENT_RESOURCE_OWNERSHIP/u);
  const component = journal();
  component[2].components.control.store.pool.total = 3;
  await assert.rejects(evaluate(component));
});

test("collector requires exactly one clean control preflight as the first journal record", async (t) => {
  const evaluate = async (rows, lead) => await scan(await fixture(t), rows, lead);
  const quiet = () => {
    const rows = journal();
    rows.splice(3, 0, quiescentRecord());
    return rows;
  };

  await evaluate(quiet());
  await assert.rejects(evaluate(quiet(), []), /FINAL_JOURNAL_INCOMPLETE/u);
  await assert.rejects(
    evaluate(quiet(), [controlPreflightRecord(), controlPreflightRecord()]),
    /FINAL_CONTROL_PREFLIGHT_ORDER/u,
  );

  const late = quiet();
  late.splice(1, 0, controlPreflightRecord());
  await assert.rejects(evaluate(late, []), /FINAL_CONTROL_PREFLIGHT_ORDER/u);

  for (const mutate of [
    (record) => {
      record.operations.acquiring = 1;
    },
    (record) => {
      record.operations.running = 1;
    },
    (record) => {
      record.operations.debt = 1;
    },
    (record) => {
      record.operations.unidentified = 1;
    },
    (record) => {
      record.clean = false;
    },
    (record) => {
      delete record.operations.unidentified;
    },
    (record) => {
      record.unexpected = true;
    },
  ]) {
    const record = controlPreflightRecord();
    mutate(record);
    await assert.rejects(evaluate(quiet(), [record]));
  }
});

test("journal refuses duplicate or missing attempts, fabricated summaries and foreign worker/heap identities", async (t) => {
  const corruptions = [
    (rows) => {
      rows.splice(5, 0, structuredClone(rows[4]));
    },
    (rows) => {
      rows.splice(4, 1);
    },
    (rows) => {
      rows[7].cancellationIntended = 1;
    },
    (rows) => {
      rows[5].workers[0].generation = "00000000-0000-4000-8000-000000000009";
    },
    (rows) => {
      rows[8].values[0].generation = rows[8].values[1].generation;
    },
    (rows) => {
      rows[9].proof.operations.unsettled = 1;
    },
    (rows) => {
      rows[7].secret = "untrusted extra output";
    },
  ];
  for (const corrupt of corruptions) {
    const f = await fixture(t);
    const rows = journal();
    corrupt(rows);
    await assert.rejects(scan(f, rows));
  }
});

test("failed source evidence and absent baseline never become fallback zero measurements", async (t) => {
  const f = await fixture(t);
  const failed = journal();
  failed.splice(5, 0, { type: "failure", code: "POSTGRES_CLEANUP_FAILED" });
  await assert.rejects(scan(f, failed), /FINAL_PERFORMANCE_FAILURE_RECORD/u);
  await assert.rejects(
    scan(
      f,
      journal().filter((row) => row.type !== "retained_heap"),
    ),
    /FINAL_HEAP_PHASE_ORDER|FINAL_JOURNAL_INCOMPLETE/u,
  );
  const reordered = journal();
  reordered[5].monotonicMs = 999;
  await assert.rejects(scan(f, reordered), /FINAL_SAMPLE_TIME_ORDER/u);
});

test("pipeline prerequisites require exact order, commands, positive completion and the current candidate", () => {
  const expected = [{ id: "quality", command: "npm", args: ["run", "check"], sharedLock: true }];
  const outcome = {
    runId: generations[0],
    profile: "release",
    sourceSha256: "a".repeat(64),
    packageSha256: "b".repeat(64),
    startedAt: "2026-10-27T00:00:00.000Z",
    steps: [
      {
        ...expected[0],
        startedAt: "2026-10-27T00:00:01.000Z",
        completedAt: "2026-10-27T00:00:02.000Z",
        exitCode: 0,
      },
    ],
  };
  validatePipeline(outcome, expected, outcome.sourceSha256);
  assert.throws(
    () => validatePipeline({ ...outcome, steps: [] }, expected, outcome.sourceSha256),
    /FINAL_PIPELINE_INCOMPLETE/u,
  );
  assert.throws(
    () => validatePipeline(outcome, expected, "c".repeat(64)),
    /FINAL_PIPELINE_CANDIDATE/u,
  );
  assert.throws(
    () => validatePipeline({ ...outcome, failure: "failed" }, expected, outcome.sourceSha256),
    /FINAL_PIPELINE_CANDIDATE/u,
  );
  assert.throws(
    () =>
      validatePipeline(
        { ...outcome, steps: [{ ...outcome.steps[0], exitCode: 1 }] },
        expected,
        outcome.sourceSha256,
      ),
    /FINAL_PIPELINE_STEP/u,
  );
  assert.throws(
    () =>
      validatePipeline(
        { ...outcome, steps: [{ ...outcome.steps[0], args: ["run", "unrelated"] }] },
        expected,
        outcome.sourceSha256,
      ),
    /FINAL_PIPELINE_STEP/u,
  );
});

test("incomplete or stale verification cannot produce a final receipt even with execute requested", async (t) => {
  const f = await fixture(t);
  const currentSource = { sha256: "a".repeat(64), files: { "src/source.ts": "b".repeat(64) } };
  await f.put("source-manifest.json", currentSource);
  await f.put("outcome.json", {
    runId: generations[0],
    profile: "release",
    sourceSha256: currentSource.sha256,
    packageSha256: "c".repeat(64),
    steps: [],
    passed: false,
  });
  await assert.rejects(
    inspectFinalEvidence(
      { directory: f.directory, security: "missing", baseReview: "missing" },
      { root: f.root, currentSource },
    ),
    /FINAL_PIPELINE_ARTIFACT_LINK_MISSING/u,
  );
  await assert.rejects(
    inspectFinalEvidence(
      { directory: f.directory },
      { root: f.root, currentSource: { ...currentSource, sha256: "d".repeat(64) } },
    ),
    /FINAL_SOURCE_STALE/u,
  );
  await assert.rejects(main(["--execute"]), /FINAL_COLLECTOR_ARGUMENTS/u);
  await assert.rejects(readFile(join(f.root, "docs/release/final-gates.json")));
});

test("explicit independent and base-review receipts bind raw evidence and do not infer legal or human approval from bundles", async (t) => {
  const f = await fixture(t);
  const raw = await f.put("review-raw.json", { scope: "synthetic test only" });
  await f.reader.json(raw);
  const binding = { sourceSha256: "a".repeat(64), packageSha256: "b".repeat(64) };
  const common = {
    version: 1,
    ...binding,
    reviewer: "fixture-reviewer",
    imageIds: ["1", "2", "3"].map((value) => `sha256:${value.repeat(64)}`),
    evidence: [f.reader.entries.get(raw)],
  };
  const security = {
    ...common,
    kind: "independent-security",
    independentReview: true,
    coverage: "complete-frozen-candidate",
    unresolvedBlockers: 0,
  };
  const base = {
    ...common,
    kind: "explicit-base-attribution-review",
    baseLicenseReviewPassed: true,
    legalAssurance: false,
    reviewerKind: "owner_engineering",
    scope: "bounded-technical-attribution",
    humanLegalReviewPassed: false,
    pqeLicensing: "undecided",
    externalDistribution: "not_performed",
    baseAttributionManifestSha256: common.evidence[0].sha256,
  };
  await inspectReviewReceipt(
    f.reader,
    await f.put("security.json", security),
    security.kind,
    binding,
  );
  await inspectReviewReceipt(f.reader, await f.put("base.json", base), base.kind, binding);
  await assert.rejects(
    inspectReviewReceipt(
      f.reader,
      await f.put("partial.json", { ...security, coverage: "partial" }),
      security.kind,
      binding,
    ),
    /FINAL_SECURITY_REVIEW_INCOMPLETE/u,
  );
  await assert.rejects(
    inspectReviewReceipt(
      f.reader,
      await f.put("blocker.json", { ...security, unresolvedBlockers: 1 }),
      security.kind,
      binding,
    ),
    /FINAL_SECURITY_REVIEW_INCOMPLETE/u,
  );
  await assert.rejects(
    inspectReviewReceipt(
      f.reader,
      await f.put("bundle.json", { ...base, baseLicenseReviewPassed: false }),
      base.kind,
      binding,
    ),
    /FINAL_BASE_REVIEW_INCOMPLETE/u,
  );
  await assert.rejects(
    inspectReviewReceipt(
      f.reader,
      await f.put("legal.json", { ...base, legalAssurance: true }),
      base.kind,
      binding,
    ),
    /FINAL_BASE_REVIEW_INCOMPLETE/u,
  );
  for (const invalid of [
    { reviewerKind: "automatic_bundle_loader" },
    { humanLegalReviewPassed: true },
    { scope: "complete-rights-map" },
    { pqeLicensing: "open-source" },
    { externalDistribution: "approved" },
  ]) {
    await assert.rejects(
      inspectReviewReceipt(
        f.reader,
        await f.put(`engineering-negative-${Object.keys(invalid)[0]}.json`, {
          ...base,
          ...invalid,
        }),
        base.kind,
        binding,
      ),
      /FINAL_BASE_REVIEW_INCOMPLETE/u,
    );
  }
  await assert.rejects(
    inspectReviewReceipt(
      f.reader,
      await f.put("foreign-review.json", { ...security, packageSha256: "d".repeat(64) }),
      security.kind,
      binding,
    ),
    /FINAL_EXPLICIT_REVIEW_RECEIPT/u,
  );
  await assert.rejects(
    inspectReviewReceipt(
      f.reader,
      await f.put("duplicate-review.json", {
        ...security,
        evidence: [common.evidence[0], common.evidence[0]],
      }),
      security.kind,
      binding,
    ),
    /FINAL_DUPLICATE_EVIDENCE/u,
  );
});

test("exact parent observation events prove elapsed active time, complete outside-active GC and independent final absence", async (t) => {
  const f = await fixture(t);
  const original = journal();
  const sourceId = "00000000-0000-4000-8000-000000000099";
  const gcEvents = (phase, monotonicMs) =>
    generations.flatMap((generation, index) => [
      quiescentRecord(),
      {
        type: "gc_invocation",
        generation,
        phase,
        monotonicMs: monotonicMs + index * 2,
        requestedCollections: 2,
      },
      {
        type: "gc_completed",
        generation,
        phase,
        monotonicMs: monotonicMs + index * 2 + 1,
        heapUsedBytes: phase === "baseline" ? 1000000 : 1000025,
        garbageCollections: 2,
      },
    ]);
  const rows = [
    ...original.slice(0, 3),
    ...gcEvents("baseline", 1001),
    original[3],
    {
      type: "active_window_start",
      window: plan.id,
      monotonicMs: 1100,
      durationSeconds: 2,
      rate: 1,
      measured: true,
      cancellation: false,
    },
    { ...original[2], monotonicMs: 1200 },
    original[4],
    { ...original[5], monotonicMs: 2200 },
    original[6],
    {
      type: "active_window_end",
      window: plan.id,
      monotonicMs: 3225,
      actualActiveSeconds: 2.125,
      offered: 2,
      attempted: 2,
      dropped: 0,
    },
    original[7],
    ...gcEvents("final", 3300),
    original[8],
    {
      type: "retired_source_absence",
      sourceServerId: sourceId,
      database: "pqe_pro_source",
      generations,
      activity: [],
      monotonicMs: 3400,
    },
    original[9],
    {
      type: "final_source_absence",
      monotonicMs: 3500,
      proof: {
        source_server_id: sourceId,
        database: "pqe_pro_source",
        backends: 0,
        transactions: 0,
      },
      scope: "all other client backends in the exact owned source database after fixture close",
    },
  ];
  const evaluate = async (selected, filename) => {
    const path = await f.put(
      filename,
      [controlPreflightRecord(), browserProfile, ...selected]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    return await scanPerformanceJournal(f.reader, path, [plan], undefined, {
      sourceId,
      browserArtifact: referenceBrowser,
    });
  };
  const observed = await evaluate(rows, "observed.jsonl");
  assert.equal(observed.activeIntervalsVerified, true);
  assert.equal(observed.forcedGcDuringActive, false);
  assert.equal(observed.sourceSettlementVerified, true);
  for (const [index, activity] of [
    { ...sourceActivity(), state: "active" },
    sourceActivity(),
    { ...sourceActivity(), state: "idle in transaction (aborted)" },
    {
      ...sourceActivity(),
      state: "idle in transaction (aborted)",
      in_transaction: false,
      transaction_age_ms: null,
    },
  ].entries()) {
    const interrupted = structuredClone(rows);
    const nextGc = interrupted.findIndex((row) => row.type === "gc_invocation");
    interrupted.splice(nextGc, 0, {
      ...structuredClone(original[2]),
      monotonicMs: 1000.5,
      activity: [activity],
    });
    await assert.rejects(
      evaluate(interrupted, `intervening-${index}.jsonl`),
      /FINAL_GC_QUIESCENCE_MISSING/u,
    );
    const renewed = structuredClone(interrupted);
    renewed.splice(
      renewed.findIndex((row) => row.type === "gc_invocation"),
      0,
      quiescentRecord(),
    );
    assert.equal((await evaluate(renewed, `renewed-${index}.jsonl`)).forcedGcDuringActive, false);
  }
  const activeGc = structuredClone(rows);
  activeGc.splice(activeGc.findIndex((row) => row.type === "active_window_start") + 1, 0, {
    type: "gc_invocation",
    phase: "final",
    generation: generations[0],
    monotonicMs: 2000,
    requestedCollections: 2,
  });
  await assert.rejects(evaluate(activeGc, "active-gc.jsonl"), /FINAL_ACTIVE_GC_FORBIDDEN/u);
  await assert.rejects(
    evaluate(
      rows.filter((row) => row.type !== "quiescent"),
      "missing-quiescence.jsonl",
    ),
    /FINAL_GC_QUIESCENCE_MISSING/u,
  );
  const foreign = structuredClone(rows);
  foreign.at(-1).proof.source_server_id = generations[0];
  await assert.rejects(
    evaluate(foreign, "foreign-source.jsonl"),
    /FINAL_SOURCE_OBSERVATION_ORDER/u,
  );
  const nonzero = structuredClone(rows);
  nonzero.at(-1).proof.backends = 1;
  await assert.rejects(evaluate(nonzero, "unsettled-source.jsonl"));
  await assert.rejects(
    evaluate(
      rows.filter((row) => row.type !== "gc_completed"),
      "missing-gc.jsonl",
    ),
  );
});

test("immutable artifact indexing rejects foreign source indexes, altered archives and extra snapshot files before package acceptance", async (t) => {
  const f = await fixture(t);
  const content = "export const value = 1;\n";
  const hash = createHash("sha256").update(content).digest("hex");
  const source = { sha256: "a".repeat(64), files: { "src/index.ts": hash } };
  await mkdir(join(f.root, f.directory, "source/src"), { recursive: true });
  await writeFile(join(f.root, f.directory, "source/src/index.ts"), content);
  const archive = await f.put("source.tar.gz", "fixture archive bytes only");
  const archiveSha256 = createHash("sha256").update("fixture archive bytes only").digest("hex");
  const outcome = {
    sourceArtifact: {
      snapshotPath: join(f.directory, "source"),
      archivePath: archive,
      archiveSha256,
      sourceSha256: source.sha256,
      files: 1,
    },
  };
  await assert.rejects(
    inspectPipelineArtifacts(
      f.reader,
      f.directory,
      { sourceArtifact: { ...outcome.sourceArtifact, sourceSha256: "b".repeat(64) } },
      source,
    ),
    /FINAL_SOURCE_ARTIFACT_INDEX/u,
  );
  await assert.rejects(
    inspectPipelineArtifacts(
      f.reader,
      f.directory,
      { sourceArtifact: { ...outcome.sourceArtifact, archiveSha256: "c".repeat(64) } },
      source,
    ),
    /FINAL_EVIDENCE_HASH_MISMATCH/u,
  );
  await writeFile(join(f.root, f.directory, "source/extra.txt"), "unrecorded");
  await assert.rejects(
    inspectPipelineArtifacts(f.reader, f.directory, outcome, source),
    /FINAL_SOURCE_SNAPSHOT_FILES/u,
  );
  await rm(join(f.root, f.directory, "source/extra.txt"));
  await writeFile(join(f.root, f.directory, "source/src/index.ts"), "changed");
  await assert.rejects(
    inspectPipelineArtifacts(f.reader, f.directory, outcome, source),
    /FINAL_EVIDENCE_CHANGED|FINAL_EVIDENCE_HASH_MISMATCH/u,
  );
});

const typedContracts = [
  ["artifact/private-package", "PRO-20", "private-package", "scripts/package.mjs"],
  [
    "artifact/production-images",
    "PRO-21",
    "reference-images",
    "scripts/qualification/build-images.mjs",
  ],
  [
    "artifact/reference-fencing",
    "PRO-21",
    "release-image-conformance",
    "tests/pro/image-conformance.test.ts",
  ],
  [
    "review/bounded-attribution",
    "PRO-21",
    "reference-images",
    "scripts/qualification/build-images.mjs",
  ],
  [
    "operations/offline-observability",
    "PRO-19",
    "offline-observability",
    "scripts/qualification/observability.mjs",
  ],
  ...["pg17", "pg18"].map((profile) => [
    `performance/comparison-${profile}`,
    "PRO-22",
    `release-performance-${profile}-comparison`,
    "tests/pro/performance/run.ts",
  ]),
  [
    "performance/soak-pg17",
    "PRO-23",
    "release-performance-pg17-soak",
    "tests/pro/performance/run.ts",
  ],
  [
    "performance/soak-pg18",
    "PRO-24",
    "release-performance-pg18-soak",
    "tests/pro/performance/run.ts",
  ],
  [
    "review/independent-security",
    "PRO-25",
    "release-postgres-interruption-terminal",
    "scripts/qualification/final-receipts.mjs",
  ],
];
async function obligations(t) {
  const f = await fixture(t);
  const refs = new Map();
  async function put(name, value) {
    const path = join(f.directory, name);
    await mkdir(dirname(join(f.root, path)), { recursive: true });
    await writeFile(join(f.root, path), typeof value === "string" ? value : JSON.stringify(value));
    const entry = {
      path,
      sha256: createHash("sha256")
        .update(await readFile(join(f.root, path)))
        .digest("hex"),
    };
    refs.set(path, entry);
    return entry;
  }
  const source = { sha256: "e".repeat(64), files: { "tests/proof.test.ts": "a".repeat(64) } };
  const artifactRoles = ["worker", "control", "provider"].map((role, index) => ({
    role,
    artifactHash: String(index + 1).repeat(64),
  }));
  const context = {
    directory: f.directory,
    source,
    artifacts: {
      package: { sha256: "f".repeat(64) },
      images: { manifestSha256: "d".repeat(64), images: artifactRoles },
    },
    reviews: {},
    reviewPaths: {},
    nativeRuns: new Map(),
    performance: [],
    observabilityDirectory: join(f.directory, "observability"),
  };
  const nodeRecord = {
    version: 1,
    event: "test:pass",
    file: "tests/proof.test.ts",
    name: "actual fixture assertion",
    status: "passed",
    nesting: 0,
  };
  const node = await put("units-assertions.jsonl", JSON.stringify(nodeRecord) + "\n");
  for (const name of [
    "package.tgz",
    "package-manifest.json",
    "image-manifest.json",
    "image-SHA256SUMS",
  ]) {
    await put(name, "already validated artifact fixture bytes");
  }
  for (const kind of ["security", "base"]) {
    const raw = await put(`${kind}-review-raw.json`, { fixture: kind });
    const selected = await put(`${kind}-review.json`, {
      fixture: "previously validated review contract",
    });
    context.reviewPaths[kind] = selected.path;
    context.reviews[kind] = { evidence: [raw] };
  }
  const imageDir = join(f.directory, "images");
  context.nativeRuns.set("release-image-conformance", { directory: imageDir });
  for (const profile of ["pg17", "pg18"]) {
    const receipts = [0, 1, 2, 3, 4].map((index) => ({
      generation: `00000000-0000-4000-8000-00000000000${index + 1}`,
      containerId: String(index + 1).repeat(64),
      artifactHash: artifactRoles[index < 3 ? 0 : index - 2].artifactHash,
      runtimeId: "synthetic-owned-runtime",
      action: "fenced",
      proof: "synthetic-receipt-contract-only",
    }));
    await put(`images/${profile}-image-conformance.json`, [
      {
        packageSha256: context.artifacts.package.sha256,
        productionRoleImagesBoundToReceipts: true,
        receipts,
      },
      { finalSourceBackends: 0, finalControlProviderBackends: 0 },
    ]);
    for (const mode of ["comparison", "stress", "skew", "soak"]) {
      const nativeDir = join(f.directory, `${profile}-${mode}`);
      context.nativeRuns.set(`release-performance-${profile}-${mode}`, { directory: nativeDir });
      context.performance.push({ profile, mode, blockers: [] });
      for (const name of [
        "manifest.json",
        "outcome.json",
        "performance-frozen.json",
        "performance-result.json",
        "performance.jsonl",
        "browser-observations.json",
      ]) {
        await put(
          `${profile}-${mode}/${name}`,
          "separately validated performance context fixture\n",
        );
      }
    }
  }
  const sourceHashes = {};
  for (let index = 0; index < 8; index++) {
    const path = `ops/fixture-${index}.json`;
    sourceHashes[path] = "a".repeat(64);
    source.files[path] = sourceHashes[path];
  }
  await put("observability/outcome.json", {
    passed: true,
    cleanupConfirmed: true,
    image: { id: "sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2" },
    steps: ["version", "rules", "config", "evaluation"].map((id) => ({ id, passed: true })),
    sourceHashes,
  });
  await put(
    "offline-observability.log",
    `[pqe] offline observability passed; evidence: ${context.observabilityDirectory}\n`,
  );
  const inventory = {
    version: 1,
    gates: Array.from({ length: 25 }, (_, index) => {
      const id = `PRO-${String(index + 1).padStart(2, "0")}`;
      return {
        id,
        obligations: [
          {
            id: `${id}/real-node-assertion`,
            stepId: "units",
            producer: "tests/proof.test.ts",
            assertionId: nodeRecord.name,
            proofKind: "node-test",
          },
        ],
      };
    }),
  };
  for (const [assertionId, gateId, stepId, producer] of typedContracts) {
    source.files[producer] = "a".repeat(64);
    inventory.gates
      .find((gate) => gate.id === gateId)
      .obligations.push({
        id: `${gateId}/${assertionId.replaceAll("/", "-")}`,
        assertionId,
        stepId,
        producer,
        proofKind: "typed-result",
      });
  }
  const coverage = {
    version: 1,
    verificationRunId: generations[0],
    sourceSha256: source.sha256,
    packageSha256: context.artifacts.package.sha256,
    imageManifestSha256: context.artifacts.images.manifestSha256,
    gates: inventory.gates.map((gate) => ({
      id: gate.id,
      obligations: gate.obligations.map((tuple) => ({
        ...tuple,
        status: "passed",
        evidence:
          tuple.proofKind === "node-test"
            ? [node]
            : typedProofRequiredPaths(tuple.assertionId, context).map((path) => refs.get(path)),
      })),
    })),
  };
  const inventoryEntry = await put("gate-obligations.json", inventory);
  source.files["ops/ci/gate-obligations.json"] = inventoryEntry.sha256;
  const outcome = {
    runId: generations[0],
    sourceSha256: source.sha256,
    packageSha256: context.artifacts.package.sha256,
    steps: [...new Set(["units", ...typedContracts.map((row) => row[2])])].map((id) => ({ id })),
  };
  async function evaluate() {
    const entry = await put("gate-coverage.json", coverage);
    outcome.obligationIndex = {
      inventoryPath: "ops/ci/gate-obligations.json",
      inventoryEvidencePath: inventoryEntry.path,
      inventorySha256: inventoryEntry.sha256,
      coveragePath: entry.path,
      coverageSha256: entry.sha256,
    };
    return await inspectObligationCoverage(new EvidenceReader(f.root), outcome, context);
  }
  return { ...f, put, inventory, coverage, outcome, context, evaluate, node, nodeRecord };
}

test("all 25 reviewed obligation tuples require actual Node passes and every allowlisted prevalidated typed proof", async (t) => {
  const f = await obligations(t);
  const gates = await f.evaluate();
  assert.equal(gates.length, 25);
  assert.ok(gates.every((gate) => gate.status === "passed" && gate.evidence.length >= 3));
  assert.equal(f.context.validatedTyped.size, 10);
  assert.throws(
    () => typedProofRequiredPaths("run/arbitrary-command", f.context),
    /FINAL_TYPED_PROOF_NOT_ALLOWLISTED/u,
  );
});

test("obligation validation rejects missing, duplicate, skipped, foreign and unproven coverage", async (t) => {
  const cases = [
    (f) => {
      f.coverage.gates.pop();
    },
    (f) => {
      f.coverage.gates[0].obligations.push(structuredClone(f.coverage.gates[0].obligations[0]));
    },
    (f) => {
      f.coverage.gates[0].obligations[0].status = "skipped";
    },
    (f) => {
      f.coverage.gates[0].obligations[0].assertionId = "not actually executed";
    },
    (f) => {
      f.coverage.packageSha256 = "0".repeat(64);
    },
    (f) => {
      f.coverage.gates[20].obligations
        .find((item) => item.assertionId === "artifact/reference-fencing")
        .evidence.pop();
    },
  ];
  for (const corrupt of cases) {
    const f = await obligations(t);
    corrupt(f);
    await assert.rejects(f.evaluate());
  }
});

test("a passed command cannot hide a missing, duplicate, failed or todo actual Node assertion", async (t) => {
  for (const variant of ["missing", "duplicate", "failed", "todo", "foreign"]) {
    const f = await obligations(t);
    const record = { ...f.nodeRecord };
    if (variant === "missing") {
      record.name = "another assertion";
    }
    if (variant === "failed") {
      record.status = "failed";
      record.event = "test:fail";
    }
    if (variant === "todo") {
      record.status = "todo";
    }
    if (variant === "foreign") {
      record.file = "tests/foreign.test.ts";
    }
    const replacement = await f.put(
      "units-assertions.jsonl",
      JSON.stringify(record) +
        "\n" +
        (variant === "duplicate" ? JSON.stringify(record) + "\n" : ""),
    );
    for (const gate of f.coverage.gates) {
      for (const item of gate.obligations) {
        if (item.proofKind === "node-test") {
          item.evidence = [replacement];
        }
      }
    }
    await assert.rejects(f.evaluate(), /FINAL_NODE_ASSERTION|FINAL_DUPLICATE_NODE/u);
  }
});

function syntheticReceipt(entry) {
  const timing = {
    firstP95Ms: 200,
    rootP95Ms: 10,
    fullP95Ms: 250,
    cpuPerAttemptMs: 10,
    rssBytes: 1000000,
    businessCallsPerAttempt: 3,
    failureSkipRate: 0,
    httpBoundaries: 1,
    authBoundaries: 1,
  };
  const gates = Array.from({ length: 25 }, (_, index) => ({
    id: `PRO-${String(index + 1).padStart(2, "0")}`,
    status: "passed",
    evidence: [entry],
  }));
  Object.assign(gates[20], {
    productionImageConformance: true,
    trustedFencerBoundToImages: true,
    baseLicenseReviewPassed: true,
    imagePackageSha256: "b".repeat(64),
    imageIds: ["1", "2", "3"].map((value) => `sha256:${value.repeat(64)}`),
  });
  Object.assign(gates[21], {
    recordsPerDomain: 100000,
    tenants: 4,
    recordsPerTenantPerDomain: 25000,
    nominalLogicalQueriesPerSecond: 30,
    stressSteps: [15, 30, 60, 120],
    repetitions: 3,
    balancedDomainAndVariantMix: true,
    tenantSkewCampaignPassed: true,
    comparisons: ["pg17", "pg18"].flatMap((profile) =>
      ["catalog", "work-items"].map((domain) => ({
        profile,
        domain,
        b: { ...timing },
        c: { ...timing, firstP95Ms: 100 },
        d: { ...timing, firstP95Ms: 100, httpBoundaries: 2, authBoundaries: 2 },
      })),
    ),
  });
  for (const [index, profile] of [
    [22, "pg17"],
    [23, "pg18"],
  ]) {
    Object.assign(gates[index], {
      profile,
      activeSeconds: 7200,
      uninterrupted: true,
      forcedGcDuringActive: false,
      sourceSettlementVerified: true,
      nominalLogicalQueriesPerSecond: 30,
      cancellationIntentAndOutcomesRecorded: true,
      outcomeClassificationFrozen: true,
      rssMaxBytes: 1000000,
      heapMaxBytes: 500000,
      retainedHeapGrowthBytes: 0,
    });
  }
  Object.assign(gates[24], { independentReview: true, unresolvedBlockers: 0 });
  return { version: 1, sourceSha256: "a".repeat(64), packageSha256: "b".repeat(64), gates };
}
async function publishing(t) {
  const f = await fixture(t);
  const path = await f.put("synthetic-proof.json", { synthetic: true });
  await f.reader.json(path);
  const receipt = syntheticReceipt(f.reader.entries.get(path));
  await mkdir(join(f.root, "docs/release"), { recursive: true });
  const inspected = {
    ready: true,
    blockers: [],
    receipt,
    sourceSha256: receipt.sourceSha256,
    packageSha256: receipt.packageSha256,
  };
  const options = { root: f.root, sourceCheck: async () => ({ sha256: receipt.sourceSha256 }) };
  return { ...f, inspected, options, target: join(f.root, "docs/release/final-gates.json") };
}

test("exclusive atomic publication has one winner and never overwrites an existing receipt", async (t) => {
  const f = await publishing(t);
  const results = await Promise.allSettled([
    publishFinalReceipt(f.inspected, f.options),
    publishFinalReceipt(f.inspected, f.options),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const failed = results.find((result) => result.status === "rejected");
  assert.match(failed.reason.message, /FINAL_RECEIPT_ALREADY_EXISTS/u);
  const before = await readFile(f.target);
  await assert.rejects(
    publishFinalReceipt(f.inspected, f.options),
    /FINAL_RECEIPT_ALREADY_EXISTS/u,
  );
  assert.deepEqual(await readFile(f.target), before);
});

test("publication refuses unready, changed source or changed evidence without creating a receipt", async (t) => {
  const f = await publishing(t);
  await assert.rejects(
    publishFinalReceipt({ ...f.inspected, ready: false }, f.options),
    /FINAL_COLLECTOR_OBSERVATIONS_UNCONFIRMED/u,
  );
  let checks = 0;
  await assert.rejects(
    publishFinalReceipt(f.inspected, {
      ...f.options,
      sourceCheck: async () => ({
        sha256: ++checks === 1 ? f.inspected.sourceSha256 : "c".repeat(64),
      }),
    }),
    /FINAL_SOURCE_STALE/u,
  );
  await assert.rejects(readFile(f.target));
  await f.put("synthetic-proof.json", { synthetic: "changed" });
  await assert.rejects(
    publishFinalReceipt(f.inspected, f.options),
    /FINAL_EVIDENCE_HASH_MISMATCH/u,
  );
  await assert.rejects(readFile(f.target));
});

test("native command binds every suite producer and exact dual reporter flags and destination", async (t) => {
  const f = await fixture(t);
  const directory = join(f.root, f.directory);
  const sourceFiles = {
    "tests/pro/domains.test.ts": "a".repeat(64),
    "tests/pro/native-ssr.test.ts": "b".repeat(64),
    "tests/pro/suite-registry.mjs": "c".repeat(64),
    "scripts/qualification/assertion-reporter.mjs": "d".repeat(64),
  };
  const command = [
    process.execPath,
    "--test",
    "--test-concurrency=1",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=./scripts/qualification/assertion-reporter.mjs",
    `--test-reporter-destination=${join(directory, "assertions.jsonl")}`,
    "tests/pro/domains.test.ts",
    "tests/pro/native-ssr.test.ts",
  ];
  const manifest = { suite: "ssr", command, sourceHashesFrozenBeforeRun: sourceFiles };
  validateNativeCommand(manifest, "ssr", directory, sourceFiles);
  const corruptions = [
    (value) => {
      value.command.pop();
    },
    (value) => {
      value.command.push("tests/pro/foreign.test.ts");
    },
    (value) => {
      value.command[4] = "--test-reporter-destination=stderr";
    },
    (value) => {
      value.command[5] = "--test-reporter=./scripts/qualification/foreign.mjs";
    },
    (value) => {
      value.command[6] = "--test-reporter-destination=/tmp/assertions.jsonl";
    },
    (value) => {
      value.command[2] = "--test-concurrency=2";
    },
    (value) => {
      delete value.sourceHashesFrozenBeforeRun["tests/pro/native-ssr.test.ts"];
    },
    (value) => {
      value.sourceHashesFrozenBeforeRun["tests/pro/domains.test.ts"] = "0".repeat(64);
    },
  ];
  for (const corrupt of corruptions) {
    const value = structuredClone(manifest);
    corrupt(value);
    assert.throws(
      () => validateNativeCommand(value, "ssr", directory, sourceFiles),
      /FINAL_NATIVE_COMMAND_BINDING|FINAL_NATIVE_PRODUCER_BINDING/u,
    );
  }
});

test("paired profile subtests pass both collectors while unscoped duplicates remain rejected", async (t) => {
  for (const scoped of [true, false]) {
    const f = await obligations(t);
    const subtests = ["pg17", "pg18"].map((profile) => ({
      ...f.nodeRecord,
      name: scoped ? `${profile}: RSN1 shared native invariant` : "RSN1 shared native invariant",
      nesting: 1,
    }));
    const records = [f.nodeRecord, ...subtests];
    const replacement = await f.put(
      "units-assertions.jsonl",
      records.map((record) => JSON.stringify(record)).join("\n") + "\n",
    );

    for (const gate of f.coverage.gates) {
      for (const item of gate.obligations) {
        if (item.proofKind === "node-test") {
          item.evidence = [replacement];
        }
      }
    }

    if (scoped) {
      matchAssertionRecords(records, [], f.context.source);
      const gates = await f.evaluate();
      assert.equal(gates.length, 25);

      continue;
    }

    assert.throws(
      () => matchAssertionRecords(records, [], f.context.source),
      /GATE_ASSERTION_DUPLICATE/u,
    );
    await assert.rejects(f.evaluate(), /FINAL_DUPLICATE_NODE_ASSERTION/u);
  }
});

test("duplicate actual assertions reject the whole report even outside selected obligations", async (t) => {
  const f = await obligations(t);
  const other = { ...f.nodeRecord, name: "unselected but actually executed assertion" };
  const replacement = await f.put(
    "units-assertions.jsonl",
    [f.nodeRecord, other, { ...other, nesting: 1 }]
      .map((record) => JSON.stringify(record))
      .join("\n") + "\n",
  );
  for (const gate of f.coverage.gates) {
    for (const item of gate.obligations) {
      if (item.proofKind === "node-test") {
        item.evidence = [replacement];
      }
    }
  }
  await assert.rejects(f.evaluate(), /FINAL_DUPLICATE_NODE_ASSERTION/u);
});
