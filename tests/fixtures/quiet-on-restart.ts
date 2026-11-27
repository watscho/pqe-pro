import { activeQualification } from "../pro/active-qualification.ts";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { QuietAuditTarget } from "../pro/quiet-audit-contracts.ts";
import type {
  QuietOnRestartEvidenceInput,
  quietOnRestartCompletedSchema,
  quietOnRestartIntentSchema,
} from "../pro/quiet-audit-restoration-evidence.ts";

type DeepMutable<Value> = Value extends object
  ? { -readonly [Key in keyof Value]: DeepMutable<Value[Key]> }
  : Value;

/** Mutable receipt fixtures contain no credentials and perform no external I/O. */
export function createQuietOnRestartFixture(profile: "control" | "pg18" = "control") {
  const runId = "11111111-1111-4111-8111-111111111111";
  const serverId =
    profile === "control" ? activeQualification.ids.control : activeQualification.ids.pg18;
  const pgData =
    profile === "control" ? "/var/lib/postgresql/data/pqe-data" : "/var/lib/postgresql/pqe-data";
  const original = {
    systemIdentifier: "7621234567890123456",
    schemaSha256: "a".repeat(64),
  };
  const bytes = Buffer.from("# Quiet restart fixture.\n");
  const originalConfig = Object.freeze({
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    uid: 999,
    gid: 999,
    mode: 0o600,
    size: bytes.length,
  });
  const before = {
    running: true,
    pid: 101,
    startedAt: "2026-10-30T10:00:00.000000100Z",
    finishedAt: "0001-01-01T00:00:00Z",
    exitCode: 0,
  };
  const exited = {
    running: false,
    pid: 0,
    startedAt: before.startedAt,
    finishedAt: "2026-10-30T10:00:00.000002100Z",
    exitCode: 0,
  };
  const after = {
    running: true,
    pid: 202,
    startedAt: "2026-10-30T10:00:00.000002200Z",
    finishedAt: exited.finishedAt,
    exitCode: 0,
  };
  const postgresElf = Buffer.alloc(64);

  postgresElf.set([127, 69, 76, 70, 2, 1, 1, 0]);
  postgresElf.writeUInt16LE(3, 16);
  postgresElf.writeUInt16LE(183, 18);
  const target: QuietAuditTarget = Object.freeze({
    profile,
    qualificationSet: activeQualification.qualificationSet,
    serverId,
    containerId: (profile === "control" ? "1" : "2").repeat(64),
    daemonId: "fixture-daemon",
    imageId: `sha256:${"3".repeat(64)}`,
    imageDigest: `postgres@sha256:${"3".repeat(64)}`,
    architecture: "arm64",
    volumeName: `pqe-pro-${profile}-${serverId}-data`,
    volumeMount: profile === "control" ? "/var/lib/postgresql/data" : "/var/lib/postgresql",
    pgData,
    dataRelativePath: "pqe-data",
    configPath: `${pgData}/postgresql.auto.conf`,
    postmasterStartedAt: "2026-10-30T10:00:00.000001Z",
    processStartedAt: before.startedAt,
    settingsSha256: "b".repeat(64),
    storageSha256: "4".repeat(64),
    containerSha256: "5".repeat(64),
    postgresElf,
    originalConfig,
  });
  const intent: DeepMutable<z.input<typeof quietOnRestartIntentSchema>> = {
    version: 1,
    runId,
    quiescence: {
      scope: "restoration_quiescence_only",
      profile,
      serverId,
      systemIdentifier: original.systemIdentifier,
      postmasterStartedAt: target.postmasterStartedAt,
      mode: "on",
      configSha256: originalConfig.sha256,
      profileSettingsSha256: target.settingsSha256,
      schemaSha256: original.schemaSha256,
      pendingRestart: true,
      pendingSettings: [
        {
          name: "max_connections",
          setting: "64",
          unit: null,
          context: "postmaster",
          source: "command line",
          sourceFile: null,
        },
        {
          name: "shared_buffers",
          setting: "4096",
          unit: "8kB",
          context: "postmaster",
          source: "command line",
          sourceFile: null,
        },
      ],
      mutexOwned: true,
      otherClients: 0,
      otherTransactions: 0,
      preparedTransactions: 0,
      ownership: { generations: 0, operations: 0, providerGenerations: 0, providerOperations: 0 },
    },
    source: {
      scope: "quiet_preparation_source_census",
      profile: "pg17",
      serverId: activeQualification.ids.pg17,
      serverVersion: 170011,
      tls: true,
      mode: "on",
      otherClients: 0,
      otherTransactions: 0,
      preparedTransactions: 0,
    },
    current: { ...before },
    originalConfigSha256: originalConfig.sha256,
    debtReleased: false,
  };
  const completed: DeepMutable<z.input<typeof quietOnRestartCompletedSchema>> = {
    version: 1,
    runId,
    exited,
    started: { ...after },
    debtReleased: false,
  };

  return {
    runId,
    target,
    original,
    before,
    after,
    postmasterStartedAt: "2026-10-30T10:00:00.000003Z",
    intent,
    completed,
  } satisfies QuietOnRestartEvidenceInput;
}

export type QuietOnRestartFixture = ReturnType<typeof createQuietOnRestartFixture>;
