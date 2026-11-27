import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const bindingSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: digest,
  artifactHash: digest,
});
const fenceSchema = bindingSchema.extend({
  action: z.literal("fenced"),
  proof: z.string().min(1).max(4096),
});
export const applicationCleanupStageSchema = z.enum([
  "authority",
  "authority_not_required",
  "worker_transition_draining",
  "worker_stop",
  "worker_fence",
  "worker_transition_orphan",
  "worker_retire",
  "worker_fence_fallback",
  "worker_cleanup",
  "coordination_close",
  "source_probe_close",
  "postgres_probe_close",
  "agent_close",
  "admin_close",
  "provider_close",
  "evidence_write",
]);
export type ApplicationCleanupStage = z.infer<typeof applicationCleanupStageSchema>;
const stageSchema = z.strictObject({
  stage: applicationCleanupStageSchema,
  generation: z.uuid().nullable(),
});
const failureSchema = stageSchema.extend({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/u) });
export type ApplicationCleanupFailure = z.infer<typeof failureSchema>;
export type ApplicationCleanupCompletion = z.infer<typeof stageSchema>;

export const applicationCleanupReportSchema = z
  .strictObject({
    version: z.literal(1),
    fixtureOwnerId: z.uuid(),
    workers: z
      .array(
        z.strictObject({
          binding: bindingSchema,
          retired: z.boolean(),
          trustedFence: fenceSchema.nullable(),
        }),
      )
      .max(128),
    provider: z.strictObject({
      providerId: z.uuid(),
      binding: bindingSchema,
      fencingConfirmed: z.boolean(),
    }),
    completed: z.array(stageSchema).max(2048),
    failures: z.array(failureSchema).max(1024),
    unconfirmedCapacityReleased: z.literal(false),
  })
  .superRefine((report, context) => {
    const workerIds = report.workers.map((worker) => worker.binding.generation);
    const outcomes = [...report.completed, ...report.failures];
    const keys = outcomes.map((outcome) => `${outcome.stage}/${outcome.generation ?? "global"}`);
    if (new Set(workerIds).size !== workerIds.length || new Set(keys).size !== keys.length) {
      context.addIssue({ code: "custom", message: "DUPLICATE_CLEANUP_EVIDENCE" });
      return;
    }
    for (const worker of report.workers) {
      if (worker.trustedFence && !sameBinding(worker.binding, worker.trustedFence)) {
        context.addIssue({ code: "custom", message: "FOREIGN_WORKER_FENCE" });
      }
    }
    for (const outcome of outcomes) {
      const workerStage = outcome.stage.startsWith("worker_");
      if (
        workerStage
          ? !outcome.generation || !workerIds.includes(outcome.generation)
          : outcome.generation !== null
      ) {
        context.addIssue({ code: "custom", message: "FOREIGN_STAGE_GENERATION" });
      }
    }
  });

export interface ApplicationCleanupReport {
  readonly version: 1;
  readonly fixtureOwnerId: string;
  readonly workers: readonly {
    readonly binding: Readonly<z.infer<typeof bindingSchema>>;
    readonly retired: boolean;
    readonly trustedFence: Readonly<z.infer<typeof fenceSchema>> | null;
  }[];
  readonly provider: {
    readonly providerId: string;
    readonly binding: Readonly<z.infer<typeof bindingSchema>>;
    readonly fencingConfirmed: boolean;
  };
  readonly completed: readonly Readonly<ApplicationCleanupCompletion>[];
  readonly failures: readonly Readonly<ApplicationCleanupFailure>[];
  readonly unconfirmedCapacityReleased: false;
}

function sameBinding(
  left: z.infer<typeof bindingSchema>,
  right: z.infer<typeof bindingSchema>,
): boolean {
  return (
    left.generation === right.generation &&
    left.runtimeId === right.runtimeId &&
    left.containerId === right.containerId &&
    left.artifactHash === right.artifactHash
  );
}

export function validateTrustedWorkerFence(
  binding: unknown,
  receipt: unknown,
): Readonly<z.infer<typeof fenceSchema>> {
  const owned = bindingSchema.parse(binding);
  const proof = fenceSchema.parse(receipt);
  if (!sameBinding(owned, proof)) {
    throw new Error("APPLICATION_FIXTURE_FOREIGN_FENCE");
  }
  return Object.freeze(proof);
}

/** Clone through the strict schema, then freeze the complete failure list and every nested evidence record. */
export function validateApplicationCleanupReport(raw: unknown): ApplicationCleanupReport {
  const report = applicationCleanupReportSchema.parse(raw);
  return Object.freeze({
    ...report,
    workers: Object.freeze(
      report.workers.map((worker) =>
        Object.freeze({
          ...worker,
          binding: Object.freeze(worker.binding),
          trustedFence: worker.trustedFence ? Object.freeze(worker.trustedFence) : null,
        }),
      ),
    ),
    provider: Object.freeze({
      ...report.provider,
      binding: Object.freeze(report.provider.binding),
    }),
    completed: Object.freeze(report.completed.map((completion) => Object.freeze(completion))),
    failures: Object.freeze(report.failures.map((failure) => Object.freeze(failure))),
  });
}

const issuedErrors = new WeakSet<ApplicationFixtureCleanupError>();
export class ApplicationFixtureCleanupError extends Error {
  readonly report: ApplicationCleanupReport;
  constructor(raw: unknown) {
    super("APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED");
    this.name = "ApplicationFixtureCleanupError";
    try {
      this.report = validateApplicationCleanupReport(raw);
    } catch (cause) {
      throw new Error("APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED", { cause });
    }
    issuedErrors.add(this);
    Object.freeze(this);
  }
}

export function getApplicationCleanupReport(error: unknown): ApplicationCleanupReport | null {
  return error instanceof ApplicationFixtureCleanupError && issuedErrors.has(error)
    ? error.report
    : null;
}

const expectationSchema = z.strictObject({ fixtureOwnerId: z.uuid(), workerGeneration: z.uuid() });
const globalCompletions: readonly ApplicationCleanupStage[] = [
  "authority",
  "coordination_close",
  "source_probe_close",
  "postgres_probe_close",
  "agent_close",
  "admin_close",
  "provider_close",
];
const workerCompletions: readonly ApplicationCleanupStage[] = [
  "worker_transition_draining",
  "worker_stop",
  "worker_fence",
  "worker_transition_orphan",
  "worker_fence_fallback",
];

/** Accept precisely one owned unidentified-acquisition refusal; any additional cleanup failure rejects the campaign. */
export function isExpectedUnidentifiedWorkerDebt(
  error: unknown,
  expected: { readonly fixtureOwnerId: string; readonly workerGeneration: string },
): error is ApplicationFixtureCleanupError {
  const expectation = expectationSchema.safeParse(expected);
  if (
    !expectation.success ||
    !(error instanceof ApplicationFixtureCleanupError) ||
    !issuedErrors.has(error)
  ) {
    return false;
  }
  const report = error.report;
  const worker = report.workers[0];
  const failure = report.failures[0];
  if (
    report.fixtureOwnerId !== expectation.data.fixtureOwnerId ||
    report.workers.length !== 1 ||
    worker?.binding.generation !== expectation.data.workerGeneration ||
    worker.retired ||
    !worker.trustedFence ||
    !report.provider.fencingConfirmed ||
    report.failures.length !== 1 ||
    failure?.generation !== expectation.data.workerGeneration ||
    failure.stage !== "worker_retire" ||
    failure.code !== "UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED"
  ) {
    return false;
  }
  const required = [
    "authority/global",
    ...workerCompletions.map((stage) => `${stage}/${expectation.data.workerGeneration}`),
    ...globalCompletions.filter((stage) => stage !== "authority").map((stage) => `${stage}/global`),
  ];
  return (
    report.completed.length === required.length &&
    report.completed.every(
      (completion, index) =>
        required[index] === `${completion.stage}/${completion.generation ?? "global"}`,
    )
  );
}
