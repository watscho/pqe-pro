import type { ActiveQualificationSet } from "./active-qualification.ts";
import type { QuietBootstrapContract } from "./quiet-audit-installation-policy.ts";
import type { Buffer } from "node:buffer";

export type QuietAuditProfile = "control" | "pg18";

export const quietAuditLimits = Object.freeze({
  configBytes: 64 * 1024,
  outputBytes: 128 * 1024,
  helperMemoryBytes: 64 * 1024 * 1024,
  helperNanoCpus: 250000000,
  helperPids: 16,
  maximumHelpers: 2,
  maximumObservations: 512,
  helperCommandMs: 15000,
  stopMs: 30000,
  startMs: 30000,
  restoreMs: 90000,
  totalQuietMs: 1800000,
});

export interface QuietAuditCustody {
  readonly runId: string;
  readonly sourceSha256: string;
  readonly bootstrapContract?: QuietBootstrapContract | undefined;
  check(): Promise<void>;
  record(stage: string, facts: Readonly<Record<string, unknown>>): Promise<void>;
}

/** Private server configuration; never include bytes in public evidence. */
export interface QuietAuditFile {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly size: number;
}

export interface QuietAuditTarget {
  readonly profile: QuietAuditProfile;
  readonly qualificationSet: ActiveQualificationSet;
  readonly serverId: string;
  readonly containerId: string;
  readonly daemonId: string;
  readonly imageId: string;
  readonly imageDigest: string;
  readonly architecture: "arm64" | "amd64";
  readonly volumeName: string;
  readonly volumeMount: string;
  readonly pgData: string;
  readonly dataRelativePath: string;
  readonly configPath: string;
  readonly postmasterStartedAt: string;
  readonly processStartedAt: string;
  readonly settingsSha256: string;
  readonly storageSha256: string;
  readonly containerSha256: string;
  readonly postgresElf: Buffer;
  readonly originalConfig: QuietAuditFile;
}

export interface QuietAuditHelper {
  readonly profile: QuietAuditProfile;
  readonly containerId: string;
  readonly daemonId: string;
  readonly imageId: string;
  readonly runId: string;
  readonly targetContainerId: string;
  readonly volumeName: string;
  readonly mode: "inspection" | "configuration";
}

export interface QuietAuditContainerState {
  readonly running: boolean;
  readonly pid: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly exitCode: number;
}

export interface QuietAuditFileStat {
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly regular: boolean;
  readonly symbolicLink: boolean;
}

/** Fixed owned-volume operations; callers cannot select another server or mount. */
export interface QuietAuditDocker {
  pin(profile: QuietAuditProfile): Promise<QuietAuditTarget>;
  assertTarget(target: QuietAuditTarget): Promise<QuietAuditContainerState>;
  createHelper(target: QuietAuditTarget, mode: QuietAuditHelper["mode"]): Promise<QuietAuditHelper>;
  assertHelper(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<void>;
  fenceHelper(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<void>;
  stopClean(target: QuietAuditTarget): Promise<QuietAuditContainerState>;
  start(target: QuietAuditTarget): Promise<QuietAuditContainerState>;
  reload(target: QuietAuditTarget): Promise<void>;
  readControlData(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<string>;
  statFile(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    relativePath: string,
  ): Promise<QuietAuditFileStat>;
  readFile(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    relativePath: string,
    offset: number,
    length: number,
  ): Promise<Buffer>;
  readConfig(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<QuietAuditFile>;
  publishConfig(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    expectedSha256: string,
    value: QuietAuditFile,
  ): Promise<QuietAuditFile>;
}

export interface QuietAuditAllocationBudget {
  readonly xids: number;
  readonly multixacts: number;
  readonly members: number;
}

export const quietAuditAllocationBudgets: Readonly<
  Record<QuietAuditProfile, QuietAuditAllocationBudget>
> = Object.freeze({
  control: Object.freeze({ xids: 354, multixacts: 13572360, members: 488604961 }),
  pg18: Object.freeze({ xids: 333, multixacts: 12011976, members: 432431137 }),
});
