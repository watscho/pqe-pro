import { browserVerificationSchema } from "../../../scripts/qualification/reference-browser-contract.ts";
import { captureControlTransportCheckpoint } from "./control-transport-checkpoint.ts";
import { readFile, writeFile, statfs } from "node:fs/promises";
import { join, resolve, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { types } from "node:util";
import { Client } from "pg";
import { z } from "zod";
import { applicationFixture } from "../application-fixture.ts";
import { sanitizedFixtureVerificationFailure } from "../fixture-startup.ts";
import { runtimeArtifacts } from "../runtime-artifacts.ts";
import { rawHttps } from "../http-client.ts";
import {
  connectionConfig,
  guardProfile,
  profileResources,
  profileSettings,
  qualificationSet,
} from "../profiles.mjs";
import {
  expectedControlWriterWalPolicy,
  verifyControlWriterWalPolicy,
} from "../../../scripts/qualification/control-writer-wal.mjs";
import { browserDriver } from "./browser-driver.ts";
import { referenceProxyProtocol } from "../proxy-fixture.ts";
import {
  campaign,
  compareWindow,
  comparisonCheckpoint,
  evidenceVersion,
  variants,
  unexpected,
  limits,
  type Mode,
  type WindowComparison,
  type WindowPlan,
  type AttemptResult,
  type ControlWitnessDuration,
} from "./model.ts";
import {
  metrics,
  quiet,
  totals,
  RootObservations,
  dataset,
  sourceActivity,
  validateSourceActivity,
  durableOwnership,
  componentMetrics,
  componentCpu,
  settledIntentWitnesses,
  sanitizedObservationGateFailure,
  sanitizedProviderSettlementFailure,
  sanitizedSourceActivityGateFailure,
  type Metrics,
  type ComponentMetrics,
} from "./observer.ts";
import { retainedHeap } from "./retained-heap.ts";
import { Journal } from "./journal.ts";
import { offerWindow } from "./offering.ts";
import {
  startWorkerCpuProfile,
  startControlCpuProfile,
  workerCpuMaximumCaptureMs,
  workerCpuSelection,
  type CpuProfile,
} from "./worker-cpu-profile.ts";
import { Cohorts } from "./cohorts.ts";
import { AttemptFailureObservations } from "./failure-observation.ts";
import { captureControllerFailure } from "./controller-failure.ts";
import { sanitizedBrowserObservationFailure } from "./browser-errors.ts";
import { sanitizedSchemaFailure } from "./schema-failure.ts";
import { ControlActivityHistory } from "./control-activity-history.ts";
import {
  controlActivityQueryText,
  controlIoObservationQueryName,
  observeControlIo,
} from "./control-io-observation.ts";
import { controlPreflight } from "./control-preflight.ts";
import { sanitizedSourceObservationClockFailure } from "./source-clock.ts";
import { resolveCpuProfiling, resolveControlCpuProfiling } from "../runtime-profiling.ts";
import { resolveWorkerProviderTransport } from "../provider-worker-endpoint.ts";
import { captureRuntimeResourceBoundary, type RuntimeResourceTarget } from "./runtime-resources.ts";
import { FirstDatabaseFailure } from "../../../src/shared/infrastructure/database-diagnostic.ts";
import { referenceMetricsSummarySchema } from "../../../src/reference/infrastructure/metrics-summary.ts";

type SamplingPhase =
  | "worker_0_metrics"
  | "worker_1_metrics"
  | "worker_2_metrics"
  | "control_metrics"
  | "provider_metrics"
  | "source_activity";

const samplingFailures = new WeakMap<object, SamplingPhase>();
const qualificationSamplingCode = z.enum([
  "TEST_HTTP_DEADLINE",
  "TEST_HTTP_REQUEST_FAILED",
  "TEST_HTTP_RESPONSE_FAILED",
  "TEST_RESPONSE_LIMIT",
  "TEST_INVALID_JSON_RESPONSE",
  "TEST_RESPONSE_INTERRUPTED",
  "TEST_RESPONSE_MISSING",
  "COMPONENT_METRICS_UNAVAILABLE",
  "UPSTREAM_ERROR",
  "UPSTREAM_TIMEOUT",
  "INVALID_RESULT",
  "RESPONSE_LIMIT",
]);
const nativeStackGetter: unknown = Reflect.get(
  Object.getOwnPropertyDescriptor(new Error(), "stack") ?? {},
  "get",
);
const nativeErrorCheck: unknown = Reflect.get(Error, "isError");

function nativeFailure(error: unknown): error is Error {
  return (
    !types.isProxy(error) &&
    typeof nativeErrorCheck === "function" &&
    Reflect.apply(nativeErrorCheck, Error, [error]) === true
  );
}

function safeFailurePrototypes(error: unknown): boolean {
  let cause: unknown = error;

  for (let causeDepth = 0; causeDepth < 3; causeDepth++) {
    if ((typeof cause !== "object" && typeof cause !== "function") || cause === null) {
      return true;
    }

    let current: object | null = cause;

    for (let depth = 0; current !== null && depth < 16; depth++) {
      if (types.isProxy(current)) {
        return false;
      }

      const parent: unknown = Object.getPrototypeOf(current);

      if (parent === null) {
        current = null;
      } else if (typeof parent === "object" || typeof parent === "function") {
        current = parent;
      } else {
        return false;
      }
    }

    if (current !== null) {
      return false;
    }

    const descriptor = Object.getOwnPropertyDescriptor(cause, "cause");
    cause = descriptor && "value" in descriptor ? descriptor.value : undefined;
  }

  return true;
}

/** Read owned data or the verified Node-native accessor; never invoke an error-supplied getter. */
export function failureText(error: unknown, key: "message" | "stack" | "code"): string | undefined {
  if (!nativeFailure(error)) {
    return undefined;
  }

  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);

    if (typeof descriptor?.value === "string") {
      return descriptor.value;
    }

    if (
      key !== "stack" ||
      typeof nativeStackGetter !== "function" ||
      descriptor?.get !== nativeStackGetter ||
      Object.getPrototypeOf(error) !== Error.prototype
    ) {
      return undefined;
    }

    for (const field of ["message", "name"]) {
      const value = Object.getOwnPropertyDescriptor(error, field);

      if (value && (!("value" in value) || typeof value.value !== "string")) {
        return undefined;
      }
    }

    const value: unknown = Reflect.apply(nativeStackGetter, error, []);

    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Retain the exact original failure; attribution neither retries nor adds a deadline. */
export async function sampleBoundary<T>(phase: SamplingPhase, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (typeof error === "object" && error !== null && !samplingFailures.has(error)) {
      samplingFailures.set(error, phase);
    }

    throw error;
  }
}

function samplingFailureFacts(error: unknown) {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  const phase = samplingFailures.get(error);

  if (!phase) {
    return undefined;
  }

  if (!safeFailurePrototypes(error)) {
    return { samplingPhase: phase };
  }

  try {
    const code = qualificationSamplingCode.safeParse(failureText(error, "message"));
    const failure = new FirstDatabaseFailure();
    failure.record("query", error);

    return {
      samplingPhase: phase,
      ...(code.success ? { qualificationCode: code.data } : {}),
      diagnostic: failure.snapshot(),
    };
  } catch {
    return { samplingPhase: phase };
  }
}

const manifestSchema = z.object({
  referenceBrowser: browserVerificationSchema,
  runId: z.uuid(),
  suite: z.string(),
  sourceHashesFrozenBeforeRun: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)),
});
async function frozenInputs(directory: string, profile: "pg17" | "pg18", mode: Mode) {
  const parsed: unknown = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  const manifest = manifestSchema.parse(parsed);
  const lock: unknown = JSON.parse(await readFile(".runtime/resilience.lock", "utf8"));
  z.object({
    runId: z.literal(manifest.runId),
    target: z.literal(`pro-performance-${profile}-${mode}`),
    pid: z.number().int().positive(),
  }).parse(lock);
  if (
    manifest.referenceBrowser.phase !== "before" ||
    manifest.referenceBrowser.runId !== manifest.runId ||
    manifest.suite !== `performance-${profile}-${mode}` ||
    Object.keys(manifest.sourceHashesFrozenBeforeRun).length < 50
  ) {
    throw new Error("PARENT_FROZEN_CANDIDATE_REQUIRED");
  }
  async function verify() {
    for (const [path, hash] of Object.entries(manifest.sourceHashesFrozenBeforeRun)) {
      const local = relative(process.cwd(), resolve(path));
      if (
        isAbsolute(local) ||
        local.startsWith("..") ||
        !local ||
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex") !== hash
      ) {
        throw new Error("FROZEN_CANDIDATE_DRIFT");
      }
    }

    const source = await guardProfile(profile);
    const control = await guardProfile("control");
    if (expectedControlWriterWalPolicy(qualificationSet) === null) {
      return { source, control, writerWalPolicy: null };
    }

    const audit = new Client({
      ...(await connectionConfig("control", "pqe_pro_owner")),
      application_name: "pqe.performance.writer-wal-policy",
      connectionTimeoutMillis: 1000,
      statement_timeout: 250,
      query_timeout: 500,
    });

    try {
      await audit.connect();
      const writerWalPolicy = await verifyControlWriterWalPolicy(audit, qualificationSet);

      return { source, control, writerWalPolicy };
    } finally {
      await audit.end();
    }
  }

  const physical = await verify();

  return { manifest, physical, verify };
}
interface WindowSummary {
  readonly id: string;
  readonly attempted: number;
  readonly offered: number;
  readonly dropped: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly cancellationIntended: number;
  readonly cancellationFired: number;
  readonly maxSchedulingLagMs: number;
  readonly actualActiveSeconds: number;
  readonly comparison: WindowComparison | null;
  readonly cpuMicroseconds: {
    readonly workers: number;
    readonly control: number;
    readonly provider: number;
  };
  readonly cohorts: ReturnType<Cohorts["summaries"]>;
}

export function sanitizedFailure(error: unknown, sources: Readonly<Record<string, string>>) {
  if (!safeFailurePrototypes(error)) {
    return {
      code: "QUALIFICATION_BOUNDARY_FAILED",
      ...samplingFailureFacts(error),
      sourceFrames: [],
      missingLocalFile: false,
    };
  }

  const fixtureFailure = sanitizedFixtureVerificationFailure(error);

  if (fixtureFailure) {
    return fixtureFailure;
  }

  const browserFailure = sanitizedBrowserObservationFailure(error);
  if (browserFailure) {
    return browserFailure;
  }

  const observationFailure = sanitizedObservationGateFailure(error);
  if (observationFailure) {
    return observationFailure;
  }
  const providerFailure = sanitizedProviderSettlementFailure(error);

  if (providerFailure) {
    return providerFailure;
  }

  const sourceActivityFailure = sanitizedSourceActivityGateFailure(error);
  if (sourceActivityFailure) {
    return sourceActivityFailure;
  }
  const sourceClockFailure = sanitizedSourceObservationClockFailure(error);

  if (sourceClockFailure) {
    return sourceClockFailure;
  }

  const schemaFailure = sanitizedSchemaFailure(error);

  if (schemaFailure) {
    return schemaFailure;
  }

  const sourceFrames: { file: string; line: number }[] = [];
  if (error instanceof Error) {
    const stack = failureText(error, "stack")?.slice(0, 16384) ?? "";
    const frames = stack.matchAll(
      /\/(tests\/pro\/[a-z0-9/._-]{1,128}\.(?:ts|mjs)):(\d{1,6}):\d+/gu,
    );
    for (const frame of frames) {
      if (frame[1] && frame[2] && Object.hasOwn(sources, frame[1])) {
        sourceFrames.push({ file: frame[1], line: Number(frame[2]) });
      }
      if (sourceFrames.length === 4) {
        break;
      }
    }
  }

  return {
    code: "QUALIFICATION_BOUNDARY_FAILED",
    ...samplingFailureFacts(error),
    sourceFrames,
    missingLocalFile: failureText(error, "code") === "ENOENT",
  };
}

export function originalAsyncFailure(
  error: unknown,
  fallback:
    | "PERFORMANCE_SAMPLER_FAILED"
    | "PERFORMANCE_EVIDENCE_WRITER_FAILED"
    | "PERFORMANCE_ATTEMPT_OR_WRITER_FAILED"
    | "WORKER_CPU_CAPTURE_FAILED"
    | "CONTROL_CPU_CAPTURE_FAILED",
): Error {
  if (nativeFailure(error) || (safeFailurePrototypes(error) && error instanceof Error)) {
    return error;
  }

  return new Error(fallback);
}

/** Window shutdown joins every owned task before propagating a failure to fixture cleanup. */
export async function joinWindowTasks(
  samplingTask: Promise<void>,
  attempts: ReadonlySet<Promise<void>>,
): Promise<void> {
  const [sampling, ...attemptResults] = await Promise.allSettled([samplingTask, ...attempts]);

  if (sampling.status === "rejected") {
    throw originalAsyncFailure(sampling.reason, "PERFORMANCE_SAMPLER_FAILED");
  }

  const failedAttempt = attemptResults.find((result) => result.status === "rejected");

  if (failedAttempt) {
    throw originalAsyncFailure(failedAttempt.reason, "PERFORMANCE_ATTEMPT_OR_WRITER_FAILED");
  }
}

/** Retain joined-attempt evidence before a fail-closed ownership check can throw. */
export async function finalizeWindowObservation<T>(options: {
  readonly primaryFailure: Error | undefined;
  readonly diagnostics: AsyncIterable<unknown>;
  publish(record: unknown): Promise<void>;
  quiescent(): Promise<T>;
  recordFailure(error: unknown, stage: "diagnostics" | "quiescent"): Promise<void>;
}): Promise<T> {
  let firstFailure: { readonly reason: unknown } | undefined;

  if (options.primaryFailure) {
    firstFailure = { reason: options.primaryFailure };
  }

  const recordFailure = async (error: unknown, stage: "diagnostics" | "quiescent") => {
    firstFailure ??= { reason: error };

    try {
      await options.recordFailure(error, stage);
    } catch {
      // A failed diagnostic writer cannot replace the original failed-window outcome.
    }
  };

  try {
    for await (const diagnostic of options.diagnostics) {
      await options.publish(diagnostic);
    }
  } catch (error) {
    await recordFailure(error, "diagnostics");
  }

  let settled: { readonly value: T } | undefined;

  try {
    settled = { value: await options.quiescent() };
  } catch (error) {
    await recordFailure(error, "quiescent");
  }

  if (firstFailure) {
    throw firstFailure.reason;
  }

  if (!settled) {
    throw new Error("PERFORMANCE_WINDOW_FINALIZATION_INCOMPLETE");
  }

  return settled.value;
}

/** Called only by a parent-owned test wrapper under the existing exclusive, source-frozen runner. */
export async function runPerformance(options: {
  readonly profile: "pg17" | "pg18";
  readonly mode: Mode;
  readonly controlWitnessDuration?: ControlWitnessDuration;
}): Promise<void> {
  z.enum(["pg17", "pg18"]).parse(options.profile);
  z.enum(["comparison", "stress", "skew", "soak", "smoke", "control-witness"]).parse(options.mode);

  const profilingFlags = resolveCpuProfiling(options.mode, process.env.PQE_PRO_V8_PROFILE);
  const cpuProfiling = profilingFlags.length > 0;
  const controlCpuProfiling = resolveControlCpuProfiling(
    options.mode,
    options.profile,
    qualificationSet,
    process.env.PQE_PRO_COMPARISON_CPU_PROFILE,
  );
  const workerCpuIndex = workerCpuSelection(
    options.mode,
    options.controlWitnessDuration,
    process.env.PQE_PRO_WORKER_CPU_INDEX,
  );
  const maximumWorkerCpuCaptureMs = workerCpuMaximumCaptureMs(options.controlWitnessDuration);

  if (workerCpuIndex !== undefined && cpuProfiling) {
    throw new Error("WORKER_CPU_CANNOT_COMBINE_PROFILERS");
  }

  if (controlCpuProfiling && (cpuProfiling || workerCpuIndex !== undefined)) {
    throw new Error("CONTROL_CPU_CANNOT_COMBINE_PROFILERS");
  }
  const providerTransport = resolveWorkerProviderTransport(
    options.mode,
    process.env.PQE_PRO_PROVIDER_TRANSPORT,
  );

  if (options.mode === "control-witness" && options.profile !== "pg17") {
    throw new Error("CONTROL_WITNESS_EXACT_PG17_REQUIRED");
  }

  const windows = campaign(options.mode, options.controlWitnessDuration);

  const directory = resolve(process.env.PQE_EVIDENCE_DIR ?? "");
  if (!directory.startsWith(resolve("docs/evidence/pro") + "/")) {
    throw new Error("OWNED_PERFORMANCE_EVIDENCE_DIRECTORY_REQUIRED");
  }
  const frozen = await frozenInputs(directory, options.profile, options.mode);
  const disk = await statfs(process.cwd());
  if (disk.bavail * disk.bsize < 15 * 1024 ** 3) {
    throw new Error("PERFORMANCE_REQUIRES_15_GIB_FREE_BEFORE_RUN");
  }
  const profile = frozen.physical.source;
  const controlProfile = frozen.physical.control;
  const artifacts = await runtimeArtifacts();
  if (!artifacts.production && options.mode !== "smoke") {
    throw new Error("PERFORMANCE_PRODUCTION_IMAGES_REQUIRED");
  }
  const diagnosticOnly = options.mode === "control-witness";
  await writeFile(
    join(directory, "performance-frozen.json"),
    JSON.stringify(
      {
        evidenceVersion,
        runId: frozen.manifest.runId,
        referenceBrowser: frozen.manifest.referenceBrowser.artifact,
        profile: options.profile,
        mode: options.mode,
        diagnosticOnly: diagnosticOnly || controlCpuProfiling,
        ...(diagnosticOnly
          ? {
              controlIoObservation: {
                scope: "physical_control_server_readonly_diagnostic",
                connection: "existing_control_observer",
                query: controlIoObservationQueryName,
                sampling: "existing_offered_attempt_trigger_no_timer",
                maximumObservationBytes: 16384,
                preflight: "one_read_before_active_traffic",
                independentStatisticsMayLag: true,
                ownershipInference: false,
              },
            }
          : {}),
        ...(cpuProfiling
          ? {
              diagnosticInstrumentation: {
                type: "v8_cpu_profile",
                flags: profilingFlags,
                roles: ["worker", "control"],
                sourceLogging: false,
                additionalForcedGc: false,
              },
            }
          : {}),
        ...(workerCpuIndex !== undefined
          ? {
              workerCpuObservation: {
                workerIndex: workerCpuIndex,
                scope: "diagnostic_only_private_inspector",
                maximumCaptureMs: maximumWorkerCpuCaptureMs,
                samplingIntervalMicroseconds: 5000,
                maximumOutputBytes: 16 * 1024 * 1024 + 8192,
                retention: "raw_fsync_before_validation_and_fixture_cleanup",
                noRuntimeEvaluation: true,
                noActiveForcedGc: true,
                observerIncludedInWorkerCgroup: true,
              },
            }
          : {}),
        ...(controlCpuProfiling
          ? {
              controlCpuObservation: {
                scope: "failed_comparison_diagnostic_only_private_inspector",
                maximumCaptures: 18,
                maximumCaptureMs: 90000,
                samplingIntervalMicroseconds: 5000,
                maximumOutputBytesPerCapture: 16 * 1024 * 1024 + 8192,
                windows: "each_original_measured_window_once",
                retention: "raw_fsync_before_validation_and_fixture_cleanup",
                noRuntimeEvaluation: true,
                noActiveForcedGc: true,
                observerIncludedInControlCgroup: true,
                gcAttribution: "sampled_VM_state_only_not_total_GC_duration",
              },
            }
          : {}),
        plan: windows,
        limits,
        source: {
          id: profile.id,
          containerId: profile.containerId,
          image: profile.image,
          database: profile.database,
          port: profile.port,
          resources: profileResources(options.profile),
          settings: profileSettings(options.profile),
        },
        control: {
          id: controlProfile.id,
          containerId: controlProfile.containerId,
          image: controlProfile.image,
          workerTransport: "owned_bridge",
          resources: profileResources("control"),
          settings: profileSettings("control"),
          writerWalPolicy: frozen.physical.writerWalPolicy,
        },
        artifacts,
        provider: { workerTransport: providerTransport },
        workers: 3,
        pageSize: 18,
        recordsPerDomain: 100000,
        tenants: 4,
        providerDelayMs: 600,
        measurement: "browser DOM commit; not paint or image readiness",
        cpu: "three worker plus compiled controller process.cpuUsage deltas per isolated window, divided by all attempts; provider process delta reported separately",
        retainedHeap:
          "two inspector-triggered GC calls only at independently quiescent baseline/final, inspector loopback inside exact owned container",
        cancellation:
          "deterministic 30 percent intent; record intent, firing and actual outcome separately",
        quantiles: "fixed 0.1 ms bins; conservative bounds used for acceptance",
        browserTls:
          "exact owned proxy leaf in an isolated Chromium certificate database; ignoreHTTPSErrors false; independent Node chain/name verification",
        proxyProtocol: referenceProxyProtocol,
        phasePauses:
          "warmup/checkpoint pauses are outside measured windows; the 7200s soak window has no pause or forced GC",
        stressOutcomes:
          "full, intended+fired cancellation, explicit HTTP429/503, or valid partial containing only overloaded skips; timeouts/source errors/other skips remain failures",
        ownership: "no reconciliation, retries, debt clearing or uncharged replacement",
        candidateInputs: frozen.manifest.sourceHashesFrozenBeforeRun,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const journal = await Journal.create(join(directory, "performance.jsonl"));
  let fixture: Awaited<ReturnType<typeof applicationFixture>> | undefined;
  let driver: Awaited<ReturnType<typeof browserDriver>> | undefined;
  let activityHistory: ControlActivityHistory | undefined;
  let workerCpuProfile: CpuProfile | undefined;
  let controlCpuProfile: CpuProfile | undefined;
  let controlCpuCaptures = 0;
  let observer: Client | undefined;
  let resourceTargets: readonly RuntimeResourceTarget[] = [];
  let controlIoSequence = 0;
  let resourceWindowStarted = false;
  const summaries: WindowSummary[] = [];
  const pooledCohorts = new Cohorts();
  let failure: Error | undefined;
  const violations: string[] = [];
  try {
    fixture = await applicationFixture(options.profile, {
      compiledControl: true,
      controllerTransport: "owned_bridge",
      providerTransport,
      qualificationDiagnostics: true,
      connectionTiming: diagnosticOnly,
      cpuProfiling,
      controlCpuProfiling,
    });
    const owner = fixture;

    observer = new Client({
      ...(await connectionConfig("control", "pqe_pro_owner")),
      connectionTimeoutMillis: 1000,
      statement_timeout: 500,
      query_timeout: 1000,
      application_name: "pqe.pro.performance.control-observer",
      options: "-c default_transaction_read_only=on -c lock_timeout=200",
    });
    await observer.connect();
    const control = observer;

    const prerequisite = controlPreflight(
      (
        await control.query<Record<string, unknown>>({
          text: "SELECT count(*) FILTER(WHERE phase='acquiring')::integer AS acquiring,count(*) FILTER(WHERE phase='running')::integer AS running,count(*) FILTER(WHERE phase='debt')::integer AS debt,count(*) FILTER(WHERE resource_identity IS NULL)::integer AS unidentified FROM pqe_control.operations WHERE phase<>'settled'",
        })
      ).rows[0],
    );

    await journal.append({ type: "control_preflight", ...prerequisite });

    if (!prerequisite.clean) {
      throw new Error("CONTROL_OPERATIONS_PREVENT_CLEAN_QUALIFICATION");
    }

    const workers = [await owner.launch(), await owner.launch(), await owner.launch()];
    if (diagnosticOnly) {
      const controllerBinding =
        "controllerBinding" in owner.coordination
          ? owner.coordination.controllerBinding()
          : undefined;
      if (!controllerBinding) {
        throw new Error("COMPILED_CONTROL_DIAGNOSTICS_REQUIRED");
      }

      resourceTargets = [
        ...workers.map((worker) => ({
          role: "worker" as const,
          binding: worker.binding,
          image: artifacts.worker.image,
        })),
        { role: "control", binding: controllerBinding, image: artifacts.control.image },
        { role: "provider", binding: owner.provider.binding, image: artifacts.provider.image },
      ];
    }

    const generations = workers.map((worker) => worker.binding.generation);
    await journal.append({
      type: "worker_bindings",
      evidenceVersion,
      workers: await Promise.all(
        workers.map(async (worker) => ({
          binding: worker.binding,
          privateConfigurationHash: createHash("sha256")
            .update(
              await readFile(
                resolve(
                  ".runtime/application-components",
                  worker.binding.generation,
                  "config.json",
                ),
              ),
            )
            .digest("hex"),
          resourceLimits: {
            memoryBytes: 805306368,
            nanoCpus: 1500000000,
            oldSpaceMiB: 320,
            semiSpaceMiB: 8,
          },
        })),
      ),
    });
    await owner.admin.query("SET statement_timeout='500ms'");
    await owner.admin.query("SET default_transaction_read_only=on");
    const counts = await dataset(owner.admin);
    await journal.append({ type: "dataset", rows: counts });
    driver = await browserDriver(workers, owner.ca, owner.token, async (value) => {
      await writeFile(
        join(directory, "browser-observations.json"),
        JSON.stringify(value, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
    });
    const client = driver;
    const failureObservations = new AttemptFailureObservations(options.mode === "comparison");
    let components: { control: ComponentMetrics; provider: ComponentMetrics } | undefined;
    await journal.append({
      type: "browser_profile",
      browserVersion: client.browserVersion,
      artifact: client.artifact,
      proxyProtocol: client.proxyProtocol,
      measurement: client.measurement,
      tlsBypass: false,
    });
    let observeWindow: ((values: readonly Metrics[]) => void) | undefined;
    async function readCachedControl() {
      const target = owner.coordination.metrics();
      if (!target) {
        throw new Error("COMPILED_CONTROL_DIAGNOSTICS_REQUIRED");
      }

      const response = await rawHttps(target.origin, "/diagnostics", target.ca, {
        headers: { authorization: `Bearer ${target.credential}` },
        deadlineMs: limits.sampleDeadlineMs,
      });
      if (response.status !== 200) {
        throw new Error("CONTROL_DIAGNOSTICS_UNAVAILABLE");
      }

      return response.body;
    }
    async function controlFailure(stage: "first_attempt" | "sampler_failure") {
      await activityHistory?.publish(stage, async (record) => await journal.append(record));

      return await captureControllerFailure(stage, readCachedControl, readActivity);
    }
    async function readActivity() {
      if (diagnosticOnly) {
        return await observeControlIo({
          client: control,
          expectedServerId: controlProfile.id,
          sequence: ++controlIoSequence,
          append: async (record) => await journal.append(record),
        });
      }

      const result = await control.query<Record<string, unknown>>({
        text: controlActivityQueryText,
      });
      return result.rows;
    }
    if (diagnosticOnly) {
      await readActivity();
      activityHistory = new ControlActivityHistory(readActivity);
    }
    async function sample(): Promise<readonly Metrics[]> {
      const controlMetrics = owner.coordination.metrics();
      const providerMetrics = owner.provider.metrics;
      if (!controlMetrics || !providerMetrics) {
        throw new Error("COMPILED_COMPONENT_METRICS_REQUIRED");
      }
      async function readComponent(
        target: { readonly origin: string; readonly credential: string; readonly ca: string },
        role: "control" | "provider",
      ) {
        const phase = role === "control" ? "control_metrics" : "provider_metrics";

        return await sampleBoundary(phase, async () => {
          const response = await rawHttps(target.origin, "/metrics", target.ca, {
            headers: { authorization: `Bearer ${target.credential}` },
            deadlineMs: limits.sampleDeadlineMs,
          });
          if (response.status !== 200) {
            throw new Error("COMPONENT_METRICS_UNAVAILABLE");
          }

          return componentMetrics(response.body, role);
        });
      }
      const workerPhases = ["worker_0_metrics", "worker_1_metrics", "worker_2_metrics"] as const;
      const workerSampling = Promise.all(
        workers.map(async (worker, workerIndex) => {
          const phase = workerPhases[workerIndex];

          if (!phase) {
            throw new Error("SAMPLER_WORKER_COUNT_INVALID");
          }

          return await sampleBoundary(phase, async () =>
            metrics(
              referenceMetricsSummarySchema.parse(
                await owner.call(
                  worker.origin,
                  "/metrics/summary",
                  undefined,
                  `Bearer ${worker.metricsCredential}`,
                  limits.sampleDeadlineMs,
                ),
              ),
              workerIndex,
            ),
          );
        }),
      );
      const [values, controller, provider] = await Promise.all([
        workerSampling,
        readComponent(controlMetrics, "control"),
        readComponent(providerMetrics, "provider"),
      ]);
      components = { control: controller, provider };
      const activity = await sampleBoundary("source_activity", async () =>
        sourceActivity(owner.admin, generations),
      );
      await journal.append({
        type: "sample",
        at: new Date().toISOString(),
        monotonicMs: performance.now(),
        workers: values.map((value, index) => ({
          generation: generations[index],
          process: value.process,
          resources: value.resources,
          phases: value.telemetry.recentPhases,
          telemetry: { recentTerminals: value.telemetry.recentTerminals },
        })),
        activity,
        components,
      });
      observeWindow?.(values);
      return values;
    }
    async function quiescent(): Promise<readonly Metrics[]> {
      const cutoff = performance.now() + limits.cleanupDeadlineMs;
      while (performance.now() < cutoff) {
        const values = await sample();
        const activity = await sourceActivity(owner.admin, generations);
        const durable = await durableOwnership(
          control,
          generations,
          owner.provider.binding.generation,
          true,
        ).catch(() => null);
        const providerLocal = components?.provider.local;

        if (
          values.every(quiet) &&
          activity.every((backend) => backend.state === "idle" && !backend.in_transaction) &&
          durable &&
          providerLocal?.active === 0 &&
          providerLocal.mutations.active === 0 &&
          providerLocal.mutations.queued === 0
        ) {
          validateSourceActivity(activity, generations, "quiescent");
          await client.assertQuiet();
          await journal.append({ type: "quiescent", durable, activity, providerLocal });
          return values;
        }
        await pause(20);
      }
      throw new Error("PERFORMANCE_CLEANUP_DEADLINE");
    }
    async function heap(phase: "baseline" | "final") {
      await quiescent();
      const values = [];
      for (const worker of workers) {
        // Reprove all owners quiet before each irreversible diagnostic action.
        await quiescent();
        if ((await owner.fencer.runtimeId()) !== worker.binding.runtimeId) {
          throw new Error("INSPECTOR_DOCKER_RUNTIME_CHANGED");
        }
        await journal.append({
          type: "gc_invocation",
          phase,
          generation: worker.binding.generation,
          monotonicMs: performance.now(),
          requestedCollections: 2,
        });
        const collected = await retainedHeap(worker.binding, phase);
        await journal.append({
          type: "gc_completed",
          monotonicMs: performance.now(),
          ...collected,
        });
        values.push(collected);
      }
      await journal.append({ type: "retained_heap", phase, values });
      return values;
    }
    async function window(plan: WindowPlan): Promise<WindowSummary> {
      const before = await quiescent();
      const baseline = totals(before);
      const componentBaseline = components;
      if (!componentBaseline) {
        throw new Error("COMPONENT_METRICS_BASELINE_MISSING");
      }
      const comparisonWindow = plan.variant !== "mixed";
      const roots = new RootObservations(
        comparisonWindow ? plan.rate * plan.durationSeconds * 2 : 0,
      );
      roots.seed(before);
      const cohorts = new Cohorts(comparisonWindow ? plan.rate * plan.durationSeconds : 0);
      const active = new Set<Promise<void>>();
      const outcomes: Record<string, number> = {};
      let attempted = 0;
      let dropped = 0;
      let failed = 0;
      let cancellationIntended = 0;
      let cancellationFired = 0;
      let maxSchedulingLagMs = 0;
      let rssPeakBytes = 0;
      observeWindow = (values) => {
        roots.observe(values);
        rssPeakBytes = Math.max(rssPeakBytes, ...values.map((value) => value.process.memory.rss));
      };
      let asynchronousFailure: Error | undefined;
      let sampling = true;
      if (diagnosticOnly) {
        const resources = await captureRuntimeResourceBoundary(resourceTargets, "before_active");
        await journal.append(resources);
        if (resources.observations.some((value) => value.status !== "captured")) {
          throw new Error("RUNTIME_RESOURCE_OBSERVATION_REQUIRED");
        }
      }

      const started = performance.now();
      resourceWindowStarted = diagnosticOnly;
      let offered = 0;
      let activeWindowEnded: number;
      await journal.append({
        type: "active_window_start",
        window: plan.id,
        monotonicMs: started,
        durationSeconds: plan.durationSeconds,
        rate: plan.rate,
        measured: plan.measured,
        cancellation: plan.cancellation,
      });
      const samplingTask = (async () => {
        let next = started;
        while (sampling) {
          next += limits.sampleIntervalMs;
          await sample();
          const lag = performance.now() - next;
          if (lag > limits.sampleDeadlineMs) {
            throw new Error("SAMPLING_LAG_GATE");
          }
          await pause(Math.max(1, next - performance.now()));
        }
      })().catch(async (error: unknown) => {
        asynchronousFailure ??= originalAsyncFailure(error, "PERFORMANCE_SAMPLER_FAILED");
        await journal
          .append({
            type: "sampler_failure",
            at: new Date().toISOString(),
            monotonicMs: performance.now(),
            ...sanitizedFailure(error, frozen.manifest.sourceHashesFrozenBeforeRun),
          })
          .then(async () => await journal.append(await controlFailure("sampler_failure")))
          .catch((writerError: unknown) => {
            asynchronousFailure ??= originalAsyncFailure(
              writerError,
              "PERFORMANCE_EVIDENCE_WRITER_FAILED",
            );
          });
      });
      void workerCpuProfile?.completion.catch((error: unknown) => {
        asynchronousFailure ??= originalAsyncFailure(error, "WORKER_CPU_CAPTURE_FAILED");
      });
      void controlCpuProfile?.completion.then(
        () => {
          asynchronousFailure ??= new Error("CONTROL_CPU_CAPTURE_ENDED_DURING_WINDOW");
        },
        (error: unknown) => {
          asynchronousFailure ??= originalAsyncFailure(error, "CONTROL_CPU_CAPTURE_FAILED");
        },
      );
      try {
        await offerWindow(plan, started, {
          now: () => performance.now(),
          pause,
          stopped: () => asynchronousFailure !== undefined,
          async offer(attempt) {
            const index = attempt.index;
            const lag = Math.max(0, performance.now() - started - attempt.dueMs);
            maxSchedulingLagMs = Math.max(maxSchedulingLagMs, lag);
            offered++;
            if (index % 3 === 0) {
              activityHistory?.requestSample();
            }

            cancellationIntended += Number(attempt.cancellationIntent);
            if (active.size >= limits.clientCap || lag > limits.maximumSchedulingLagMs) {
              dropped++;
              asynchronousFailure ??= new Error("PERFORMANCE_OFFERED_DROP");
              await journal.append({
                type: "drop",
                window: plan.id,
                ...attempt,
                lagMs: lag,
                reason: active.size >= limits.clientCap ? "client_cap" : "scheduling_lag",
              });
              return;
            }
            attempted++;
            const externalStarted = performance.now();
            let failureCounted = false;
            const countFailedAttempt = () => {
              if (!failureCounted) {
                failureCounted = true;
                failed++;
              }
            };
            const work: Promise<void> = client
              .run(attempt)
              .then(async (result: AttemptResult) => {
                const generatorObservedMs = performance.now() - externalStarted;
                const driverOverheadMs = Math.max(0, generatorObservedMs - result.elapsedMs);
                if (driverOverheadMs > limits.maximumSchedulingLagMs) {
                  countFailedAttempt();
                  asynchronousFailure ??= new Error("PERFORMANCE_DRIVER_OVERHEAD");
                }
                outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
                cancellationFired += Number(result.cancellationFired);
                const unexpectedAttempt = unexpected(
                  result,
                  attempt.cancellationIntent,
                  options.mode === "stress",
                );
                if (unexpectedAttempt) {
                  countFailedAttempt();
                  asynchronousFailure ??= new Error("PERFORMANCE_UNEXPECTED_ATTEMPT");
                  workerCpuProfile?.stop();
                }
                await journal.append({
                  type: "attempt",
                  window: plan.id,
                  ...attempt,
                  lagMs: lag,
                  generatorObservedMs,
                  driverOverheadMs,
                  ...result,
                });
                if (unexpectedAttempt) {
                  const observed = await failureObservations.capture(
                    {
                      window: plan.id,
                      attempt,
                      result,
                      generation: generations[attempt.worker] ?? "",
                      stress: options.mode === "stress",
                    },
                    async () => {
                      const worker = workers[attempt.worker];
                      if (!worker) {
                        throw new Error("FAILURE_OBSERVATION_WORKER_MISSING");
                      }
                      return await owner.call(
                        worker.origin,
                        "/metrics",
                        undefined,
                        `Bearer ${worker.metricsCredential}`,
                        limits.sampleDeadlineMs,
                      );
                    },
                  );
                  if (observed) {
                    await journal.append(observed.diagnostic);

                    if (observed.primary) {
                      await journal.append(await controlFailure("first_attempt"));
                    }
                  }
                }
                cohorts.add(attempt, result);
              })
              .catch((error: unknown) => {
                countFailedAttempt();
                asynchronousFailure ??= originalAsyncFailure(
                  error,
                  "PERFORMANCE_ATTEMPT_OR_WRITER_FAILED",
                );
              })
              .finally(() => active.delete(work));
            active.add(work);
          },
        });
        activeWindowEnded = performance.now();
        await journal.append({
          type: "active_window_end",
          window: plan.id,
          monotonicMs: activeWindowEnded,
          actualActiveSeconds: (activeWindowEnded - started) / 1000,
          offered,
          attempted,
          dropped,
        });
        await Promise.all(active);
      } finally {
        workerCpuProfile?.stop();
        sampling = false;
        await joinWindowTasks(samplingTask, active);
      }
      const actualActiveSeconds = (activeWindowEnded - started) / 1000;
      if (asynchronousFailure) {
        await journal.checkpoint({
          type: "window_checkpoint",
          status: "failed",
          window: plan.id,
          requiredDurationSeconds: plan.durationSeconds,
          actualActiveSeconds,
          offered,
          attempted,
          dropped,
          failed,
          outcomes,
          cancellationIntended,
          cancellationFired,
          completedWindows: summaries.map((summary) => summary.id),
          failure: sanitizedFailure(
            asynchronousFailure,
            frozen.manifest.sourceHashesFrozenBeforeRun,
          ),
          continuation: "repair_failed_scenario_then_restart_it",
        });
      }

      await workerCpuProfile?.finish();

      if (diagnosticOnly) {
        await journal.append(await captureRuntimeResourceBoundary(resourceTargets, "after_active"));
        resourceWindowStarted = false;
      }

      const settledDiagnostics = failureObservations.captureAfterAttempts(async (workerIndex) => {
        const worker = workers[workerIndex];
        if (!worker) {
          throw new Error("FAILURE_OBSERVATION_WORKER_MISSING");
        }
        return await owner.call(
          worker.origin,
          "/metrics",
          undefined,
          `Bearer ${worker.metricsCredential}`,
          limits.sampleDeadlineMs,
        );
      }, readCachedControl);
      let after: readonly Metrics[];

      try {
        after = await finalizeWindowObservation({
          primaryFailure: asynchronousFailure,
          diagnostics: settledDiagnostics,
          publish: async (record) => await journal.checkpoint(record),
          quiescent,
          recordFailure: async (error, stage) => {
            await journal.checkpoint({
              type: "window_finalization_failure",
              window: plan.id,
              stage,
              failure: sanitizedFailure(error, frozen.manifest.sourceHashesFrozenBeforeRun),
            });
          },
        });
      } finally {
        observeWindow = undefined;
      }

      const final = totals(after);
      const componentFinal = components;
      if (!componentFinal) {
        throw new Error("COMPONENT_METRICS_FINAL_MISSING");
      }
      const cpuMicroseconds = {
        workers: final.cpu - baseline.cpu,
        control: componentCpu(componentFinal.control) - componentCpu(componentBaseline.control),
        provider: componentCpu(componentFinal.provider) - componentCpu(componentBaseline.provider),
      };
      if (
        Object.values(cpuMicroseconds).some((value) => !Number.isSafeInteger(value) || value < 0)
      ) {
        throw new Error("COMPONENT_CPU_COUNTER_RESET");
      }
      roots.verify(final.logical - baseline.logical);
      if (
        dropped ||
        failed ||
        offered !== plan.durationSeconds * plan.rate ||
        actualActiveSeconds < plan.durationSeconds
      ) {
        violations.push(`${plan.id}:OFFERED_DROP_OUTCOME_OR_DURATION_GATE`);
      }
      let comparison: WindowComparison | null = null;
      if (plan.variant !== "mixed") {
        for await (const proof of settledIntentWitnesses(
          control,
          generations,
          cohorts.requests(),
        )) {
          cohorts.attributeIntents(proof.index, proof.operations, generations);
          await journal.append({ type: "operation_intents", window: plan.id, ...proof });
        }
        cohorts.finish(roots.records);
        const domains = cohorts.comparisons(plan.variant);
        for (const [field, actual] of [
          ["rootCalls", final.root - baseline.root],
          ["groupCalls", final.group - baseline.group],
          ["authorizationCalls", final.authorization - baseline.authorization],
          ["deliveryCalls", final.delivery - baseline.delivery],
        ] as const) {
          if (domains.reduce((total, domain) => total + domain[field], 0) !== actual) {
            throw new Error("COMPARISON_SOURCE_COUNTER_MISMATCH");
          }
        }
        comparison = {
          scope: "fixed-variant-balanced-domains",
          variant: plan.variant,
          attempts: attempted,
          cpuMicrosecondsPerAttempt:
            (cpuMicroseconds.workers + cpuMicroseconds.control) / attempted,
          rssPeakBytes,
          domains,
        };
        if (
          domains.some(
            (domain) =>
              domain.first.count !== domain.attempts ||
              domain.full.count !== domain.attempts ||
              domain.root.count !== domain.attempts,
          )
        ) {
          violations.push(`${plan.id}:LATENCY_COHORT_COVERAGE_GATE`);
        }
        pooledCohorts.merge(cohorts);
      }
      const summary = {
        id: plan.id,
        attempted,
        offered,
        dropped,
        outcomes,
        cancellationIntended,
        cancellationFired,
        maxSchedulingLagMs,
        actualActiveSeconds,
        comparison,
        cpuMicroseconds,
        cohorts: cohorts.summaries(),
      };
      await journal.append({ type: "window_summary", ...summary });
      return summary;
    }
    let baselineHeap: Awaited<ReturnType<typeof heap>> | undefined;
    if (diagnosticOnly) {
      baselineHeap = await heap("baseline");
    }

    if (workerCpuIndex !== undefined) {
      const target = workers[workerCpuIndex];

      if (!target) {
        throw new Error("WORKER_CPU_SELECTED_TARGET_MISSING");
      }

      workerCpuProfile = await startWorkerCpuProfile({
        binding: target.binding,
        image: artifacts.worker.image,
        outputPath: join(directory, "worker-cpu-profile.jsonl"),
        maximumCaptureMs: maximumWorkerCpuCaptureMs,
      });
      await journal.checkpoint({
        type: "worker_cpu_capture_ready",
        workerIndex: workerCpuIndex,
        binding: target.binding,
        path: "worker-cpu-profile.jsonl",
        wallMs: Date.now(),
        monotonicMs: performance.now(),
      });
    }
    for (const plan of windows) {
      if (plan.measured && !baselineHeap) {
        baselineHeap = await heap("baseline");
        await frozen.verify();
      }

      if (controlCpuProfiling && plan.measured) {
        if (controlCpuCaptures >= 18 || plan.durationSeconds !== 60) {
          throw new Error("CONTROL_CPU_WINDOW_BOUND");
        }

        const binding =
          "controllerBinding" in owner.coordination
            ? owner.coordination.controllerBinding()
            : undefined;

        if (!binding) {
          throw new Error("CONTROL_CPU_BINDING_REQUIRED");
        }

        const path = `control-cpu-${plan.id}.jsonl`;
        controlCpuProfile = await startControlCpuProfile({
          binding,
          image: artifacts.control.image,
          outputPath: join(directory, path),
        });
        controlCpuCaptures++;
        await journal.checkpoint({
          type: "control_cpu_capture_ready",
          window: plan.id,
          binding,
          path,
          wallMs: Date.now(),
          monotonicMs: performance.now(),
        });
      }

      summaries.push(await window(plan));

      if (controlCpuProfile) {
        await controlCpuProfile.finish();
        controlCpuProfile = undefined;
      }

      if (options.mode === "comparison") {
        const completed = summaries.flatMap((summary) =>
          summary.comparison ? [summary.comparison] : [],
        );
        violations.push(...comparisonCheckpoint(completed));
      }

      if (violations.length > 0) {
        throw new Error("PERFORMANCE_ACCEPTANCE_FAILED");
      }
    }
    const finalHeap = await heap("final");
    if (
      !baselineHeap ||
      finalHeap.some(
        (value, index) =>
          value.heapUsedBytes - (baselineHeap[index]?.heapUsedBytes ?? 0) >
          limits.retainedGrowthBytes,
      )
    ) {
      violations.push("RETAINED_HEAP_GROWTH_GATE");
    }
    if (options.mode === "comparison") {
      const compared = summaries.flatMap((summary) =>
        summary.comparison ? [summary.comparison] : [],
      );
      for (let offset = 0; offset < compared.length; offset += 3) {
        const cohort = compared.slice(offset, offset + 3);
        const b = cohort.find((value) => value.variant === "B");
        const c = cohort.find((value) => value.variant === "C");
        const d = cohort.find((value) => value.variant === "D");
        if (!b || !c || !d) {
          throw new Error("MISSING_ISOLATED_COMPARISON_WINDOWS");
        }
        violations.push(
          ...compareWindow(b, c, d).map((code) => `window-set-${offset / 3 + 1}:${code}`),
        );
      }
      const pooled = variants.map((variant): WindowComparison => {
        const selected = summaries.flatMap((summary) => {
          const cost = summary.comparison;
          if (cost?.variant !== variant) {
            return [];
          }
          return [{ summary, cost }];
        });
        if (selected.length !== 6) {
          throw new Error("MISSING_POOLED_COMPARISON");
        }
        const attempts = selected.reduce((sum, entry) => sum + entry.summary.attempted, 0);
        return {
          scope: "fixed-variant-balanced-domains",
          variant,
          attempts,
          cpuMicrosecondsPerAttempt:
            selected.reduce(
              (sum, entry) =>
                sum + entry.summary.cpuMicroseconds.workers + entry.summary.cpuMicroseconds.control,
              0,
            ) / attempts,
          rssPeakBytes: Math.max(...selected.map((entry) => entry.cost.rssPeakBytes)),
          domains: pooledCohorts.comparisons(variant),
        };
      });
      const [b, c, d] = pooled;
      if (!b || !c || !d) {
        throw new Error("MISSING_POOLED_COMPARISON");
      }
      violations.push(...compareWindow(b, c, d).map((code) => `pooled:${code}`));
    }
    await quiescent();
    if (diagnosticOnly) {
      await journal.append(
        await captureControlTransportCheckpoint(
          workers.map((worker) => ({
            generation: worker.binding.generation,
            read: async () =>
              await owner.call(
                worker.origin,
                "/metrics",
                undefined,
                `Bearer ${worker.metricsCredential}`,
                limits.sampleDeadlineMs,
              ),
          })),
          readCachedControl,
        ),
      );
    }
    await client.close();
    driver = undefined;
    for (const worker of workers) {
      await owner.retire(worker);
    }
    const retiredSourceActivity = await sourceActivity(owner.admin, generations, true);
    await journal.append({
      type: "retired_source_absence",
      sourceServerId: profile.id,
      database: profile.database,
      generations,
      activity: retiredSourceActivity,
      monotonicMs: performance.now(),
    });
    const retired = await durableOwnership(
      control,
      generations,
      owner.provider.binding.generation,
      true,
    );
    if (retired.allocations.some((allocation) => allocation.state !== "retired")) {
      violations.push("FINAL_GENERATION_RETIREMENT_GATE");
    }
    await journal.append({ type: "retired", proof: retired });
    await frozen.verify();
    if (violations.length) {
      throw new Error("PERFORMANCE_ACCEPTANCE_FAILED");
    }
  } catch (error) {
    if (resourceWindowStarted) {
      try {
        await journal.append(
          await captureRuntimeResourceBoundary(resourceTargets, "after_failure"),
        );
      } catch {
        await journal
          .append({
            type: "runtime_resource_boundary",
            stage: "after_failure",
            status: "unavailable",
          })
          .catch(() => undefined);
      }
    }

    const knownCodes = new Set([
      "MEMORY_OR_SOURCE_OWNERSHIP_GATE",
      "PERFORMANCE_CLEANUP_DEADLINE",
      "PERFORMANCE_SAMPLER_FAILED",
      "PERFORMANCE_ATTEMPT_OR_WRITER_FAILED",
      "PERFORMANCE_EVIDENCE_WRITER_FAILED",
      "SAMPLING_LAG_GATE",
      "PRIVATE_TERMINAL_RING_COVERAGE_LOST",
      "OWNED_QUIESCENT_INSPECTOR_GUARD",
      "INSPECTOR_DIAGNOSTIC_FAILURE",
      "PERFORMANCE_ACCEPTANCE_FAILED",
      "PERFORMANCE_UNEXPECTED_ATTEMPT",
      "PERFORMANCE_OFFERED_DROP",
      "PERFORMANCE_DRIVER_OVERHEAD",
      "FROZEN_CANDIDATE_DRIFT",
      "COMPARISON_JOIN_BOUND",
      "COMPARISON_COHORT_BOUND",
      "COMPARISON_REQUEST_ID_COVERAGE",
      "COMPARISON_DUPLICATE_REQUEST_ID",
      "COMPARISON_INTENT_WITNESS_ID",
      "COMPARISON_COHORT_MISSING",
      "COMPARISON_INTENT_WITNESS_MISMATCH",
      "COMPARISON_INTENT_WITNESS_MISSING",
      "COMPARISON_JOIN_INCOMPLETE",
      "COMPARISON_ROOT_ID_MISMATCH",
      "COMPARISON_ROOT_ID_MISSING",
      "COMPARISON_UNVERIFIED_MERGE",
      "COMPARISON_DOMAIN_MISSING",
      "COMPARISON_SOURCE_COUNTER_MISMATCH",
      "COMPARISON_INTENT_BATCH_BOUND",
      "ROOT_OBSERVATION_BOUND",
      "ROOT_OBSERVATION_DUPLICATE",
      "ROOT_OBSERVATION_BASELINE_OR_DUPLICATE",
      "ROOT_OBSERVATION_CHANGED",
      "ROOT_OBSERVATION_DUPLICATE_OR_BOUND",
      "BROWSER_RUNTIME_ERRORS",
      "BROWSER_ATTEMPTS_REMAIN_ACTIVE",
      "COMPONENT_CPU_COUNTER_RESET",
      "CONTROL_ACTIVITY_HISTORY_FAILED",
      "CONTROL_OPERATIONS_PREVENT_CLEAN_QUALIFICATION",
      "WORKER_CPU_CAPTURE_FAILED",
      "CONTROL_CPU_CAPTURE_FAILED",
      "CONTROL_CPU_CAPTURE_ENDED_DURING_WINDOW",
      "CONTROL_CPU_BINDING_REQUIRED",
      "CONTROL_CPU_WINDOW_BOUND",
    ]);
    const boundaryFailure = sanitizedFailure(error, frozen.manifest.sourceHashesFrozenBeforeRun);
    const message = failureText(error, "message");
    const code = message && knownCodes.has(message) ? message : boundaryFailure.code;
    failure = new Error(code);
    const browserFailure = sanitizedBrowserObservationFailure(error);
    await journal
      .checkpoint({
        type: "failure",
        code: failure.message,
        violations,
        boundary: boundaryFailure,
        ...(browserFailure ? { browser: browserFailure.browser } : {}),
      })
      .catch(() => undefined);
  } finally {
    await controlCpuProfile?.finish().catch(() => {
      violations.push("CONTROL_CPU_CAPTURE_FAILED");
    });

    await workerCpuProfile?.finish().catch(() => {
      violations.push("WORKER_CPU_CAPTURE_FAILED");
    });

    await activityHistory
      ?.close()
      .then(async () => {
        await activityHistory?.publish("final", async (record) => await journal.append(record));
      })
      .catch(() => {
        violations.push("CONTROL_ACTIVITY_HISTORY_FAILED");
      });

    await driver?.close().catch(() => {
      violations.push("BROWSER_PROXY_TEARDOWN_FAILED");
    });
    await fixture?.close().catch(() => {
      violations.push("FIXTURE_TEARDOWN_RETAINS_DEBT");
    });
    if (fixture) {
      const sourceObserver = new Client({
        ...(await connectionConfig(options.profile, "pqe_pro_owner")),
        connectionTimeoutMillis: limits.sampleDeadlineMs,
        statement_timeout: limits.sampleDeadlineMs,
        query_timeout: limits.sampleDeadlineMs,
        application_name: "pqe.pro.performance.final-source-observer",
        options: "-c default_transaction_read_only=on -c lock_timeout=200",
      });
      sourceObserver.on("error", () => {
        violations.push("FINAL_SOURCE_OBSERVER_FAILED");
      });
      try {
        await sourceObserver.connect();
        const raw: unknown = (
          await sourceObserver.query<Record<string, unknown>>({
            text: "SELECT (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS source_server_id,current_database() AS database,count(*)::integer AS backends,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()",
          })
        ).rows[0];
        const proof = z
          .strictObject({
            source_server_id: z.literal(profile.id),
            database: z.literal(profile.database),
            backends: z.number().int().nonnegative(),
            transactions: z.number().int().nonnegative(),
          })
          .parse(raw);
        await journal.append({
          type: "final_source_absence",
          monotonicMs: performance.now(),
          proof,
          scope: "all other client backends in the exact owned source database after fixture close",
        });
        if (proof.backends !== 0 || proof.transactions !== 0) {
          violations.push("FINAL_SOURCE_ABSENCE_GATE");
        }
      } catch (error) {
        violations.push("FINAL_SOURCE_ABSENCE_UNCONFIRMED");
        await journal
          .append({
            type: "final_source_absence_failure",
            ...sanitizedFailure(error, frozen.manifest.sourceHashesFrozenBeforeRun),
          })
          .catch(() => {
            violations.push("FINAL_EVIDENCE_WRITER_FAILED");
          });
      } finally {
        await sourceObserver.end().catch(() => {
          violations.push("FINAL_SOURCE_OBSERVER_CLOSE_FAILED");
        });
      }
    }
    if (observer) {
      if (diagnosticOnly) {
        try {
          await observeControlIo({
            client: observer,
            expectedServerId: controlProfile.id,
            sequence: ++controlIoSequence,
            append: async (record) => await journal.append(record),
          });
        } catch (error) {
          violations.push("FINAL_CONTROL_IO_OBSERVATION_UNCONFIRMED");
          await journal
            .append({
              type: "final_control_io_observation_failure",
              ...sanitizedFailure(error, frozen.manifest.sourceHashesFrozenBeforeRun),
            })
            .catch(() => {
              violations.push("FINAL_EVIDENCE_WRITER_FAILED");
            });
        }
      }

      const provider = fixture?.provider.binding.generation;
      if (provider) {
        try {
          const row: unknown = (
            await observer.query<Record<string, unknown>>({
              text: "SELECT state FROM pqe_control.provider_generations WHERE id=$1",
              values: [provider],
            })
          ).rows[0];
          z.object({ state: z.literal("retired") }).parse(row);
        } catch {
          violations.push("FINAL_PROVIDER_RETIREMENT_GATE");
        }
      }
      await observer.end().catch(() => {
        violations.push("CONTROL_OBSERVER_CLOSE_FAILED");
      });
    }
    await journal.close().catch(() => {
      violations.push("FINAL_EVIDENCE_WRITER_FAILED");
    });
    let resultScope = "declared frozen local profile only";
    let resultStatus = failure || violations.length ? "failed" : "passed";
    if (options.mode === "smoke") {
      resultScope = "preflight only; never soak/performance certification";
    } else if (controlCpuProfiling) {
      resultScope =
        "instrumented coordinator CPU attribution only; never comparison, release or soak certification";
      if (resultStatus === "passed") {
        resultStatus = "diagnostic_passed";
      }
    } else if (diagnosticOnly) {
      resultScope =
        "bounded nominal control diagnostic for the frozen declared duration only; never comparison, release or soak certification";
      if (resultStatus === "passed") {
        resultStatus = "diagnostic_passed";
      }
    }

    await writeFile(
      join(directory, "performance-result.json"),
      JSON.stringify(
        {
          evidenceVersion,
          status: resultStatus,
          profile: options.profile,
          mode: options.mode,
          summaries,
          violations,
          failure: failure?.message ?? null,
          scope: resultScope,
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
  let reportScope =
    "This is only the declared frozen local reference profile; deployment-specific infrastructure/providers remain outside certification.";
  if (options.mode === "smoke") {
    reportScope = "This is preflight only and never performance or two-hour soak certification.";
  } else if (controlCpuProfiling) {
    reportScope =
      "This instrumented coordinator CPU diagnostic cannot certify a comparison, release gate or soak. GC VM-state samples are not total GC duration.";
  } else if (diagnosticOnly) {
    reportScope =
      "This is one bounded nominal-load control diagnostic only. It cannot certify a comparison, release gate or two-hour soak.";
  }

  let reportResult = failure || violations.length ? "failed" : "passed";

  if (reportResult === "passed" && (diagnosticOnly || controlCpuProfiling)) {
    reportResult = "diagnostic_passed";
  }

  const report = [
    controlCpuProfiling
      ? "# Coordinator CPU attribution diagnostic"
      : "# Frozen local performance qualification",
    "",
    `Profile: ${options.profile}. Mode: ${options.mode}. Result: ${reportResult}.`,
    "",
    "| Window | Offered | Attempts | Drops | Full | Cancellation intent | Cancellation fired | Active seconds |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...summaries.map(
      (summary) =>
        `| ${summary.id} | ${summary.offered} | ${summary.attempted} | ${summary.dropped} | ${summary.outcomes.full ?? 0} | ${summary.cancellationIntended} | ${summary.cancellationFired} | ${summary.actualActiveSeconds.toFixed(3)} |`,
    ),
    "",
    "Raw evidence: performance.jsonl. Frozen input/profile/threshold contract: performance-frozen.json. Detailed bounded cohorts/comparisons and violations: performance-result.json.",
    "",
    "Browser latency is validated DOM commit, not paint/image readiness. Engine CPU includes the three worker processes and the compiled coordinator; provider CPU is reported separately. Generators, browser and observers are excluded. CPU per attempt is reported only for isolated variant windows. Cancellation intent, timer firing, actual outcome and transport-close result remain distinct. Only a native AbortError after an observed abort is an aborted transport close; other close failures fail the gate. No active-window forced GC, threshold relaxation, automatic debt reconciliation or business retry is performed.",
    "",
    reportScope,
    "",
    `Violations: ${violations.length ? violations.join(", ") : "none recorded"}.`,
    "",
  ].join("\n");
  await writeFile(join(directory, "performance-report.md"), report, { flag: "wx", mode: 0o600 });
  if (failure || violations.length) {
    throw new Error("PERFORMANCE_QUALIFICATION_FAILED", { cause: failure });
  }
}
