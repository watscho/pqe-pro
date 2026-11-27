import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { z } from "zod";
import type { QuietAuditContainerState, QuietAuditTarget } from "./quiet-audit-contracts.ts";
import {
  permitsQuietOnRestart,
  quietRestorationQuiescenceSchema,
  quietSourceCensusSchema,
} from "./quiet-audit-headroom.ts";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const isoTimestampSchema = z.iso.datetime();
const timestampSchema = z
  .string()
  .min(20)
  .max(30)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u)
  .refine(
    (value) => isoTimestampSchema.safeParse(value).success && Number.isFinite(Date.parse(value)),
  );
const systemIdentifierSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/u)
  .refine((value) => {
    if (!/^[1-9][0-9]{0,19}$/u.test(value)) {
      return false;
    }

    return BigInt(value) <= 18446744073709551615n;
  });
const containerStateSchema = z
  .strictObject({
    running: z.boolean(),
    pid: z.number().int().min(0).max(2147483647),
    startedAt: timestampSchema,
    finishedAt: timestampSchema,
    exitCode: z.number().int().min(0).max(255),
  })
  .readonly();

export const quietOnRestartIntentSchema = z
  .strictObject({
    version: z.literal(1),
    runId: z.uuid(),
    quiescence: quietRestorationQuiescenceSchema,
    source: quietSourceCensusSchema,
    current: containerStateSchema,
    originalConfigSha256: digestSchema,
    debtReleased: z.literal(false),
  })
  .readonly();

export type QuietOnRestartIntent = z.infer<typeof quietOnRestartIntentSchema>;

export const quietOnRestartCompletedSchema = z
  .strictObject({
    version: z.literal(1),
    runId: z.uuid(),
    exited: containerStateSchema,
    started: containerStateSchema,
    debtReleased: z.literal(false),
  })
  .readonly();

export type QuietOnRestartCompleted = z.infer<typeof quietOnRestartCompletedSchema>;

export interface QuietOnRestartEvidenceInput {
  readonly runId: string;
  readonly target: QuietAuditTarget;
  readonly original: {
    readonly systemIdentifier: string;
    readonly schemaSha256: string;
  };
  readonly before: QuietAuditContainerState;
  readonly after: QuietAuditContainerState;
  readonly postmasterStartedAt: string;
  readonly intent: unknown;
  readonly completed: unknown;
}

const targetPinsSchema = z
  .strictObject({
    qualificationSet: z.literal(activeQualification.qualificationSet),
    profile: z.enum(["control", "pg18"]),
    serverId: z.uuid(),
    settingsSha256: digestSchema,
    originalConfigSha256: digestSchema,
  })
  .readonly();
const originalPinsSchema = z
  .strictObject({
    systemIdentifier: systemIdentifierSchema,
    schemaSha256: digestSchema,
  })
  .readonly();

/** Compare UTC observations at their recorded precision, without rounding nanosecond Docker births. */
function instant(value: string): bigint {
  const timestamp = timestampSchema.parse(value);
  const seconds = timestamp.slice(0, 19);
  const fraction = timestamp.length === 20 ? "" : timestamp.slice(20, -1);
  const milliseconds = Date.parse(`${seconds}Z`);

  assert.ok(Number.isSafeInteger(milliseconds), "QUIET_AUDIT_ON_RESTART_TIME_UNSUPPORTED");
  return BigInt(milliseconds) * 1000000n + BigInt(fraction.padEnd(9, "0"));
}

/** Restart evidence permits a changed birth only; the strict original ON verifier still owns readiness. */
export function assertQuietOnRestartEvidence(input: QuietOnRestartEvidenceInput): void {
  const runId = z.uuid().parse(input.runId);
  const target = targetPinsSchema.parse({
    qualificationSet: input.target.qualificationSet,
    profile: input.target.profile,
    serverId: input.target.serverId,
    settingsSha256: input.target.settingsSha256,
    originalConfigSha256: input.target.originalConfig.sha256,
  });
  const original = originalPinsSchema.parse({
    systemIdentifier: input.original.systemIdentifier,
    schemaSha256: input.original.schemaSha256,
  });
  const before = containerStateSchema.parse(input.before);
  const after = containerStateSchema.parse(input.after);
  const postmasterStartedAt = timestampSchema.parse(input.postmasterStartedAt);
  const intent = quietOnRestartIntentSchema.parse(input.intent);
  const completed = quietOnRestartCompletedSchema.parse(input.completed);
  const quiescence = intent.quiescence;

  assert.equal(intent.runId, runId, "QUIET_AUDIT_ON_RESTART_INTENT_RUN_CHANGED");
  assert.equal(completed.runId, runId, "QUIET_AUDIT_ON_RESTART_COMPLETED_RUN_CHANGED");
  assert.equal(quiescence.profile, target.profile, "QUIET_AUDIT_ON_RESTART_PROFILE_CHANGED");
  assert.equal(quiescence.serverId, target.serverId, "QUIET_AUDIT_ON_RESTART_SERVER_CHANGED");
  assert.equal(
    quiescence.systemIdentifier,
    original.systemIdentifier,
    "QUIET_AUDIT_ON_RESTART_SYSTEM_CHANGED",
  );
  assert.equal(
    quiescence.schemaSha256,
    original.schemaSha256,
    "QUIET_AUDIT_ON_RESTART_SCHEMA_CHANGED",
  );
  assert.equal(
    quiescence.configSha256,
    target.originalConfigSha256,
    "QUIET_AUDIT_ON_RESTART_CONFIG_CHANGED",
  );
  assert.equal(
    intent.originalConfigSha256,
    target.originalConfigSha256,
    "QUIET_AUDIT_ON_RESTART_ORIGINAL_CONFIG_CHANGED",
  );
  assert.equal(
    quiescence.profileSettingsSha256,
    target.settingsSha256,
    "QUIET_AUDIT_ON_RESTART_SETTINGS_CHANGED",
  );
  assert.equal(permitsQuietOnRestart(quiescence), true, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");

  assert.equal(before.running, true, "QUIET_AUDIT_ON_RESTART_BEFORE_NOT_RUNNING");
  assert.ok(before.pid > 0, "QUIET_AUDIT_ON_RESTART_BEFORE_PID_MISSING");
  assert.deepEqual(intent.current, before, "QUIET_AUDIT_ON_RESTART_CURRENT_CHANGED");
  assert.equal(completed.exited.running, false, "QUIET_AUDIT_ON_RESTART_EXIT_NOT_STOPPED");
  assert.equal(completed.exited.pid, 0, "QUIET_AUDIT_ON_RESTART_EXIT_PID_RETAINED");
  assert.equal(completed.exited.exitCode, 0, "QUIET_AUDIT_ON_RESTART_EXIT_UNCLEAN");
  assert.equal(
    completed.exited.startedAt,
    before.startedAt,
    "QUIET_AUDIT_ON_RESTART_EXIT_BIRTH_CHANGED",
  );

  const beforeBirth = instant(before.startedAt);
  const exitedAt = instant(completed.exited.finishedAt);
  const afterBirth = instant(after.startedAt);
  const priorPostmasterBirth = instant(quiescence.postmasterStartedAt);
  const restoredPostmasterBirth = instant(postmasterStartedAt);

  assert.ok(exitedAt >= beforeBirth, "QUIET_AUDIT_ON_RESTART_EXIT_TIME_REVERSED");
  assert.ok(
    priorPostmasterBirth >= beforeBirth && priorPostmasterBirth <= exitedAt,
    "QUIET_AUDIT_ON_RESTART_PRIOR_POSTMASTER_OUTSIDE_PROCESS",
  );
  assert.equal(after.running, true, "QUIET_AUDIT_ON_RESTART_AFTER_NOT_RUNNING");
  assert.ok(after.pid > 0, "QUIET_AUDIT_ON_RESTART_AFTER_PID_MISSING");
  assert.deepEqual(completed.started, after, "QUIET_AUDIT_ON_RESTART_STARTED_CHANGED");
  assert.ok(afterBirth > beforeBirth, "QUIET_AUDIT_ON_RESTART_BIRTH_NOT_FRESH");
  assert.ok(afterBirth > exitedAt, "QUIET_AUDIT_ON_RESTART_START_BEFORE_EXIT");
  assert.ok(
    restoredPostmasterBirth > priorPostmasterBirth,
    "QUIET_AUDIT_ON_RESTART_POSTMASTER_NOT_FRESH",
  );
  assert.ok(
    restoredPostmasterBirth >= afterBirth,
    "QUIET_AUDIT_ON_RESTART_POSTMASTER_BEFORE_CONTAINER",
  );
}
