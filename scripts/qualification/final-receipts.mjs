import {
  referenceBrowserSchema,
  performanceBrowserProfileSchema,
  validateBrowserVerificationPair,
  requiresReferenceBrowser,
} from "./reference-browser-contract.ts";
import { referenceBrowserProofs } from "./reference-browser-proofs.ts";
import { activeQualification } from "../../tests/pro/active-qualification.ts";
import { constants } from "node:fs";
import { open, lstat, realpath, readdir, link, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { resolve, relative, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parsePostgresResources, parsePostgresSettings } from "./postgres-resources.mjs";
import { parseControlWriterWalPolicy } from "./control-writer-wal.mjs";
import { parseBoundedJson } from "../../src/shared/application/bounded-json.ts";
import {
  campaign,
  attemptAt,
  attemptResultSchema,
  Quantiles,
  compareWindow,
  evidenceVersion,
  qualificationRequestId,
  unexpected,
  limits,
} from "../../tests/pro/performance/model.ts";
import { Cohorts } from "../../tests/pro/performance/cohorts.ts";
import {
  browserObservationSnapshotSchema,
  browserObservationsClean,
} from "../../tests/pro/performance/browser-http-observation.ts";
import {
  RootObservations,
  quiet,
  sourceActivityRowSchema,
  validateSourceActivity,
} from "../../tests/pro/performance/observer.ts";
import { sourceManifest, verificationPlan, validateFinalGates } from "./plan.mjs";
import { verifiedPackage } from "./image-context.mjs";
import { validateProductionImageManifest } from "../../tests/pro/runtime-artifacts.ts";
import { suites } from "../../tests/pro/suite-registry.mjs";

const project = resolve(import.meta.dirname, "../..");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const positive = z.number().finite().positive();
const count = z.number().int().nonnegative();
const reference = z.strictObject({ path: z.string().max(1024), sha256: digest });
const MAX_JSON = 1024 * 1024;
const MAX_JOURNAL = 1024 ** 3;
const MAX_LINE = 65536;
function fail(code) {
  throw new Error(code);
}
function check(condition, code) {
  if (!condition) {
    fail(code);
  }
}
function decode(bytes) {
  try {
    return parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      maxDepth: 32,
      maxKeys: 65536,
      maxArrayItems: 32768,
      maxNodes: 200000,
    });
  } catch {
    return fail("FINAL_EVIDENCE_INVALID_JSON");
  }
}
// The change time is not compared: on the reference host it moves without any write by this project.
function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.mode, stat.nlink].join(":");
}

/** Reads existing owned evidence only. The CLI never follows latest pointers or scans unrelated runs. */
export class EvidenceReader {
  constructor(root = project) {
    this.root = resolve(root);
    this.entries = new Map();
  }
  async path(input) {
    check(
      typeof input === "string" &&
        input.length <= 1024 &&
        !input.includes("\0") &&
        !input.split(/[\\/]/u).some((part) => [".", ".."].includes(part)),
      "FINAL_EVIDENCE_PATH",
    );
    const absolute = resolve(this.root, input);
    const path = relative(this.root, absolute).split("\\").join("/");
    check(
      path.startsWith("docs/evidence/pro/") &&
        !path.split("/").some((part) => ["", ".", ".."].includes(part)),
      "FINAL_EVIDENCE_PATH",
    );
    check((await realpath(absolute)) === absolute, "FINAL_EVIDENCE_SYMLINK");
    return { absolute, path };
  }
  async file(input, maximum, consume) {
    const target = await this.path(input);
    const handle = await open(target.absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const initial = await handle.stat();
      check(
        initial.isFile() && initial.nlink === 1 && initial.size >= 0 && initial.size <= maximum,
        "FINAL_EVIDENCE_FILE_BOUND",
      );
      const hash = createHash("sha256");
      let bytes = 0;
      async function* chunks() {
        for await (const chunk of handle.createReadStream({
          autoClose: false,
          highWaterMark: 65536,
        })) {
          bytes += chunk.length;
          check(bytes <= maximum, "FINAL_EVIDENCE_FILE_BOUND");
          hash.update(chunk);
          yield chunk;
        }
      }
      const value = await consume(chunks());
      const final = await handle.stat();
      check(
        bytes === initial.size &&
          fingerprint(initial) === fingerprint(final) &&
          fingerprint(initial) === fingerprint(await lstat(target.absolute)),
        "FINAL_EVIDENCE_CHANGED",
      );
      const entry = { path: target.path, sha256: hash.digest("hex") };
      const previous = this.entries.get(entry.path);
      check(!previous || previous.sha256 === entry.sha256, "FINAL_EVIDENCE_CHANGED");
      this.entries.set(entry.path, entry);
      return value;
    } finally {
      await handle.close();
    }
  }
  async json(input, maximum = MAX_JSON) {
    check(maximum <= 4 * MAX_JSON, "FINAL_JSON_BOUND");
    return await this.file(input, maximum, async (chunks) => {
      const buffers = [];
      for await (const chunk of chunks) {
        buffers.push(chunk);
      }
      return decode(Buffer.concat(buffers));
    });
  }
  async bytes(input, maximum) {
    check(maximum <= 64 * MAX_JSON, "FINAL_BINARY_BOUND");
    return await this.file(input, maximum, async (chunks) => {
      const buffers = [];
      for await (const chunk of chunks) {
        buffers.push(chunk);
      }
      return Buffer.concat(buffers);
    });
  }
  async text(input) {
    return await this.file(input, 4 * MAX_JSON, async (chunks) => {
      const buffers = [];
      for await (const chunk of chunks) {
        buffers.push(chunk);
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers));
    });
  }
  async jsonl(input, consume, { maximumBytes = MAX_JOURNAL, maximumRecords = 2000000 } = {}) {
    check(
      Number.isSafeInteger(maximumBytes) &&
        maximumBytes > 0 &&
        maximumBytes <= MAX_JOURNAL &&
        Number.isSafeInteger(maximumRecords) &&
        maximumRecords > 0 &&
        maximumRecords <= 2000000,
      "FINAL_JOURNAL_BOUND",
    );
    return await this.file(input, maximumBytes, async (chunks) => {
      let pending = Buffer.alloc(0);
      let records = 0;
      for await (const chunk of chunks) {
        const bytes = Buffer.concat([pending, chunk]);
        let offset = 0;
        for (;;) {
          const newline = bytes.indexOf(10, offset);
          if (newline < 0) {
            break;
          }
          check(
            newline > offset && newline - offset + 1 <= MAX_LINE && ++records <= maximumRecords,
            "FINAL_JOURNAL_FRAME_BOUND",
          );
          await consume(decode(bytes.subarray(offset, newline)), records);
          offset = newline + 1;
        }
        pending = bytes.subarray(offset);
        check(pending.length < MAX_LINE, "FINAL_JOURNAL_FRAME_BOUND");
      }
      check(pending.length === 0 && records > 0, "FINAL_JOURNAL_TRUNCATED");
      return records;
    });
  }
  async verify(entry) {
    reference.parse(entry);
    await this.file(entry.path, MAX_JOURNAL, async (chunks) => {
      for await (const chunk of chunks) {
        check(chunk.length > 0, "FINAL_EVIDENCE_EMPTY_CHUNK");
      }
    });
    check(this.entries.get(entry.path)?.sha256 === entry.sha256, "FINAL_EVIDENCE_HASH_MISMATCH");
  }
}

const sourcePoolSchema = (maximum) =>
  z.object({ total: count.max(maximum), idle: count.max(maximum), queued: count });
const componentSampleSchema = (role) =>
  z.object({
    role: z.literal(role),
    process: z.object({
      memory: z.object({
        rss: count.max(192 * 1024 * 1024),
        heapUsed: count.max(96 * 1024 * 1024),
      }),
      cpu: z.object({ user: count, system: count }),
    }),
    store: z.object({
      pool: sourcePoolSchema(2).extend({
        fenced: z.literal(false),
        closed: z.literal(false),
        configuredMaximumUnits: z.literal(4),
      }),
    }),
  });
const sampleSchema = z.object({
  type: z.literal("sample"),
  monotonicMs: positive,
  activity: z.array(sourceActivityRowSchema).max(28),
  workers: z
    .array(
      z.object({
        generation: z.uuid(),
        process: z.object({
          memory: z.object({ rss: positive, heapUsed: positive }),
          cpu: z.object({ user: count, system: count }),
        }),
        resources: z.object({
          owned: count,
          preparations: count,
          executions: count,
          memoryBytes: count,
          quarantine: z.literal(0),
          physical: z.object({ active: count.max(13), debt: z.literal(0) }),
          sources: z.array(z.object({ active: count, queued: count, debt: z.literal(0) })).max(16),
          postgres: z.object({
            active: count.max(6),
            cancelActive: count.max(6),
            debt: z.literal(0),
            businessByKind: z.record(z.string(), count),
            pool: sourcePoolSchema(6),
            probe: sourcePoolSchema(1),
          }),
          delivery: z.object({
            active: count.max(6),
            businessRequests: count,
            debt: z.literal(0),
            verified: z.literal(true),
            capacityScope: z.literal("local_and_remote"),
          }),
        }),
        telemetry: z.object({
          recentTerminals: z
            .array(
              z.object({
                requestId: qualificationRequestId,
                rootElapsedMs: z.number().min(0).max(10000).nullable(),
              }),
            )
            .max(128),
        }),
      }),
    )
    .length(3),
  components: z.object({
    control: componentSampleSchema("control"),
    provider: componentSampleSchema("provider"),
  }),
});
const controlPreflightSchema = z.strictObject({
  type: z.literal("control_preflight"),
  operations: z.strictObject({
    acquiring: z.literal(0),
    running: z.literal(0),
    debt: z.literal(0),
    unidentified: z.literal(0),
  }),
  clean: z.literal(true),
});
const quiescentSchema = z.strictObject({
  type: z.literal("quiescent"),
  durable: z.strictObject({
    operations: z.strictObject({ unsettled: z.literal(0), unknown: z.literal(0) }),
    provider: z.strictObject({ unsettled: z.literal(0) }),
    allocations: z
      .array(z.strictObject({ id: z.uuid(), state: z.literal("active"), units: z.literal(19) }))
      .length(3),
  }),
  activity: z.array(sourceActivityRowSchema).max(28),
  providerLocal: z.strictObject({
    active: z.literal(0),
    debt: z.literal(0),
    contractViolations: z.literal(0),
    firstContractViolation: z.null().optional(),
    businessCalls: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    mutations: z.strictObject({ active: z.literal(0), queued: z.literal(0) }),
  }),
});
function sampleTotals(sample) {
  const cpu = (value) => value.process.cpu.user + value.process.cpu.system;
  return {
    workers: sample.workers.reduce((sum, worker) => sum + cpu(worker), 0),
    control: cpu(sample.components.control),
    provider: cpu(sample.components.provider),
    rootCalls: sample.workers.reduce(
      (sum, worker) => sum + (worker.resources.postgres.businessByKind.root ?? 0),
      0,
    ),
    groupCalls: sample.workers.reduce(
      (sum, worker) => sum + (worker.resources.postgres.businessByKind.group ?? 0),
      0,
    ),
    authorizationCalls: sample.workers.reduce(
      (sum, worker) => sum + (worker.resources.postgres.businessByKind.authorization ?? 0),
      0,
    ),
    deliveryCalls: sample.workers.reduce(
      (sum, worker) => sum + worker.resources.delivery.businessRequests,
      0,
    ),
  };
}
const heapSchema = z.object({
  type: z.literal("retained_heap"),
  phase: z.enum(["baseline", "final"]),
  values: z
    .array(
      z.object({ generation: z.uuid(), heapUsedBytes: positive, garbageCollections: z.literal(2) }),
    )
    .length(3),
});
const retiredSchema = z.object({
  type: z.literal("retired"),
  proof: z.object({
    operations: z.object({ unsettled: z.literal(0), unknown: z.literal(0) }),
    provider: z.object({ unsettled: z.literal(0) }),
    allocations: z
      .array(z.object({ id: z.uuid(), state: z.literal("retired"), units: count }))
      .length(3),
  }),
});

const outcomeCounts = z.partialRecord(
  z.enum([
    "full",
    "partial",
    "failed",
    "rejected",
    "cancelled",
    "deadline",
    "interrupted",
    "invalid",
  ]),
  count,
);
const quantile = z
  .strictObject({
    lowerMs: z.number().finite().nonnegative().max(10000),
    upperMs: z.number().finite().nonnegative().max(10000),
    count: z.number().int().positive(),
  })
  .refine((value) => value.upperMs >= value.lowerMs && value.upperMs - value.lowerMs <= 0.100001);
const comparisonSchema = z.strictObject({
  variant: z.enum(["B", "C", "D"]),
  domain: z.enum(["catalog", "work"]),
  first: quantile,
  full: quantile,
  root: quantile,
  failures: count,
  attempts: z.number().int().positive(),
  rootCalls: count,
  groupCalls: count,
  authorizationCalls: count,
  deliveryCalls: count,
  httpBoundaries: count,
});
const summarySchema = z.strictObject({
  id: z.string().min(1).max(96),
  attempted: count,
  offered: count,
  dropped: z.literal(0),
  outcomes: outcomeCounts,
  cancellationIntended: count,
  cancellationFired: count,
  maxSchedulingLagMs: z.number().finite().nonnegative().max(100),
  actualActiveSeconds: positive.max(10000),
  comparison: z
    .strictObject({
      scope: z.literal("fixed-variant-balanced-domains"),
      variant: z.enum(["B", "C", "D"]),
      attempts: z.number().int().positive(),
      cpuMicrosecondsPerAttempt: positive,
      rssPeakBytes: positive,
      domains: z.array(comparisonSchema).length(2),
    })
    .nullable(),
  cpuMicroseconds: z.strictObject({ workers: count, control: count, provider: count }),
  cohorts: z
    .array(
      z.strictObject({
        key: z.string().regex(/^[BCD]:(?:catalog|work)$/u),
        attempts: count,
        outcomes: outcomeCounts,
        initialSamples: count,
        completeSamples: count,
        firstP95: quantile.nullable(),
        fullP95: quantile.nullable(),
      }),
    )
    .max(6),
});

/** Constant-size histograms and per-window bitsets; never retains the attempt/sample stream. */
export async function scanPerformanceJournal(reader, path, plans, workerArtifactHash, context) {
  check(Array.isArray(plans) && plans.length > 0 && plans.length <= 32, "FINAL_WINDOW_PLAN_BOUND");
  const windows = new Map();
  for (const plan of plans) {
    const size = plan.rate * plan.durationSeconds;
    check(
      Number.isSafeInteger(plan.rate) &&
        plan.rate > 0 &&
        plan.rate <= 120 &&
        Number.isSafeInteger(plan.durationSeconds) &&
        plan.durationSeconds > 0 &&
        plan.durationSeconds <= 7200,
      "FINAL_WINDOW_PLAN_BOUND",
    );
    check(
      Number.isSafeInteger(size) && size > 0 && size <= 864000 && !windows.has(plan.id),
      "FINAL_WINDOW_PLAN_BOUND",
    );
    windows.set(plan.id, {
      plan,
      seen: new Uint8Array(size),
      attempts: 0,
      intended: 0,
      fired: 0,
      boundaries: 0,
      outcomes: {},
      mixes: new Map(),
      tenants: [0, 0, 0, 0],
      first: new Quantiles(),
      full: new Quantiles(),
      summary: null,
      start: null,
      end: null,
      sampleFirst: null,
      sampleLast: null,
      sampleMaxGap: 0,
      cohorts: new Cohorts(plan.variant === "mixed" ? 0 : size),
      roots: new RootObservations(plan.variant === "mixed" ? 0 : size * 2),
      baselineTotals: null,
      finalTotals: null,
      rssPeakBytes: 0,
    });
  }
  let browserProfile;
  let browserTrafficStarted = false;
  let generations;
  let generationOrder;
  let lastSample;
  const pooledCohorts = new Cohorts();
  const pooledCosts = new Map();
  let dataset;
  let retired;
  let baseline;
  let final;
  let rssMax = -Infinity;
  let heapMax = -Infinity;
  let sampleCount = 0;
  let lastMonotonic = -Infinity;
  let firstMonotonic;
  let quiescentProof = false;
  let controlPreflight = false;
  let records = 0;
  const active = new Set();
  const gc = new Map();
  let sourceSettlement;
  let finalSourceAbsence;
  function boundGenerations(values) {
    check(
      generations &&
        Array.isArray(values) &&
        values.length === 3 &&
        new Set(values).size === 3 &&
        values.every((generation) => generations.has(generation)),
      "FINAL_OBSERVATION_BINDING",
    );
  }
  await reader.jsonl(path, (raw) => {
    const type = z.object({ type: z.string().max(64) }).parse(raw).type;
    if (["failure", "sampler_failure", "drop", "final_source_absence_failure"].includes(type)) {
      fail("FINAL_PERFORMANCE_FAILURE_RECORD");
    }
    if (["active_window_start", "active_window_end", "attempt"].includes(type)) {
      check(browserProfile, "FINAL_BROWSER_PROFILE_REQUIRED_BEFORE_TRAFFIC");
      browserTrafficStarted = true;
    }
    records += 1;

    if (type === "control_preflight") {
      // The runner proves a clean control ledger once, before any binding, sample or traffic.
      controlPreflightSchema.parse(raw);
      check(!controlPreflight && records === 1, "FINAL_CONTROL_PREFLIGHT_ORDER");
      controlPreflight = true;
    } else if (type === "browser_profile") {
      check(!browserProfile && !browserTrafficStarted, "FINAL_BROWSER_PROFILE_ORDER");
      browserProfile = performanceBrowserProfileSchema.parse(raw);
      referenceBrowserSchema.parse(context.browserArtifact);
      check(
        isDeepStrictEqual(browserProfile.artifact, context.browserArtifact),
        "FINAL_BROWSER_PROFILE_BINDING",
      );
    } else if (["active_window_start", "active_window_end"].includes(type)) {
      const value = z.object({ window: z.string(), monotonicMs: positive }).parse(raw);
      const window = windows.get(value.window);
      check(window, "FINAL_ACTIVE_WINDOW_BINDING");
      if (type === "active_window_start") {
        const metadata = z
          .object({
            durationSeconds: positive,
            measured: z.boolean(),
            rate: positive,
            cancellation: z.boolean(),
          })
          .parse(raw);
        check(
          metadata.durationSeconds === window.plan.durationSeconds &&
            metadata.measured === window.plan.measured &&
            metadata.rate === window.plan.rate &&
            metadata.cancellation === window.plan.cancellation,
          "FINAL_ACTIVE_WINDOW_BINDING",
        );
        check(
          window.start === null &&
            active.size === 0 &&
            [...gc.values()].every((action) => action.completed),
          "FINAL_ACTIVE_WINDOW_ORDER",
        );
        check(lastSample, "FINAL_WINDOW_BASELINE_SAMPLE_MISSING");
        window.roots.seed(lastSample.workers);
        window.baselineTotals = sampleTotals(lastSample);
        window.start = { ...value, ...metadata };
        quiescentProof = false;
        active.add(value.window);
      } else {
        check(
          window.start &&
            window.end === null &&
            active.has(value.window) &&
            value.monotonicMs > window.start.monotonicMs,
          "FINAL_ACTIVE_WINDOW_ORDER",
        );
        const observed = z
          .object({
            actualActiveSeconds: positive,
            offered: count,
            attempted: count,
            dropped: z.literal(0),
          })
          .parse(raw);
        check(
          Math.abs(
            observed.actualActiveSeconds - (value.monotonicMs - window.start.monotonicMs) / 1000,
          ) < 1e-9 &&
            observed.actualActiveSeconds >= window.plan.durationSeconds &&
            observed.offered === window.seen.length &&
            observed.attempted === observed.offered,
          "FINAL_ACTIVE_WINDOW_DURATION_OR_RATE",
        );
        window.end = {
          ...value,
          ...observed,
          observedLogicalQueriesPerSecond: observed.offered / observed.actualActiveSeconds,
        };
        active.delete(value.window);
      }
    } else if (["gc_invocation", "gc_completed"].includes(type)) {
      const value = z
        .object({
          generation: z.uuid(),
          phase: z.enum(["baseline", "final"]),
          monotonicMs: positive,
        })
        .parse(raw);
      check(generations?.has(value.generation) && active.size === 0, "FINAL_ACTIVE_GC_FORBIDDEN");
      const key = `${value.generation}/${value.phase}`;
      if (type === "gc_invocation") {
        check(quiescentProof, "FINAL_GC_QUIESCENCE_MISSING");
        quiescentProof = false;
        z.object({ requestedCollections: z.literal(2) }).parse(raw);
        check(!gc.has(key) && gc.size < 6, "FINAL_DUPLICATE_GC_ACTION");
        gc.set(key, { invocation: value, completed: null });
      } else {
        const action = gc.get(key);
        const observed = z
          .object({ garbageCollections: z.literal(2), heapUsedBytes: positive })
          .parse(raw);
        check(
          action && action.completed === null && value.monotonicMs >= action.invocation.monotonicMs,
          "FINAL_GC_COMPLETION_ORDER",
        );
        action.completed = { ...value, ...observed };
      }
    } else if (type === "retired_source_absence") {
      const value = z
        .object({
          monotonicMs: positive,
          sourceServerId: z.uuid(),
          database: z.literal("pqe_pro_source"),
          generations: z.array(z.uuid()).length(3),
          activity: z.array(z.never()).length(0),
        })
        .parse(raw);
      boundGenerations(value.generations);
      check(
        context &&
          value.sourceServerId === context.sourceId &&
          sourceSettlement === undefined &&
          active.size === 0,
        "FINAL_SOURCE_OBSERVATION_BINDING",
      );
      sourceSettlement = value;
    } else if (type === "final_source_absence") {
      const value = z
        .object({
          monotonicMs: positive,
          proof: z.strictObject({
            source_server_id: z.uuid(),
            database: z.literal("pqe_pro_source"),
            backends: z.literal(0),
            transactions: z.literal(0),
          }),
          scope: z.literal(
            "all other client backends in the exact owned source database after fixture close",
          ),
        })
        .parse(raw);
      check(
        context &&
          value.proof.source_server_id === context.sourceId &&
          sourceSettlement &&
          retired &&
          finalSourceAbsence === undefined &&
          active.size === 0 &&
          value.monotonicMs >= sourceSettlement.monotonicMs,
        "FINAL_SOURCE_OBSERVATION_ORDER",
      );
      finalSourceAbsence = value;
    } else if (type === "worker_bindings") {
      check(generations === undefined, "FINAL_DUPLICATE_WORKER_BINDING");
      const bindings = z
        .object({
          evidenceVersion: z.literal(evidenceVersion),
          workers: z
            .array(
              z.object({
                binding: z.object({
                  generation: z.uuid(),
                  artifactHash: digest,
                  containerId: digest,
                  runtimeId: z.string().min(1),
                }),
              }),
            )
            .length(3),
        })
        .parse(raw);
      check(
        workerArtifactHash === undefined ||
          bindings.workers.every((worker) => worker.binding.artifactHash === workerArtifactHash),
        "FINAL_WORKER_ARTIFACT_BINDING",
      );
      generationOrder = bindings.workers.map((worker) => worker.binding.generation);
      generations = new Set(generationOrder);
      check(generations.size === 3, "FINAL_DUPLICATE_WORKER_BINDING");
    } else if (type === "dataset") {
      check(dataset === undefined, "FINAL_DUPLICATE_DATASET");
      dataset = z
        .object({
          rows: z
            .array(
              z.strictObject({
                domain: z.enum(["catalog", "work"]),
                tenant_id: z.string().regex(/^tenant-[1-4]$/u),
                count: z.literal(25000),
              }),
            )
            .length(8),
        })
        .parse(raw).rows;
      check(
        new Set(dataset.map((row) => `${row.domain}/${row.tenant_id}`)).size === 8,
        "FINAL_DATASET_DISTRIBUTION",
      );
    } else if (type === "attempt") {
      const header = z.object({ window: z.string(), index: count }).parse(raw);
      const window = windows.get(header.window);
      check(
        window &&
          header.index < window.seen.length &&
          window.seen[header.index] === 0 &&
          window.summary === null,
        "FINAL_DUPLICATE_OR_LATE_ATTEMPT",
      );
      const expected = attemptAt(window.plan, header.index);
      for (const [key, value] of Object.entries(expected)) {
        check(raw[key] === value, "FINAL_ATTEMPT_PLAN_MISMATCH");
      }
      const selected = Object.fromEntries(
        Object.keys(attemptResultSchema.shape).map((key) => [key, raw[key]]),
      );
      const value = attemptResultSchema.parse(selected);
      check(
        !window.plan.measured || (baseline !== undefined && final === undefined),
        "FINAL_HEAP_PHASE_ORDER",
      );
      check(
        !unexpected(value, expected.cancellationIntent, window.plan.id.startsWith("stress-")),
        "FINAL_ATTEMPT_OUTCOME",
      );
      check(value.transportClose !== "failed", "FINAL_TRANSPORT_CLOSE_FAILED");
      window.cohorts.add(expected, value);
      window.seen[header.index] = 1;
      window.attempts++;
      window.intended += Number(expected.cancellationIntent);
      window.fired += Number(value.cancellationFired);
      window.boundaries += value.httpBoundaries;
      window.outcomes[value.outcome] = (window.outcomes[value.outcome] ?? 0) + 1;
      const mix = `${expected.variant}:${expected.domain}`;
      window.mixes.set(mix, (window.mixes.get(mix) ?? 0) + 1);
      window.tenants[expected.tenant - 1]++;
      if (value.firstMs !== null) {
        window.first.add(value.firstMs);
      }
      if (value.fullMs !== null && ["full", "partial", "failed"].includes(value.outcome)) {
        window.full.add(value.fullMs);
      }
    } else if (type === "window_summary") {
      const selected = { ...raw };
      delete selected.type;
      const summary = summarySchema.parse(selected);
      const window = windows.get(summary.id);
      check(
        window &&
          window.summary === null &&
          window.attempts === window.seen.length &&
          !window.seen.includes(0),
        "FINAL_WINDOW_COVERAGE",
      );
      check(
        summary.offered === window.attempts &&
          summary.attempted === window.attempts &&
          summary.dropped === 0 &&
          summary.cancellationIntended === window.intended &&
          summary.cancellationFired === window.fired &&
          isDeepStrictEqual(summary.outcomes, window.outcomes),
        "FINAL_WINDOW_AGGREGATE_MISMATCH",
      );
      check(
        positive.parse(summary.actualActiveSeconds) >= window.plan.durationSeconds,
        "FINAL_OBSERVED_DURATION",
      );
      check(
        isDeepStrictEqual(summary.cohorts, window.cohorts.summaries()),
        "FINAL_DOMAIN_COHORT_MISMATCH",
      );
      check(
        (summary.comparison !== null) === (window.plan.variant !== "mixed"),
        "FINAL_COMPARISON_COHORT_MISSING",
      );
      if (summary.comparison) {
        check(window.baselineTotals && window.finalTotals, "FINAL_WINDOW_COUNTERS_MISSING");
        window.cohorts.finish(window.roots.records);
        const domains = window.cohorts.comparisons(window.plan.variant);
        const delta = Object.fromEntries(
          Object.keys(window.finalTotals).map((key) => [
            key,
            window.finalTotals[key] - window.baselineTotals[key],
          ]),
        );
        check(
          Object.values(delta).every((value) => Number.isSafeInteger(value) && value >= 0),
          "FINAL_WINDOW_COUNTER_RESET",
        );
        for (const field of ["rootCalls", "groupCalls", "authorizationCalls", "deliveryCalls"]) {
          check(
            domains.reduce((sum, domain) => sum + domain[field], 0) === delta[field],
            "FINAL_BUSINESS_COUNTER_MISMATCH",
          );
        }
        const expectedComparison = {
          scope: "fixed-variant-balanced-domains",
          variant: window.plan.variant,
          attempts: window.attempts,
          cpuMicrosecondsPerAttempt: (delta.workers + delta.control) / window.attempts,
          rssPeakBytes: window.rssPeakBytes,
          domains,
        };
        check(
          isDeepStrictEqual(summary.comparison, expectedComparison) &&
            isDeepStrictEqual(summary.cpuMicroseconds, {
              workers: delta.workers,
              control: delta.control,
              provider: delta.provider,
            }) &&
            window.outcomes.full === window.attempts &&
            domains.every(
              (domain) =>
                domain.first.count === domain.attempts &&
                domain.full.count === domain.attempts &&
                domain.root.count === domain.attempts,
            ),
          "FINAL_COMPARISON_AGGREGATE_MISMATCH",
        );
        pooledCohorts.merge(window.cohorts);
        const cost = pooledCosts.get(window.plan.variant) ?? { attempts: 0, cpu: 0, rss: 0 };
        cost.attempts += window.attempts;
        cost.cpu += delta.workers + delta.control;
        cost.rss = Math.max(cost.rss, window.rssPeakBytes);
        pooledCosts.set(window.plan.variant, cost);
      }
      window.summary = summary;
    } else if (type === "operation_intents") {
      const proof = z
        .strictObject({
          type: z.literal("operation_intents"),
          window: z.string(),
          index: count,
          operations: z.unknown(),
        })
        .parse(raw);
      const window = windows.get(proof.window);
      check(
        window &&
          window.plan.variant !== "mixed" &&
          window.end &&
          window.summary === null &&
          window.attempts === window.seen.length &&
          generationOrder,
        "FINAL_INTENT_WITNESS_ORDER",
      );
      window.cohorts.attributeIntents(proof.index, proof.operations, generationOrder);
    } else if (type === "sample") {
      const value = sampleSchema.parse(raw);
      check(
        generations &&
          new Set(value.workers.map((worker) => worker.generation)).size === 3 &&
          value.workers.every((worker, index) => worker.generation === generationOrder[index]),
        "FINAL_SAMPLE_GENERATION",
      );
      validateSourceActivity(value.activity, generationOrder, "active");
      if (
        !value.workers.every(quiet) ||
        value.activity.some((backend) => backend.state !== "idle" || backend.in_transaction)
      ) {
        quiescentProof = false;
      }
      check(value.monotonicMs > lastMonotonic, "FINAL_SAMPLE_TIME_ORDER");
      firstMonotonic ??= value.monotonicMs;
      lastMonotonic = value.monotonicMs;
      sampleCount++;
      for (const window of windows.values()) {
        if (window.start && window.summary === null) {
          window.roots.observe(value.workers);
          window.finalTotals = sampleTotals(value);
          window.rssPeakBytes = Math.max(
            window.rssPeakBytes,
            ...value.workers.map((worker) => worker.process.memory.rss),
          );
        }
        if (
          window.start &&
          value.monotonicMs >= window.start.monotonicMs &&
          (!window.end || value.monotonicMs <= window.end.monotonicMs)
        ) {
          window.sampleFirst ??= value.monotonicMs;
          if (window.sampleLast !== null) {
            window.sampleMaxGap = Math.max(
              window.sampleMaxGap,
              value.monotonicMs - window.sampleLast,
            );
          }
          window.sampleLast = value.monotonicMs;
        }
      }
      lastSample = value;
      rssMax = Math.max(rssMax, ...value.workers.map((worker) => worker.process.memory.rss));
      heapMax = Math.max(heapMax, ...value.workers.map((worker) => worker.process.memory.heapUsed));
    } else if (type === "quiescent") {
      const value = quiescentSchema.parse(raw);
      check(generationOrder && active.size === 0, "FINAL_QUIESCENCE_ORDER");
      boundGenerations(value.durable.allocations.map((allocation) => allocation.id));
      validateSourceActivity(value.activity, generationOrder, "quiescent");
      check(lastSample && lastSample.workers.every(quiet), "FINAL_QUIESCENT_RESOURCE_OWNERSHIP");
      quiescentProof = true;
    } else if (type === "retained_heap") {
      const value = heapSchema.parse(raw);
      check(
        generations &&
          new Set(value.values.map((entry) => entry.generation)).size === 3 &&
          value.values.every((entry) => generations.has(entry.generation)),
        "FINAL_HEAP_GENERATION",
      );
      if (value.phase === "baseline") {
        check(
          baseline === undefined &&
            final === undefined &&
            [...windows.values()]
              .filter((window) => window.plan.measured)
              .every((window) => window.attempts === 0),
          "FINAL_HEAP_PHASE_ORDER",
        );
        baseline = value.values;
      } else {
        check(
          baseline !== undefined &&
            final === undefined &&
            [...windows.values()].every((window) => window.summary !== null),
          "FINAL_HEAP_PHASE_ORDER",
        );
        final = value.values;
      }
    } else if (type === "retired") {
      check(retired === undefined, "FINAL_DUPLICATE_RETIREMENT");
      retired = retiredSchema.parse(raw).proof;
      check(
        generations &&
          new Set(retired.allocations.map((entry) => entry.id)).size === 3 &&
          retired.allocations.every((entry) => generations.has(entry.id)),
        "FINAL_RETIREMENT_GENERATION",
      );
    } else {
      fail("FINAL_UNKNOWN_JOURNAL_RECORD");
    }
  });
  check(
    controlPreflight &&
      browserProfile &&
      dataset &&
      baseline &&
      final &&
      retired &&
      sampleCount >= 2 &&
      [...windows.values()].every((window) => window.summary !== null),
    "FINAL_JOURNAL_INCOMPLETE",
  );
  const intervalEvents = [...windows.values()].some((window) => window.start || window.end);
  const activeIntervalsVerified =
    intervalEvents &&
    [...windows.values()].every((window) => {
      check(
        window.start &&
          window.end &&
          window.sampleFirst !== null &&
          window.sampleLast !== null &&
          window.summary.actualActiveSeconds === window.end.actualActiveSeconds,
        "FINAL_ACTIVE_WINDOW_INCOMPLETE",
      );
      const sampleBound = limits.sampleIntervalMs + limits.sampleDeadlineMs;
      check(
        window.sampleFirst - window.start.monotonicMs <= sampleBound &&
          window.end.monotonicMs - window.sampleLast <= sampleBound &&
          window.sampleMaxGap <= sampleBound,
        "FINAL_ACTIVE_SAMPLE_COVERAGE",
      );
      return true;
    });
  let forcedGcDuringActive = null;
  if (gc.size > 0) {
    check(
      gc.size === 6 &&
        activeIntervalsVerified &&
        [...gc.values()].every((action) => action.completed),
      "FINAL_GC_INVENTORY_INCOMPLETE",
    );
    for (const action of gc.values()) {
      const values = action.completed.phase === "baseline" ? baseline : final;
      check(
        values.some(
          (value) =>
            value.generation === action.completed.generation &&
            value.heapUsedBytes === action.completed.heapUsedBytes &&
            value.garbageCollections === action.completed.garbageCollections,
        ),
        "FINAL_GC_HEAP_BINDING",
      );
      check(
        [...windows.values()].every(
          (window) =>
            action.completed.monotonicMs <= window.start.monotonicMs ||
            action.invocation.monotonicMs >= window.end.monotonicMs,
        ),
        "FINAL_ACTIVE_GC_FORBIDDEN",
      );
    }
    forcedGcDuringActive = false;
  }
  const retainedGrowth = Math.max(
    ...final.map((value) => {
      const before = baseline.find((entry) => entry.generation === value.generation);
      check(before, "FINAL_HEAP_GENERATION");
      return value.heapUsedBytes - before.heapUsedBytes;
    }),
  );
  return {
    pooledComparisons: [...pooledCosts]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([variant, cost]) => ({
        scope: "fixed-variant-balanced-domains",
        variant,
        attempts: cost.attempts,
        cpuMicrosecondsPerAttempt: cost.cpu / cost.attempts,
        rssPeakBytes: cost.rss,
        domains: pooledCohorts.comparisons(variant),
      })),
    windows: [...windows.values()].map((window) => ({
      summary: window.summary,
      tenants: window.tenants,
      mixCounts: Object.fromEntries(window.mixes),
      activeInterval:
        window.start && window.end
          ? {
              startMonotonicMs: window.start.monotonicMs,
              endMonotonicMs: window.end.monotonicMs,
              actualActiveSeconds: window.end.actualActiveSeconds,
              nominalRate: window.start.rate,
              observedLogicalQueriesPerSecond: window.end.observedLogicalQueriesPerSecond,
              firstSampleMonotonicMs: window.sampleFirst,
              lastSampleMonotonicMs: window.sampleLast,
              maximumSampleGapMs: window.sampleMaxGap,
            }
          : null,
    })),
    dataset,
    rssMaxBytes: rssMax,
    heapMaxBytes: heapMax,
    retainedHeapGrowthBytes: retainedGrowth,
    sampleCount,
    sampleSpanSeconds: (lastMonotonic - firstMonotonic) / 1000,
    retired,
    activeIntervalsVerified,
    forcedGcDuringActive,
    sourceSettlementVerified: sourceSettlement !== undefined && finalSourceAbsence !== undefined,
  };
}

export async function inspectPerformance(reader, directory, profile, mode, candidate) {
  const frozen = await reader.json(join(directory, "performance-frozen.json"));
  const result = await reader.json(join(directory, "performance-result.json"));
  check(
    frozen.diagnosticOnly !== true &&
      !Object.hasOwn(frozen, "diagnosticInstrumentation") &&
      !Object.hasOwn(frozen, "workerCpuObservation") &&
      !Object.hasOwn(frozen, "controlCpuObservation"),
    "FINAL_PERFORMANCE_DIAGNOSTIC_EXCLUDED",
  );
  referenceBrowserSchema.parse(frozen.referenceBrowser);
  referenceBrowserSchema.parse(candidate?.browserArtifact);
  check(
    isDeepStrictEqual(frozen.referenceBrowser, candidate.browserArtifact),
    "FINAL_PERFORMANCE_BROWSER_BINDING",
  );
  check(
    candidate &&
      frozen.evidenceVersion === evidenceVersion &&
      result.evidenceVersion === evidenceVersion &&
      frozen.runId === candidate.runId &&
      isDeepStrictEqual(frozen.candidateInputs, candidate.inputs) &&
      frozen.artifacts?.production === true &&
      frozen.artifacts.packageSha256 === candidate.packageSha256 &&
      frozen.control?.workerTransport === "owned_bridge" &&
      frozen.provider?.workerTransport === "owned_bridge" &&
      frozen.recordsPerDomain === 100000 &&
      frozen.tenants === 4 &&
      frozen.workers === 3 &&
      frozen.pageSize === 18 &&
      frozen.providerDelayMs === 600 &&
      isDeepStrictEqual(frozen.limits, limits),
    "FINAL_PERFORMANCE_FROZEN_BINDING",
  );
  const roles = ["worker", "control", "provider"].map((role) => frozen.artifacts[role]);
  parsePostgresResources(frozen.source?.resources, false);
  parsePostgresResources(frozen.control?.resources, true);
  parsePostgresSettings(frozen.source?.settings, false);
  const controlWalLayout =
    activeQualification.qualificationSet === "candidate-20261101-rc9" ||
    activeQualification.qualificationSet === "candidate-20261104-rc10"
      ? "sparse"
      : "recycled";
  parsePostgresSettings(frozen.control?.settings, true, "fdatasync", controlWalLayout);
  parseControlWriterWalPolicy(
    frozen.control?.writerWalPolicy,
    activeQualification.qualificationSet,
  );
  check(
    frozen.control?.id === activeQualification.ids.control &&
      frozen.source?.id === activeQualification.ids[profile],
    "FINAL_PERFORMANCE_SOURCE_IDENTITY",
  );

  check(
    roles.every(
      (role) =>
        role?.production === true &&
        digest.safeParse(role.artifactHash).success &&
        candidate.imageIds.includes(role.image),
    ) && new Set(roles.map((role) => role.image)).size === 3,
    "FINAL_PERFORMANCE_IMAGE_BINDING",
  );
  check(
    frozen.profile === profile &&
      frozen.mode === mode &&
      result.profile === profile &&
      result.mode === mode &&
      result.status === "passed" &&
      result.failure === null &&
      Array.isArray(result.violations) &&
      result.violations.length === 0,
    "FINAL_PERFORMANCE_NOT_PASSED",
  );
  check(
    mode !== "smoke" && isDeepStrictEqual(frozen.plan, campaign(mode)),
    "FINAL_PERFORMANCE_CAMPAIGN",
  );
  const observed = await scanPerformanceJournal(
    reader,
    join(directory, "performance.jsonl"),
    frozen.plan,
    frozen.artifacts.worker.artifactHash,
    {
      runId: candidate.runId,
      sourceId: frozen.source.id,
      major: profile === "pg17" ? 17 : 18,
      browserArtifact: candidate.browserArtifact,
    },
  );
  const browser = browserObservationSnapshotSchema.parse(
    await reader.json(join(directory, "browser-observations.json")),
  );
  const httpFailures = browser.resources.reduce((sum, resource) => sum + resource.responses, 0);
  const nonFullAttempts = observed.windows.reduce(
    (sum, window) =>
      sum +
      Object.entries(window.summary.outcomes).reduce(
        (count, [outcome, value]) => count + (outcome === "full" ? 0 : value),
        0,
      ),
    0,
  );
  check(
    browserObservationsClean(browser) && httpFailures <= nonFullAttempts,
    "FINAL_BROWSER_OBSERVATIONS_UNCONFIRMED",
  );
  check(
    isDeepStrictEqual(
      observed.windows.map((window) => window.summary),
      result.summaries,
    ),
    "FINAL_PERFORMANCE_RESULT_MISMATCH",
  );
  check(
    observed.rssMaxBytes <= 768 * 1024 * 1024 &&
      observed.heapMaxBytes <= 384 * 1024 * 1024 &&
      observed.retainedHeapGrowthBytes <= 16 * 1024 * 1024,
    "FINAL_PERFORMANCE_MEMORY_BOUND",
  );
  const comparisons = [];
  if (mode === "comparison") {
    for (const block of [1, 2]) {
      for (const repetition of [1, 2, 3]) {
        const byVariant = {};
        for (const variant of ["B", "C", "D"]) {
          const summary = result.summaries.find(
            (entry) => entry.id === `comparison-mixed-${block}-${repetition}-${variant}`,
          );
          check(
            summary?.comparison && summary.cancellationIntended === 0,
            "FINAL_COMPARISON_COHORT_MISSING",
          );
          byVariant[variant] = summary.comparison;
        }
        check(
          compareWindow(byVariant.B, byVariant.C, byVariant.D).length === 0,
          "FINAL_COMPARISON_GUARDRAIL",
        );
      }
    }
    const [b, c, d] = observed.pooledComparisons;
    check(b && c && d && compareWindow(b, c, d).length === 0, "FINAL_POOLED_COMPARISON_GUARDRAIL");
    for (const domain of ["catalog", "work"]) {
      const metrics = (window) => {
        const value = window.domains.find((entry) => entry.domain === domain);
        check(
          value && value.attempts === 5400 && window.attempts === 10800,
          "FINAL_COMPARISON_SAMPLE_COUNT",
        );
        return {
          firstP95Ms: value.first[value.variant === "C" ? "upperMs" : "lowerMs"],
          rootP95Ms: value.root[value.variant === "C" ? "upperMs" : "lowerMs"],
          fullP95Ms: value.full[value.variant === "C" ? "upperMs" : "lowerMs"],
          cpuPerAttemptMs: window.cpuMicrosecondsPerAttempt / 1000,
          rssBytes: window.rssPeakBytes,
          costScope: "whole-engine-fixed-variant-balanced-domains",
          latencySamples: value.attempts,
          businessCallsPerAttempt:
            (value.rootCalls + value.groupCalls + value.deliveryCalls) / value.attempts,
          failureSkipRate: value.failures / value.attempts,
          httpBoundaries: value.httpBoundaries / value.attempts,
          authBoundaries: value.authorizationCalls / value.attempts,
        };
      };
      comparisons.push({
        profile,
        domain: domain === "work" ? "work-items" : domain,
        b: metrics(b),
        c: metrics(c),
        d: metrics(d),
      });
    }
  }
  return {
    profile,
    mode,
    observed,
    comparisons,
    blockers: [
      ...(!observed.activeIntervalsVerified ? ["ACTIVE_INTERVAL_OBSERVATION_MISSING"] : []),
      ...(observed.forcedGcDuringActive !== false ? ["ACTIVE_GC_OBSERVATION_MISSING"] : []),
      ...(!observed.sourceSettlementVerified ? ["FINAL_SOURCE_ABSENCE_OBSERVATION_MISSING"] : []),
    ],
  };
}

function iso(value) {
  check(
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value),
    "FINAL_PIPELINE_TIME",
  );
  const time = Date.parse(value);
  check(Number.isFinite(time) && new Date(time).toISOString() === value, "FINAL_PIPELINE_TIME");
  return time;
}
export function validatePipeline(outcome, expected, currentSha256) {
  check(
    outcome.profile === "release" &&
      outcome.sourceSha256 === currentSha256 &&
      !outcome.failure &&
      digest.safeParse(outcome.packageSha256).success,
    "FINAL_PIPELINE_CANDIDATE",
  );
  check(
    Array.isArray(outcome.steps) && outcome.steps.length === expected.length,
    "FINAL_PIPELINE_INCOMPLETE",
  );
  z.uuid().parse(outcome.runId);
  let previous = iso(outcome.startedAt);
  for (const [index, step] of outcome.steps.entries()) {
    const required = expected[index];
    check(
      step.id === required.id &&
        step.command === required.command &&
        isDeepStrictEqual(step.args, required.args) &&
        step.sharedLock === required.sharedLock &&
        step.exitCode === 0,
      "FINAL_PIPELINE_STEP",
    );
    check(
      iso(step.startedAt) >= previous && iso(step.completedAt) >= iso(step.startedAt),
      "FINAL_PIPELINE_TIME",
    );
    previous = iso(step.completedAt);
  }
}

/** The immutable runner selection and both reporter destinations are part of native proof identity. */
export function validateNativeCommand(manifest, suite, directory, sourceFiles) {
  check(
    Object.hasOwn(suites, suite) && manifest.suite === suite && resolve(directory) === directory,
    "FINAL_NATIVE_COMMAND_BINDING",
  );
  const expected = [
    process.execPath,
    "--test",
    "--test-concurrency=1",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=./scripts/qualification/assertion-reporter.mjs",
    `--test-reporter-destination=${join(directory, "assertions.jsonl")}`,
    ...suites[suite],
  ];
  check(isDeepStrictEqual(manifest.command, expected), "FINAL_NATIVE_COMMAND_BINDING");
  for (const producer of [
    ...suites[suite],
    "tests/pro/suite-registry.mjs",
    "scripts/qualification/assertion-reporter.mjs",
  ]) {
    check(
      Object.hasOwn(manifest.sourceHashesFrozenBeforeRun ?? {}, producer) &&
        Object.hasOwn(sourceFiles, producer) &&
        digest.safeParse(manifest.sourceHashesFrozenBeforeRun[producer]).success &&
        sourceFiles[producer] === manifest.sourceHashesFrozenBeforeRun[producer],
      "FINAL_NATIVE_PRODUCER_BINDING",
    );
  }
}

export async function inspectReviewReceipt(reader, path, kind, binding) {
  check(
    ["independent-security", "explicit-base-attribution-review"].includes(kind),
    "FINAL_REVIEW_KIND",
  );
  const value = await reader.json(path);
  check(
    value.version === 1 &&
      value.kind === kind &&
      value.sourceSha256 === binding.sourceSha256 &&
      value.packageSha256 === binding.packageSha256 &&
      Array.isArray(value.imageIds) &&
      value.imageIds.length === 3 &&
      new Set(value.imageIds).size === 3 &&
      value.imageIds.every((id) => /^sha256:[a-f0-9]{64}$/u.test(id)) &&
      Array.isArray(value.evidence) &&
      value.evidence.length > 0 &&
      value.evidence.length <= 64 &&
      typeof value.reviewer === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9 ._@-]{0,127}$/u.test(value.reviewer),
    "FINAL_EXPLICIT_REVIEW_RECEIPT",
  );
  if (kind === "independent-security") {
    check(
      value.independentReview === true &&
        value.coverage === "complete-frozen-candidate" &&
        value.unresolvedBlockers === 0,
      "FINAL_SECURITY_REVIEW_INCOMPLETE",
    );
  } else {
    check(
      value.baseLicenseReviewPassed === true &&
        value.reviewerKind === "owner_engineering" &&
        value.scope === "bounded-technical-attribution" &&
        value.legalAssurance === false &&
        value.humanLegalReviewPassed === false &&
        value.pqeLicensing === "undecided" &&
        value.externalDistribution === "not_performed" &&
        digest.safeParse(value.baseAttributionManifestSha256).success,
      "FINAL_BASE_REVIEW_INCOMPLETE",
    );
  }
  if (kind === "explicit-base-attribution-review") {
    check(
      value.evidence.some((entry) => entry.sha256 === value.baseAttributionManifestSha256),
      "FINAL_BASE_ATTRIBUTION_EVIDENCE_MISSING",
    );
  }
  const seen = new Set();
  for (const entry of value.evidence) {
    check(!seen.has(entry.path), "FINAL_DUPLICATE_EVIDENCE");
    seen.add(entry.path);
    await reader.verify(entry);
  }
  return value;
}

/** Browser construction proof and pipeline-owned before/after scans bind every executed stage. */
export async function inspectPipelineBrowser(reader, outcome) {
  const browser = validateBrowserVerificationPair(
    outcome.referenceBrowserBefore,
    outcome.referenceBrowserAfter,
    outcome.runId,
  );
  check(
    iso(browser.before.startedAt) >= iso(outcome.startedAt) &&
      outcome.steps
        .filter((step) => step.id !== "final-receipts")
        .every(
          (step) =>
            iso(step.startedAt) >= iso(browser.before.completedAt) &&
            iso(step.completedAt) <= iso(browser.after.startedAt),
        ),
    "FINAL_PIPELINE_BROWSER_INTERVAL",
  );
  for (const proof of referenceBrowserProofs) {
    await reader.verify(proof);
  }
}

/** Exact verifier-owned copies are read; original artifact paths are provenance only. */
export async function inspectPipelineArtifacts(reader, directory, outcome, source) {
  const sourceIndex = z
    .strictObject({
      snapshotPath: z.string(),
      archivePath: z.string(),
      archiveSha256: digest,
      sourceSha256: digest,
      files: z.number().int().positive(),
    })
    .parse(outcome.sourceArtifact);
  check(
    sourceIndex.sourceSha256 === source.sha256 &&
      sourceIndex.files === Object.keys(source.files).length &&
      sourceIndex.snapshotPath === join(directory, "source") &&
      sourceIndex.archivePath === join(directory, "source.tar.gz"),
    "FINAL_SOURCE_ARTIFACT_INDEX",
  );
  await reader.verify({ path: sourceIndex.archivePath, sha256: sourceIndex.archiveSha256 });
  const selected = new Set();
  let visited = 0;
  async function visit(path) {
    check(++visited <= 32768, "FINAL_SOURCE_SNAPSHOT_BOUND");
    const target = await reader.path(path);
    const information = await lstat(target.absolute);
    if (information.isDirectory()) {
      for (const entry of await readdir(target.absolute)) {
        await visit(join(path, entry));
      }
    } else {
      check(
        information.isFile() && !information.isSymbolicLink() && selected.size < 32768,
        "FINAL_SOURCE_SNAPSHOT_KIND",
      );
      const name = relative(sourceIndex.snapshotPath, path).split("\\").join("/");
      check(
        Object.hasOwn(source.files, name) && !selected.has(name),
        "FINAL_SOURCE_SNAPSHOT_FILES",
      );
      await reader.verify({ path, sha256: source.files[name] });
      selected.add(name);
    }
  }
  await visit(sourceIndex.snapshotPath);
  check(selected.size === sourceIndex.files, "FINAL_SOURCE_SNAPSHOT_FILES");
  const packageIndex = z
    .strictObject({
      path: z.string(),
      manifestPath: z.string(),
      manifestSha256: digest,
      sha256: digest,
      evidencePath: z.string(),
    })
    .parse(outcome.packageArtifact);
  check(
    packageIndex.path.startsWith("artifacts/distribution/") &&
      packageIndex.manifestPath.startsWith("artifacts/distribution/") &&
      packageIndex.evidencePath === join(directory, "package.tgz") &&
      packageIndex.sha256 === outcome.packageSha256,
    "FINAL_PACKAGE_ARTIFACT_INDEX",
  );
  const packageManifestPath = join(directory, "package-manifest.json");
  await reader.verify({ path: packageManifestPath, sha256: packageIndex.manifestSha256 });
  const packageManifest = await reader.json(packageManifestPath);
  check(
    typeof packageManifest.filename === "string" &&
      /^[a-zA-Z0-9_.-]+\.tgz$/u.test(packageManifest.filename) &&
      packageIndex.manifestPath.endsWith("/manifest.json") &&
      packageIndex.path ===
        join(
          packageIndex.manifestPath.slice(0, -"manifest.json".length),
          packageManifest.filename,
        ) &&
      !packageIndex.path.split("/").some((part) => ["", ".", ".."].includes(part)),
    "FINAL_PACKAGE_PROVENANCE_PATH",
  );
  check(
    packageManifest.sha256 === outcome.packageSha256 &&
      packageManifest.private === true &&
      packageManifest.publication === "not performed",
    "FINAL_PACKAGE_MANIFEST_BINDING",
  );
  const bytes = await reader.bytes(packageIndex.evidencePath, 64 * MAX_JSON);
  check(
    reader.entries.get(packageIndex.evidencePath)?.sha256 === packageIndex.sha256,
    "FINAL_PACKAGE_HASH",
  );
  verifiedPackage(bytes, packageManifest);
  const imageIndex = z
    .strictObject({
      manifestPath: z.string(),
      manifestSha256: digest,
      checksumPath: z.string(),
      checksumSha256: digest,
      packageSha256: digest,
      baseAttributionManifestSha256: digest,
      images: z
        .array(
          z.strictObject({
            role: z.enum(["worker", "control", "provider"]),
            imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
            configId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
            artifactHash: digest,
          }),
        )
        .length(3),
    })
    .parse(outcome.imageArtifact);
  check(
    imageIndex.manifestPath.startsWith("artifacts/images/") &&
      imageIndex.checksumPath.startsWith("artifacts/images/") &&
      imageIndex.packageSha256 === outcome.packageSha256,
    "FINAL_IMAGE_ARTIFACT_INDEX",
  );
  const imageManifestPath = join(directory, "image-manifest.json");
  const checksumPath = join(directory, "image-SHA256SUMS");
  await reader.verify({ path: imageManifestPath, sha256: imageIndex.manifestSha256 });
  await reader.verify({ path: checksumPath, sha256: imageIndex.checksumSha256 });
  const images = validateProductionImageManifest(
    await reader.json(imageManifestPath, 4 * MAX_JSON),
  );
  check(
    imageIndex.manifestPath === `artifacts/images/${images.runId}/manifest.json` &&
      imageIndex.checksumPath === `artifacts/images/${images.runId}/SHA256SUMS`,
    "FINAL_IMAGE_PROVENANCE_PATH",
  );
  check(
    images.packageSha256 === outcome.packageSha256 &&
      images.baseAttribution.manifestSha256 === imageIndex.baseAttributionManifestSha256 &&
      isDeepStrictEqual(
        images.images.map(({ role, imageId, configId, artifactHash }) => ({
          role,
          imageId,
          configId,
          artifactHash,
        })),
        imageIndex.images,
      ),
    "FINAL_IMAGE_MANIFEST_BINDING",
  );
  const lines = (await reader.text(checksumPath)).trimEnd().split("\n");
  check(
    lines.filter((line) => line.endsWith("  manifest.json")).length === 1 &&
      lines.includes(`${imageIndex.manifestSha256}  manifest.json`),
    "FINAL_IMAGE_CHECKSUM_BINDING",
  );
  return { source: sourceIndex, package: packageIndex, packageManifest, images: imageIndex };
}

const gateId = z.string().regex(/^PRO-(?:0[1-9]|1[0-9]|2[0-5])$/u);
const obligationTuple = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^PRO-(?:0[1-9]|1[0-9]|2[0-5])\/[a-z0-9-]+$/u),
  stepId: z.string().min(1).max(128),
  producer: z.string().min(1).max(512),
  assertionId: z.string().min(1).max(512),
  proofKind: z.enum(["node-test", "typed-result"]),
});
const inventorySchema = z.strictObject({
  version: z.literal(1),
  gates: z
    .array(z.strictObject({ id: gateId, obligations: z.array(obligationTuple).min(1).max(256) }))
    .length(25),
});
const coveredTuple = obligationTuple.extend({
  status: z.literal("passed"),
  evidence: z.array(reference).min(1).max(64),
});
const coverageSchema = z.strictObject({
  version: z.literal(1),
  verificationRunId: z.uuid(),
  sourceSha256: digest,
  packageSha256: digest,
  imageManifestSha256: digest,
  gates: z
    .array(z.strictObject({ id: gateId, obligations: z.array(coveredTuple).min(1).max(256) }))
    .length(25),
});
const nodeAssertionSchema = z.strictObject({
  version: z.literal(1),
  event: z.enum(["test:pass", "test:fail"]),
  file: z.string().min(1).max(1024),
  name: z.string().min(1).max(512),
  status: z.enum(["passed", "failed", "skipped", "todo"]),
  nesting: count.max(64),
});
const typedProofs = Object.freeze({
  "artifact/private-package": {
    gate: "PRO-20",
    step: "private-package",
    producer: "scripts/package.mjs",
  },
  "artifact/production-images": {
    gate: "PRO-21",
    step: "reference-images",
    producer: "scripts/qualification/build-images.mjs",
  },
  "artifact/reference-fencing": {
    gate: "PRO-21",
    step: "release-image-conformance",
    producer: "tests/pro/image-conformance.test.ts",
  },
  "review/bounded-attribution": {
    gate: "PRO-21",
    step: "reference-images",
    producer: "scripts/qualification/build-images.mjs",
  },
  "operations/offline-observability": {
    gate: "PRO-19",
    step: "offline-observability",
    producer: "scripts/qualification/observability.mjs",
  },
  "performance/comparison-pg17": {
    gate: "PRO-22",
    step: "release-performance-pg17-comparison",
    producer: "tests/pro/performance/run.ts",
  },
  "performance/comparison-pg18": {
    gate: "PRO-22",
    step: "release-performance-pg18-comparison",
    producer: "tests/pro/performance/run.ts",
  },
  "performance/soak-pg17": {
    gate: "PRO-23",
    step: "release-performance-pg17-soak",
    producer: "tests/pro/performance/run.ts",
  },
  "performance/soak-pg18": {
    gate: "PRO-24",
    step: "release-performance-pg18-soak",
    producer: "tests/pro/performance/run.ts",
  },
  "review/independent-security": {
    gate: "PRO-25",
    step: "release-postgres-interruption-terminal",
    producer: "scripts/qualification/final-receipts.mjs",
  },
});
function uniqueReferences(values) {
  const selected = new Map();
  for (const entry of values) {
    const previous = selected.get(entry.path);
    check(!previous || previous.sha256 === entry.sha256, "FINAL_EVIDENCE_CONFLICT");
    selected.set(entry.path, entry);
  }
  return [...selected.values()];
}
function requireEvidence(reader, entries, paths) {
  for (const path of paths) {
    const expected = reader.entries.get(path);
    check(
      expected &&
        entries.some((entry) => entry.path === expected.path && entry.sha256 === expected.sha256),
      "FINAL_OBLIGATION_RAW_PROOF_MISSING",
    );
  }
}

/** Pure shared path contract; this helper performs no validation or I/O and grants no proof. */
export function typedProofRequiredPaths(assertionId, context) {
  const { directory, nativeRuns, reviews, reviewPaths } = context;
  check(Object.hasOwn(typedProofs, assertionId), "FINAL_TYPED_PROOF_NOT_ALLOWLISTED");
  if (assertionId === "artifact/private-package") {
    return [join(directory, "package.tgz"), join(directory, "package-manifest.json")];
  }
  if (assertionId === "artifact/production-images") {
    return [join(directory, "image-manifest.json"), join(directory, "image-SHA256SUMS")];
  }
  if (assertionId === "review/bounded-attribution") {
    return [reviewPaths.base, ...reviews.base.evidence.map((entry) => entry.path)];
  }
  if (assertionId === "review/independent-security") {
    return [reviewPaths.security, ...reviews.security.evidence.map((entry) => entry.path)];
  }
  if (assertionId === "artifact/reference-fencing") {
    const run = nativeRuns.get("release-image-conformance");
    check(run, "FINAL_IMAGE_CONFORMANCE_MISSING");
    return ["pg17", "pg18"].map((profile) =>
      join(run.directory, `${profile}-image-conformance.json`),
    );
  }
  if (assertionId === "operations/offline-observability") {
    check(typeof context.observabilityDirectory === "string", "FINAL_OBSERVABILITY_LINK");
    return [
      join(context.observabilityDirectory, "outcome.json"),
      join(directory, "offline-observability.log"),
    ];
  }
  const selected = /^performance\/(comparison|soak)-(pg17|pg18)$/u.exec(assertionId);
  check(selected, "FINAL_TYPED_PROOF_NOT_ALLOWLISTED");
  return (selected[1] === "comparison" ? ["comparison", "stress", "skew"] : ["soak"]).flatMap(
    (mode) => {
      const run = nativeRuns.get(`release-performance-${selected[2]}-${mode}`);
      check(run, "FINAL_TYPED_PERFORMANCE_UNCONFIRMED");
      return [
        "manifest.json",
        "outcome.json",
        "performance-frozen.json",
        "performance-result.json",
        "performance.jsonl",
        "browser-observations.json",
      ].map((name) => join(run.directory, name));
    },
  );
}

/** No expression/code evaluator: only these fixed source-owned proof implementations are callable. */
async function typedProof(reader, assertionId, context) {
  const { directory, artifacts, reviews, reviewPaths, nativeRuns, performance } = context;
  if (assertionId === "artifact/private-package") {
    return [join(directory, "package.tgz"), join(directory, "package-manifest.json")];
  }
  if (assertionId === "artifact/production-images") {
    return [join(directory, "image-manifest.json"), join(directory, "image-SHA256SUMS")];
  }
  if (assertionId === "review/bounded-attribution") {
    return [reviewPaths.base, ...reviews.base.evidence.map((entry) => entry.path)];
  }
  if (assertionId === "review/independent-security") {
    return [reviewPaths.security, ...reviews.security.evidence.map((entry) => entry.path)];
  }
  if (assertionId === "artifact/reference-fencing") {
    const run = nativeRuns.get("release-image-conformance");
    check(run, "FINAL_IMAGE_CONFORMANCE_MISSING");
    const paths = [];
    for (const profile of ["pg17", "pg18"]) {
      const path = join(run.directory, `${profile}-image-conformance.json`);
      const values = await reader.json(path);
      check(Array.isArray(values) && values.length <= 128, "FINAL_IMAGE_CONFORMANCE_SHAPE");
      const records = values.filter((value) => value.productionRoleImagesBoundToReceipts === true);
      check(
        records.length === 1 &&
          records[0].packageSha256 === artifacts.package.sha256 &&
          Array.isArray(records[0].receipts) &&
          records[0].receipts.length === 5,
        "FINAL_IMAGE_FENCING_PROOF",
      );
      const hashes = new Set(records[0].receipts.map((receipt) => receipt.artifactHash));
      check(
        new Set(records[0].receipts.map((receipt) => receipt.generation)).size === 5 &&
          new Set(records[0].receipts.map((receipt) => receipt.containerId)).size === 5 &&
          artifacts.images.images.every(
            (image) =>
              records[0].receipts.filter((receipt) => receipt.artifactHash === image.artifactHash)
                .length === (image.role === "worker" ? 3 : 1),
          ),
        "FINAL_IMAGE_FENCING_CARDINALITY",
      );
      check(
        hashes.size === 3 &&
          artifacts.images.images.every((image) => hashes.has(image.artifactHash)),
        "FINAL_IMAGE_FENCING_BINDING",
      );
      for (const receipt of records[0].receipts) {
        z.object({
          generation: z.uuid(),
          containerId: digest,
          runtimeId: z.string().min(1).max(128),
          artifactHash: digest,
          action: z.enum(["fenced", "quiescent"]),
          proof: z.string().min(1).max(4096),
        }).parse(receipt);
      }
      check(
        values.some(
          (value) => value.finalSourceBackends === 0 && value.finalControlProviderBackends === 0,
        ),
        "FINAL_IMAGE_FINAL_CLEANUP",
      );
      paths.push(path);
    }
    return paths;
  }
  if (assertionId === "operations/offline-observability") {
    const log = await reader.text(join(directory, "offline-observability.log"));
    const matches = [
      ...log.matchAll(/^\[pqe\] offline observability passed; evidence: ([^\r\n]+)$/gmu),
    ];
    check(matches.length === 1, "FINAL_OBSERVABILITY_LINK");
    const path = join((await reader.path(matches[0][1])).path, "outcome.json");
    const value = await reader.json(path);
    check(
      value.passed === true &&
        value.cleanupConfirmed === true &&
        value.image?.id ===
          "sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2" &&
        Array.isArray(value.steps) &&
        isDeepStrictEqual(
          value.steps.map((step) => [step.id, step.passed]),
          [
            ["version", true],
            ["rules", true],
            ["config", true],
            ["evaluation", true],
          ],
        ),
      "FINAL_OBSERVABILITY_PROOF",
    );
    check(
      value.sourceHashes &&
        Object.keys(value.sourceHashes).length >= 8 &&
        Object.entries(value.sourceHashes).every(
          ([file, hash]) => context.source.files[file] === hash,
        ),
      "FINAL_OBSERVABILITY_SOURCE",
    );
    return [path, join(directory, "offline-observability.log")];
  }
  const selected = /^performance\/(comparison|soak)-(pg17|pg18)$/u.exec(assertionId);
  check(selected, "FINAL_TYPED_PROOF_NOT_ALLOWLISTED");
  const modes = selected[1] === "comparison" ? ["comparison", "stress", "skew"] : ["soak"];
  const paths = [];
  for (const mode of modes) {
    const run = performance.find((value) => value.profile === selected[2] && value.mode === mode);
    check(run && run.blockers.length === 0, "FINAL_TYPED_PERFORMANCE_UNCONFIRMED");
    const native = nativeRuns.get(`release-performance-${selected[2]}-${mode}`);
    check(native, "FINAL_TYPED_PERFORMANCE_UNCONFIRMED");
    paths.push(
      ...[
        "manifest.json",
        "outcome.json",
        "performance-frozen.json",
        "performance-result.json",
        "performance.jsonl",
        "browser-observations.json",
      ].map((name) => join(native.directory, name)),
    );
  }
  return paths;
}

export async function inspectObligationCoverage(reader, outcome, context) {
  const index = z
    .strictObject({
      inventoryPath: z.literal("ops/ci/gate-obligations.json"),
      inventoryEvidencePath: z.string(),
      inventorySha256: digest,
      coveragePath: z.string(),
      coverageSha256: digest,
    })
    .parse(outcome.obligationIndex);
  check(
    index.inventoryEvidencePath === join(context.directory, "gate-obligations.json") &&
      index.coveragePath === join(context.directory, "gate-coverage.json") &&
      context.source.files[index.inventoryPath] === index.inventorySha256,
    "FINAL_OBLIGATION_INDEX_BINDING",
  );
  await reader.verify({ path: index.inventoryEvidencePath, sha256: index.inventorySha256 });
  await reader.verify({ path: index.coveragePath, sha256: index.coverageSha256 });
  const inventory = inventorySchema.parse(await reader.json(index.inventoryEvidencePath));
  const coverage = coverageSchema.parse(await reader.json(index.coveragePath));
  check(
    coverage.verificationRunId === outcome.runId &&
      coverage.sourceSha256 === outcome.sourceSha256 &&
      coverage.packageSha256 === outcome.packageSha256 &&
      coverage.imageManifestSha256 === context.artifacts.images.manifestSha256,
    "FINAL_OBLIGATION_CANDIDATE",
  );
  const expected = new Map();
  const gateIds = new Set();
  const requiredTyped = new Set(Object.keys(typedProofs));
  const steps = new Map(outcome.steps.map((step) => [step.id, step]));
  for (const gate of inventory.gates) {
    check(!gateIds.has(gate.id), "FINAL_DUPLICATE_GATE");
    gateIds.add(gate.id);
    for (const tuple of gate.obligations) {
      check(
        tuple.id.startsWith(gate.id + "/") &&
          !expected.has(tuple.id) &&
          expected.size < 2048 &&
          steps.has(tuple.stepId) &&
          Object.hasOwn(context.source.files, tuple.producer),
        "FINAL_OBLIGATION_INVENTORY",
      );
      if (tuple.proofKind === "typed-result") {
        const spec = typedProofs[tuple.assertionId];
        check(
          spec &&
            spec.gate === gate.id &&
            spec.step === tuple.stepId &&
            spec.producer === tuple.producer,
          "FINAL_TYPED_PROOF_NOT_ALLOWLISTED",
        );
        requiredTyped.delete(tuple.assertionId);
      }
      expected.set(tuple.id, { gate: gate.id, tuple });
    }
  }
  check(requiredTyped.size === 0, "FINAL_REQUIRED_TYPED_PROOF_MISSING");
  const matched = new Set();
  context.validatedTyped = new Set();
  const nodeGroups = new Map();
  const gates = new Map();
  for (const gate of coverage.gates) {
    check(gateIds.has(gate.id) && !gates.has(gate.id), "FINAL_DUPLICATE_OR_FOREIGN_GATE");
    const evidence = [];
    for (const item of gate.obligations) {
      const { status, evidence: references, ...tuple } = item;
      check(
        status === "passed" &&
          !matched.has(tuple.id) &&
          expected.get(tuple.id)?.gate === gate.id &&
          isDeepStrictEqual(expected.get(tuple.id)?.tuple, tuple),
        "FINAL_OBLIGATION_TUPLE",
      );
      matched.add(tuple.id);
      const paths = new Set();
      for (const entry of references) {
        check(!paths.has(entry.path), "FINAL_DUPLICATE_EVIDENCE");
        paths.add(entry.path);
        await reader.verify(entry);
      }
      evidence.push(...references);
      if (tuple.proofKind === "typed-result") {
        requireEvidence(reader, references, await typedProof(reader, tuple.assertionId, context));
        context.validatedTyped.add(tuple.assertionId);
      } else {
        let group = nodeGroups.get(tuple.stepId);
        if (!group) {
          group = [];
          nodeGroups.set(tuple.stepId, group);
        }
        group.push({ tuple, references });
      }
    }
    gates.set(gate.id, uniqueReferences(evidence));
  }
  check(
    matched.size === expected.size && gates.size === 25,
    "FINAL_OBLIGATION_COVERAGE_INCOMPLETE",
  );
  for (const [stepId, items] of nodeGroups) {
    const native = context.nativeRuns.get(stepId);
    let report;
    if (native) {
      report = join(native.directory, "assertions.jsonl");
    } else {
      const allowed = [
        join(context.directory, `${stepId}-assertions.jsonl`),
        join(context.directory, `${stepId}.assertions.jsonl`),
      ];
      const candidates = uniqueReferences(items.flatMap((item) => item.references)).filter(
        (entry) => allowed.includes(entry.path),
      );
      check(candidates.length === 1, "FINAL_NODE_REPORT_LOCATION");
      report = candidates[0].path;
    }
    const targets = new Map();
    for (const item of items) {
      requireEvidence(reader, item.references, [report]);
      const key = JSON.stringify([item.tuple.producer, item.tuple.assertionId]);
      if (!targets.has(key)) {
        targets.set(key, { found: false });
      }
    }
    const seenRecords = new Set();
    await reader.jsonl(
      report,
      (raw) => {
        const value = nodeAssertionSchema.parse(raw);
        check(
          Object.hasOwn(context.source.files, value.file) &&
            value.event === "test:pass" &&
            value.status === "passed",
          "FINAL_NODE_ASSERTION_NOT_PASSED",
        );
        const key = JSON.stringify([value.file, value.name]);
        check(!seenRecords.has(key), "FINAL_DUPLICATE_NODE_ASSERTION");
        seenRecords.add(key);
        const target = targets.get(key);
        if (target) {
          check(!target.found, "FINAL_DUPLICATE_NODE_ASSERTION");
          target.found = true;
        }
      },
      { maximumBytes: 64 * MAX_JSON, maximumRecords: 32768 },
    );
    check(
      [...targets.values()].every((target) => target.found),
      "FINAL_NODE_ASSERTION_MISSING",
    );
  }
  const common = [
    reader.entries.get(index.inventoryEvidencePath),
    reader.entries.get(index.coveragePath),
  ];
  return [...gates]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, evidence]) => {
      const entries = uniqueReferences([...evidence, ...common]);
      check(entries.length <= 64, "FINAL_GATE_EVIDENCE_BOUND");
      return { id, status: "passed", evidence: entries };
    });
}

function quantitativeReceipt(context, gates) {
  const byId = new Map(gates.map((gate) => [gate.id, gate]));
  const workload = byId.get("PRO-22");
  const observedDataset = context.performance[0].observed.dataset;
  check(
    context.performance.every((run) => isDeepStrictEqual(run.observed.dataset, observedDataset)),
    "FINAL_DATASET_PROFILE_MISMATCH",
  );
  const tenants = new Set(observedDataset.map((row) => row.tenant_id));
  const counts = new Set(observedDataset.map((row) => row.count));
  const comparisonWindow = context.performance
    .find((run) => run.mode === "comparison")
    .observed.windows.find((window) => window.summary.comparison !== null);
  const stressRuns = context.performance.filter((run) => run.mode === "stress");
  const stressRates = stressRuns.map((run) =>
    run.observed.windows
      .filter((window) => window.summary.id.startsWith("stress-"))
      .map((window) => window.activeInterval.nominalRate),
  );
  check(
    stressRates.length === 2 && isDeepStrictEqual(stressRates[0], stressRates[1]),
    "FINAL_STRESS_PROFILE_MISMATCH",
  );
  const stressSteps = [...new Set(stressRates[0])];
  const repetitions = new Set(
    stressSteps.map((rate) => stressRates[0].filter((value) => value === rate).length),
  );
  check(counts.size === 1 && repetitions.size === 1, "FINAL_WORKLOAD_CARDINALITY");
  const balancedMix = context.performance.every((run) =>
    run.observed.windows.every((window) => {
      const fixed = window.summary.comparison !== null;
      const expected = fixed ? 2 : 6;
      return (
        Object.keys(window.mixCounts).length === expected &&
        Object.values(window.mixCounts).every(
          (value) => value * expected === window.summary.attempted,
        )
      );
    }),
  );
  const skew = context.performance.filter((run) => run.mode === "skew");
  const skewPassed =
    skew.length === 2 &&
    skew.every(
      (run) =>
        run.blockers.length === 0 &&
        run.observed.windows
          .filter((window) => window.summary.id === "tenant-skew-90-percent")
          .every(
            (window) =>
              window.tenants[0] * 10 === window.summary.attempted * 9 &&
              window.tenants.slice(1).every((value) => value * 30 === window.summary.attempted),
          ),
    );
  Object.assign(workload, {
    recordsPerDomain: observedDataset
      .filter((row) => row.domain === "catalog")
      .reduce((sum, row) => sum + row.count, 0),
    tenants: tenants.size,
    recordsPerTenantPerDomain: [...counts][0],
    nominalLogicalQueriesPerSecond: comparisonWindow.activeInterval.nominalRate,
    stressSteps,
    repetitions: [...repetitions][0],
    balancedDomainAndVariantMix: balancedMix,
    tenantSkewCampaignPassed: skewPassed,
    comparisons: context.performance
      .filter((run) => run.mode === "comparison")
      .flatMap((run) => run.comparisons),
  });
  for (const [id, profile] of [
    ["PRO-23", "pg17"],
    ["PRO-24", "pg18"],
  ]) {
    const run = context.performance.find(
      (value) => value.profile === profile && value.mode === "soak",
    );
    check(run && run.blockers.length === 0, "FINAL_SOAK_OBSERVATION_MISSING");
    const window = run.observed.windows.find((value) => value.summary.id === "soak-7200s");
    check(
      window?.activeInterval &&
        run.observed.activeIntervalsVerified &&
        run.observed.forcedGcDuringActive === false &&
        run.observed.sourceSettlementVerified,
      "FINAL_SOAK_OBSERVATION_MISSING",
    );
    Object.assign(byId.get(id), {
      profile,
      activeSeconds: window.activeInterval.actualActiveSeconds,
      uninterrupted: run.observed.activeIntervalsVerified,
      forcedGcDuringActive: run.observed.forcedGcDuringActive,
      sourceSettlementVerified: run.observed.sourceSettlementVerified,
      nominalLogicalQueriesPerSecond: window.activeInterval.nominalRate,
      cancellationIntentAndOutcomesRecorded:
        window.summary.cancellationIntended > 0 &&
        window.summary.cancellationFired <= window.summary.cancellationIntended &&
        Object.values(window.summary.outcomes).reduce((sum, value) => sum + value, 0) ===
          window.summary.attempted,
      outcomeClassificationFrozen:
        Object.hasOwn(context.source.files, "tests/pro/performance/model.ts") &&
        Object.hasOwn(context.source.files, "tests/pro/performance/browser-entry.tsx"),
      rssMaxBytes: run.observed.rssMaxBytes,
      heapMaxBytes: run.observed.heapMaxBytes,
      retainedHeapGrowthBytes: run.observed.retainedHeapGrowthBytes,
    });
  }
  Object.assign(byId.get("PRO-21"), {
    productionImageConformance:
      context.validatedTyped.has("artifact/production-images") &&
      context.validatedTyped.has("artifact/reference-fencing"),
    trustedFencerBoundToImages: context.validatedTyped.has("artifact/reference-fencing"),
    baseLicenseReviewPassed: context.reviews.base.baseLicenseReviewPassed,
    imagePackageSha256: context.artifacts.package.sha256,
    imageIds: context.artifacts.images.images.map((image) => image.imageId),
  });
  Object.assign(byId.get("PRO-25"), {
    independentReview: context.reviews.security.independentReview,
    unresolvedBlockers: context.reviews.security.unresolvedBlockers,
  });
  const value = {
    version: 1,
    sourceSha256: context.source.sha256,
    packageSha256: context.artifacts.package.sha256,
    gates,
  };
  validateFinalGates(value, value.sourceSha256, value.packageSha256);
  return value;
}

/** Exclusive atomic link publication; an existing receipt is never replaced or deleted. */
export async function publishFinalReceipt(
  inspected,
  { root = project, sourceCheck = sourceManifest } = {},
) {
  check(
    inspected.ready === true && inspected.blockers.length === 0 && inspected.receipt,
    "FINAL_COLLECTOR_OBSERVATIONS_UNCONFIRMED",
  );
  validateFinalGates(inspected.receipt, inspected.sourceSha256, inspected.packageSha256);
  check((await sourceCheck()).sha256 === inspected.sourceSha256, "FINAL_SOURCE_STALE");
  const reader = new EvidenceReader(root);
  for (const entry of uniqueReferences(inspected.receipt.gates.flatMap((gate) => gate.evidence))) {
    await reader.verify(entry);
  }
  const directory = resolve(root, "docs/release");
  check(
    (await realpath(directory)) === directory && (await lstat(directory)).isDirectory(),
    "FINAL_PUBLICATION_DIRECTORY",
  );
  const target = join(directory, "final-gates.json");
  const temporary = join(directory, `.final-gates-${randomUUID()}.tmp`);
  const bytes = Buffer.from(JSON.stringify(inspected.receipt, null, 2) + "\n");
  check(bytes.length <= MAX_JSON, "FINAL_RECEIPT_SIZE");
  const file = await open(temporary, "wx", 0o600);
  const temporaryIdentity = await file.stat();
  let created = true;
  try {
    await file.writeFile(bytes);
    await file.sync();
    check((await sourceCheck()).sha256 === inspected.sourceSha256, "FINAL_SOURCE_STALE");
    try {
      await link(temporary, target);
    } catch (error) {
      if (error?.code === "EEXIST") {
        fail("FINAL_RECEIPT_ALREADY_EXISTS");
      }
      fail("FINAL_RECEIPT_PUBLICATION_FAILED");
    }
    await unlink(temporary);
    created = false;
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } catch {
      fail("FINAL_PUBLICATION_DURABILITY_UNCONFIRMED");
    } finally {
      await parent.close();
    }
    return {
      path: "docs/release/final-gates.json",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    await file.close();
    if (created) {
      const current = await lstat(temporary);
      check(
        current.isFile() &&
          current.dev === temporaryIdentity.dev &&
          current.ino === temporaryIdentity.ino,
        "FINAL_TEMPORARY_OWNERSHIP_UNCONFIRMED",
      );
      await unlink(temporary);
    }
  }
}

/** Current producer gaps are explicit blockers, never synthesized success fields. */
export async function inspectFinalEvidence(
  { directory, security, baseReview },
  { root = project, currentSource } = {},
) {
  const reader = new EvidenceReader(root);
  const target = await reader.path(directory);
  check((await lstat(target.absolute)).isDirectory(), "FINAL_VERIFICATION_DIRECTORY");
  const source = await reader.json(join(target.path, "source-manifest.json"));
  check(
    currentSource &&
      source.sha256 === currentSource.sha256 &&
      isDeepStrictEqual(source.files, currentSource.files),
    "FINAL_SOURCE_STALE",
  );
  const outcome = await reader.json(join(target.path, "outcome.json"));
  // Exact resolved arguments remain part of prerequisite identity; artifact copies are validated below.
  const base = outcome.steps?.find((step) => step.id === "reference-images")?.args?.[4];
  const distribution = outcome.steps?.find((step) => step.id === "reference-images")?.args?.[2];
  check(
    typeof base === "string" && typeof distribution === "string",
    "FINAL_PIPELINE_ARTIFACT_LINK_MISSING",
  );
  const planned = verificationPlan("release", base, distribution).map((step) => ({
    ...step,
    args: step.args.map((argument) =>
      argument === "<verification-evidence-directory>" ? target.path : argument,
    ),
  }));
  const expected =
    planned.at(-1)?.id === "final-receipts" && outcome.steps.length === planned.length - 1
      ? planned.slice(0, -1)
      : planned;
  validatePipeline(outcome, expected, currentSource.sha256);
  for (const step of outcome.steps) {
    await reader.text(join(target.path, `${step.id}.log`));
  }
  await inspectPipelineBrowser(reader, outcome);
  const artifacts = await inspectPipelineArtifacts(reader, target.path, outcome, source);
  const reviews = {
    security: await inspectReviewReceipt(reader, security, "independent-security", outcome),
    base: await inspectReviewReceipt(
      reader,
      baseReview,
      "explicit-base-attribution-review",
      outcome,
    ),
  };
  check(
    isDeepStrictEqual([...reviews.security.imageIds].sort(), [...reviews.base.imageIds].sort()),
    "FINAL_REVIEW_IMAGE_MISMATCH",
  );
  check(
    isDeepStrictEqual(
      [...reviews.security.imageIds].sort(),
      artifacts.images.images.map((image) => image.imageId).sort(),
    ) &&
      reviews.base.baseAttributionManifestSha256 === artifacts.images.baseAttributionManifestSha256,
    "FINAL_REVIEW_ARTIFACT_BINDING",
  );
  const runs = [];
  const nativeRuns = new Map();
  const directories = new Set();
  for (const step of outcome.steps.filter((entry) => /^(?:native|release)-/u.test(entry.id))) {
    const suite = step.args.at(-1);
    const log = await reader.text(join(target.path, `${step.id}.log`));
    const matches = [
      ...log.matchAll(/^\[pqe\] ([a-z0-9-]+) passed; evidence: ([^\r\n]+)$/gmu),
    ].filter((match) => match[1] === suite);
    check(matches.length === 1, "FINAL_NATIVE_EVIDENCE_LINK");
    const selected = await reader.path(matches[0][2]);
    check(!directories.has(selected.path), "FINAL_DUPLICATE_EVIDENCE");
    directories.add(selected.path);
    const manifest = await reader.json(join(selected.path, "manifest.json"));
    const native = await reader.json(join(selected.path, "outcome.json"));
    check(
      manifest.environment?.qualificationSet === activeQualification.qualificationSet &&
        manifest.suite === suite &&
        manifest.runId === native.runId &&
        native.passed === true &&
        native.exitCode === 0 &&
        Array.isArray(native.sourceDrift) &&
        native.sourceDrift.length === 0 &&
        iso(manifest.startedAt) >= iso(step.startedAt) &&
        iso(native.completedAt) <= iso(step.completedAt),
      "FINAL_NATIVE_OUTCOME",
    );
    check(
      manifest.sourceHashesFrozenBeforeRun &&
        Object.keys(manifest.sourceHashesFrozenBeforeRun).length >= 50,
      "FINAL_NATIVE_SOURCE_BINDING",
    );
    if (requiresReferenceBrowser(suite)) {
      const browser = validateBrowserVerificationPair(
        manifest.referenceBrowser,
        native.referenceBrowser,
        manifest.runId,
      );
      check(
        iso(browser.before.startedAt) >= iso(step.startedAt) &&
          iso(browser.before.completedAt) <= iso(manifest.startedAt) &&
          iso(browser.after.completedAt) <= iso(native.completedAt),
        "FINAL_NATIVE_BROWSER_INTERVAL",
      );
    }
    validateNativeCommand(manifest, suite, selected.absolute, currentSource.files);
    for (const [path, hash] of Object.entries(manifest.sourceHashesFrozenBeforeRun)) {
      if (path.startsWith("dist/")) {
        check(
          artifacts.packageManifest.compiledHashes[path] === hash,
          "FINAL_NATIVE_COMPILED_BINDING",
        );
      } else {
        check(currentSource.files[path] === hash, "FINAL_NATIVE_SOURCE_BINDING");
      }
    }
    nativeRuns.set(step.id, { directory: selected.path, manifest, outcome: native });
    const performance = /^performance-(pg17|pg18)-(comparison|stress|skew|soak)$/u.exec(suite);
    if (performance) {
      const value = await inspectPerformance(
        reader,
        selected.path,
        performance[1],
        performance[2],
        {
          runId: manifest.runId,
          inputs: manifest.sourceHashesFrozenBeforeRun,
          browserArtifact: manifest.referenceBrowser.artifact,
          packageSha256: outcome.packageSha256,
          imageIds: reviews.security.imageIds,
        },
      );
      runs.push(value);
    }
  }
  check(
    runs.length === 8 && new Set(runs.map((run) => `${run.profile}/${run.mode}`)).size === 8,
    "FINAL_PERFORMANCE_MATRIX_INCOMPLETE",
  );
  const context = {
    directory: target.path,
    source,
    artifacts,
    reviews,
    reviewPaths: {
      security: (await reader.path(security)).path,
      base: (await reader.path(baseReview)).path,
    },
    nativeRuns,
    performance: runs,
  };
  const blockers = [...new Set(runs.flatMap((run) => run.blockers))];
  let receipt;
  if (outcome.obligationIndex === undefined) {
    blockers.push("EXECUTABLE_GATE_OBLIGATION_COVERAGE_MISSING");
  } else {
    const gates = await inspectObligationCoverage(reader, outcome, context);
    if (blockers.length === 0) {
      receipt = quantitativeReceipt(context, gates);
    }
  }
  return {
    version: 1,
    ready: receipt !== undefined,
    execution: "inspection only",
    ...(receipt ? { receipt } : {}),
    sourceSha256: outcome.sourceSha256,
    packageSha256: outcome.packageSha256,
    verificationRunId: outcome.runId,
    artifactBindings: {
      source: artifacts.source,
      package: artifacts.package,
      images: artifacts.images,
    },
    blockers,
    performance: runs,
    evidence: [...reader.entries.values()],
  };
}

export async function main(args) {
  const execute = args.includes("--execute");
  const values = args.filter((value) => value !== "--execute");
  check(
    args.filter((value) => value === "--execute").length <= 1 &&
      values.length === 6 &&
      values[0] === "--verification" &&
      values[2] === "--security" &&
      values[4] === "--base-review",
    "FINAL_COLLECTOR_ARGUMENTS",
  );
  const currentSource = await sourceManifest();
  const inspected = await inspectFinalEvidence(
    { directory: values[1], security: values[3], baseReview: values[5] },
    { currentSource },
  );
  process.stdout.write(JSON.stringify(inspected, null, 2) + "\n");
  if (execute) {
    check(
      inspected.ready && inspected.blockers.length === 0 && inspected.receipt,
      "FINAL_COLLECTOR_OBSERVATIONS_UNCONFIRMED",
    );
    validateFinalGates(inspected.receipt, currentSource.sha256, inspected.packageSha256);
    const publication = await publishFinalReceipt(inspected);
    process.stdout.write(JSON.stringify({ publication }) + "\n");
  }
  return inspected;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const code =
      error instanceof Error && /^FINAL_[A-Z0-9_]{1,96}$/u.test(error.message)
        ? error.message
        : "FINAL_COLLECTOR_INVALID_OR_UNAVAILABLE_EVIDENCE";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
