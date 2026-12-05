import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { lstat, open, readFile, realpath, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { observeNativeReadSet } from "./native-read-set.ts";
import { quietBootstrapContractSchema } from "./quiet-audit-installation-policy.ts";
import {
  quietAuditLimits,
  type QuietAuditFile,
  type QuietAuditTarget,
} from "./quiet-audit-contracts.ts";

export const quietAuditOperatorPath = resolve(".runtime/quiet-audit.operator.lock");
export const quietAuditWatchdogScript = resolve("tests/pro/quiet-audit-watchdog.ts");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const profile = z.enum(["control", "pg18"]);
const boundedText = z.string().min(1).max(4096);
const execute = promisify(execFile);

export const quietAuditHelperSchema = z.strictObject({
  profile,
  containerId: digest,
  daemonId: boundedText,
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  runId: z.uuid(),
  targetContainerId: digest,
  volumeName: z.string().regex(/^[a-zA-Z0-9_.-]{1,255}$/u),
  mode: z.enum(["inspection", "configuration"]),
});

const encodedFileSchema = z.strictObject({
  base64: z.string().max(Math.ceil(quietAuditLimits.configBytes / 3) * 4),
  sha256: digest,
  uid: z.number().int().nonnegative().max(2147483647),
  gid: z.number().int().nonnegative().max(2147483647),
  mode: z.number().int().min(0).max(0o777),
  size: z.number().int().min(0).max(quietAuditLimits.configBytes),
});

export const quietAuditTargetSchema = z.strictObject({
  profile,
  qualificationSet: z.literal(activeQualification.qualificationSet),
  serverId: z.uuid(),
  containerId: digest,
  daemonId: boundedText,
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  imageDigest: boundedText,
  architecture: z.enum(["arm64", "amd64"]),
  volumeName: z.string().regex(/^[a-zA-Z0-9_.-]{1,255}$/u),
  volumeMount: boundedText,
  pgData: boundedText,
  dataRelativePath: boundedText,
  configPath: boundedText,
  postmasterStartedAt: boundedText,
  processStartedAt: boundedText,
  settingsSha256: digest,
  storageSha256: digest,
  containerSha256: digest,
  postgresElfBase64: z.string().min(1).max(344),
  originalConfig: encodedFileSchema,
});

export const quietAuditOperatorSchema = z
  .strictObject({
    version: z.literal(1),
    qualificationSet: z.literal(activeQualification.qualificationSet),
    runId: z.uuid(),
    ownerPid: z.number().int().positive(),
    ownerStartedAt: boundedText,
    watchdogPid: z.number().int().positive(),
    watchdogStartedAt: boundedText,
    watchdogSha256: digest,
    sourceSha256: digest,
    bootstrapContract: quietBootstrapContractSchema.optional(),
    directory: boundedText,
  })
  .refine(
    (operator) => operator.ownerPid !== operator.watchdogPid,
    "QUIET_AUDIT_WATCHDOG_MUST_BE_INDEPENDENT",
  );

export const quietAuditArmedReceiptSchema = z.strictObject({
  version: z.literal(1),
  runId: z.uuid(),
  ownerPid: z.number().int().positive(),
  watchdogPid: z.number().int().positive(),
  maximumQuietMs: z.literal(quietAuditLimits.totalQuietMs),
  restorationReserveMs: z.literal(quietAuditLimits.restoreMs),
  sourceSha256: digest,
  bootstrapContract: quietBootstrapContractSchema.optional(),
});

export const quietAuditStateSchema = z
  .strictObject({
    version: z.literal(1),
    runId: z.uuid(),
    ownerPid: z.number().int().positive(),
    sourceSha256: digest,
    bootstrapContract: quietBootstrapContractSchema.optional(),
    phase: z.enum([
      "pinned",
      "armed",
      "stopping",
      "offline",
      "starting_off",
      "quiet",
      "restoring",
      "restored",
      "failed_guarded",
    ]),
    targets: z.array(quietAuditTargetSchema).length(2),
    offConfigs: z.array(z.strictObject({ profile, file: encodedFileSchema })).length(2),
    helpers: z.array(quietAuditHelperSchema).max(quietAuditLimits.maximumHelpers),
    onlineFacts: z.array(z.strictObject({ profile, value: z.unknown() })).length(2),
    observations: z.number().int().min(0).max(quietAuditLimits.maximumObservations),
    restorationConfirmed: z.boolean(),
    restorationReceipt: z.string().min(1).max(4096).nullable(),
  })
  .superRefine((state, context) => {
    for (const values of [state.targets, state.offConfigs, state.onlineFacts]) {
      if (new Set(values.map((value) => value.profile)).size !== 2) {
        context.addIssue({ code: "custom", message: "QUIET_AUDIT_DUPLICATE_PROFILE" });
      }
    }
    const identifiers = new Set<string>();
    for (const helper of state.helpers) {
      const target = state.targets.find((value) => value.profile === helper.profile);
      if (
        !target ||
        identifiers.has(helper.containerId) ||
        helper.runId !== state.runId ||
        helper.targetContainerId !== target.containerId ||
        helper.daemonId !== target.daemonId ||
        helper.imageId !== target.imageId ||
        helper.volumeName !== target.volumeName
      ) {
        context.addIssue({ code: "custom", message: "QUIET_AUDIT_HELPER_BINDING" });
      }
      identifiers.add(helper.containerId);
    }
  });
export type QuietAuditState = z.infer<typeof quietAuditStateSchema>;
export type QuietAuditOperator = z.infer<typeof quietAuditOperatorSchema>;

export function quietAuditHash(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function encodeQuietAuditFile(value: QuietAuditFile) {
  assert.equal(value.bytes.length, value.size);
  assert.equal(quietAuditHash(value.bytes), value.sha256);
  return encodedFileSchema.parse({
    base64: value.bytes.toString("base64"),
    sha256: value.sha256,
    uid: value.uid,
    gid: value.gid,
    mode: value.mode,
    size: value.size,
  });
}

export function decodeQuietAuditFile(input: unknown): QuietAuditFile {
  const value = encodedFileSchema.parse(input);
  const bytes = Buffer.from(value.base64, "base64");
  assert.equal(bytes.toString("base64"), value.base64, "QUIET_AUDIT_CONFIG_ENCODING");
  assert.equal(bytes.length, value.size, "QUIET_AUDIT_CONFIG_SIZE");
  assert.equal(quietAuditHash(bytes), value.sha256, "QUIET_AUDIT_CONFIG_HASH");
  const { base64, ...metadata } = value;
  assert.equal(base64.length % 4, 0);
  return Object.freeze({ ...metadata, bytes });
}

export function encodeQuietAuditTarget(target: QuietAuditTarget) {
  const { postgresElf, originalConfig, ...rest } = target;
  return quietAuditTargetSchema.parse({
    ...rest,
    postgresElfBase64: postgresElf.toString("base64"),
    originalConfig: encodeQuietAuditFile(originalConfig),
  });
}

export function decodeQuietAuditTarget(input: unknown): QuietAuditTarget {
  const value = quietAuditTargetSchema.parse(input);
  const { postgresElfBase64, originalConfig, ...rest } = value;
  const postgresElf = Buffer.from(postgresElfBase64, "base64");
  assert.equal(postgresElf.toString("base64"), postgresElfBase64);
  assert.ok(postgresElf.length >= 20 && postgresElf.length <= 256);
  return Object.freeze({
    ...rest,
    postgresElf,
    originalConfig: decodeQuietAuditFile(originalConfig),
  });
}

export function ownedQuietOffFile(target: QuietAuditTarget, runId: string): QuietAuditFile {
  z.uuid().parse(runId);
  const suffix = Buffer.from(`\n# PQE quiet audit ${runId}\nautovacuum = 'off'\n`);
  const bytes = Buffer.concat([target.originalConfig.bytes, suffix]);
  assert.ok(bytes.length <= quietAuditLimits.configBytes, "QUIET_AUDIT_CONFIG_BOUND");
  return Object.freeze({
    bytes,
    sha256: quietAuditHash(bytes),
    uid: target.originalConfig.uid,
    gid: target.originalConfig.gid,
    mode: target.originalConfig.mode,
    size: bytes.length,
  });
}

/** Fresh bounded local reads keep per-window custody checks outside the fs thread pool. */
export function readQuietPrivateJson(path: string, maximum = 1024 * 1024): Promise<unknown> {
  return Promise.resolve().then(() => {
    assert.ok(Number.isSafeInteger(maximum) && maximum > 0 && maximum <= 1024 * 1024);
    assert.equal(realpathSync.native(path), resolve(path), "QUIET_AUDIT_PRIVATE_PATH");
    const metadata = lstatSync(path);
    const ownerUid = process.getuid?.();
    assert.ok(ownerUid !== undefined, "QUIET_AUDIT_UNIX_REQUIRED");

    function assertIdentity(actual: typeof metadata): void {
      assert.ok(actual.isFile() && !actual.isSymbolicLink() && actual.nlink === 1);
      assert.equal(actual.uid, ownerUid);
      assert.equal(actual.mode & 0o777, 0o600);
      assert.equal(actual.dev, metadata.dev);
      assert.equal(actual.ino, metadata.ino);
      assert.equal(actual.size, metadata.size);
      // The change time is not compared: on the reference host it moves without any write by this project.
      assert.equal(actual.mtimeMs, metadata.mtimeMs);
    }

    assertIdentity(metadata);
    assert.ok(metadata.size <= maximum, "QUIET_AUDIT_PRIVATE_BOUND");
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      assertIdentity(fstatSync(descriptor));
      const bytes = Buffer.alloc(metadata.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(descriptor, bytes, length, bytes.length - length, length);
        if (count === 0) {
          break;
        }
        length += count;
      }
      assert.equal(length, metadata.size, "QUIET_AUDIT_PRIVATE_BOUND");
      assertIdentity(fstatSync(descriptor));
      assertIdentity(lstatSync(path));
      assert.equal(realpathSync.native(path), resolve(path), "QUIET_AUDIT_PRIVATE_PATH");
      const parsed: unknown = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      return parsed;
    } finally {
      closeSync(descriptor);
    }
  });
}

export async function writeQuietPrivateJson(path: string, value: unknown, replace = false) {
  const bytes = Buffer.from(JSON.stringify(value) + "\n");
  assert.ok(bytes.length <= 1024 * 1024, "QUIET_AUDIT_PRIVATE_BOUND");
  const destination = replace ? `${path}.${randomUUID()}.tmp` : path;
  const file = await open(destination, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }

  if (replace) {
    await rename(destination, path);
  }

  const parent = await open(dirname(path), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

/** Only the exact recorded child is an owned observer; unrelated peers still fail. */
export async function isOwnedQuietAuditWatchdog(
  entry: { readonly pid: number; readonly parent: number; readonly command: string },
  ownerPids: ReadonlySet<number>,
): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await readQuietPrivateJson(quietAuditOperatorPath, 8192);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
      return false;
    }
    throw error;
  }

  const operator = quietAuditOperatorSchema.parse(raw);
  if (entry.pid !== operator.watchdogPid || !ownerPids.has(operator.ownerPid)) {
    return false;
  }

  assert.equal(entry.parent, operator.ownerPid, "QUIET_AUDIT_WATCHDOG_PARENT");
  const expectedArguments = [quietAuditWatchdogScript, join(operator.directory, "state.json")];
  const argumentsList = entry.command.trim().split(/\s+/u);
  const scriptIndex = argumentsList.indexOf(quietAuditWatchdogScript);
  assert.ok(scriptIndex >= 1 && argumentsList.length <= 32, "QUIET_AUDIT_WATCHDOG_COMMAND");
  assert.deepEqual(argumentsList.slice(scriptIndex), expectedArguments);
  assert.equal(quietAuditHash(await readFile(quietAuditWatchdogScript)), operator.watchdogSha256);
  assert.equal(await realpath(operator.directory), resolve(operator.directory));
  assert.equal(operator.directory, resolve(".runtime/quiet-audit", operator.runId));
  process.kill(operator.ownerPid, 0);
  process.kill(operator.watchdogPid, 0);
  for (const [pid, expected] of [
    [operator.ownerPid, operator.ownerStartedAt],
    [operator.watchdogPid, operator.watchdogStartedAt],
  ] as const) {
    const actual = await execute("ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 2000,
      maxBuffer: 4096,
    });
    assert.equal(actual.stdout.trim(), expected, "QUIET_AUDIT_PROCESS_IDENTITY_CHANGED");
  }
  return true;
}

export async function assertQuietAuditCapability(ownerPids: ReadonlySet<number>): Promise<void> {
  let raw: unknown;
  try {
    raw = await readQuietPrivateJson(quietAuditOperatorPath, 8192);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
      return;
    }
    throw error;
  }
  const operator = quietAuditOperatorSchema.parse(raw);
  assert.equal(operator.directory, resolve(".runtime/quiet-audit", operator.runId));
  assert.equal(ownerPids.has(operator.ownerPid), true, "QUIET_AUDIT_FOREIGN_OWNER");
  process.kill(operator.ownerPid, 0);
  process.kill(operator.watchdogPid, 0);
  const [stateValue, armedValue] = await observeNativeReadSet([
    readQuietPrivateJson(join(operator.directory, "state.json")),
    readQuietPrivateJson(join(operator.directory, "watchdog-armed.json"), 8192),
  ]);
  const state = quietAuditStateSchema.parse(stateValue);
  assert.equal(state.runId, operator.runId);
  assert.equal(state.ownerPid, operator.ownerPid);
  assert.equal(state.sourceSha256, operator.sourceSha256);
  assert.equal(
    state.bootstrapContract,
    operator.bootstrapContract,
    "QUIET_AUDIT_BOOTSTRAP_BINDING",
  );
  assert.equal(state.phase, "quiet", "QUIET_AUDIT_ADMISSION_CLOSED");
  assert.equal(state.restorationConfirmed, false);
  const armed = quietAuditArmedReceiptSchema.parse(armedValue);
  assert.equal(armed.runId, operator.runId);
  assert.equal(armed.ownerPid, operator.ownerPid);
  assert.equal(armed.watchdogPid, operator.watchdogPid);
  assert.equal(armed.sourceSha256, operator.sourceSha256);
  assert.equal(
    armed.bootstrapContract,
    operator.bootstrapContract,
    "QUIET_AUDIT_BOOTSTRAP_BINDING",
  );
}

export async function assertNoQuietAuditCustody(): Promise<void> {
  try {
    await lstat(quietAuditOperatorPath);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new Error("QUIET_AUDIT_UNRESOLVED_CUSTODY");
}

export async function recordQuietHelperExit(
  directory: string,
  runId: string,
  facts: Readonly<Record<string, unknown>>,
): Promise<void> {
  const helper = quietAuditHelperSchema.parse(facts.helper);
  assert.equal(helper.runId, runId);
  const state = z
    .strictObject({
      running: z.literal(false),
      pid: z.literal(0),
      startedAt: z.string().min(1).max(64),
      finishedAt: z.string().min(1).max(64),
      exitCode: z.number().int(),
    })
    .parse(facts.state);
  const receipt = { version: 1, runId, helper, state, physicalExitConfirmed: true };
  const path = join(directory, `helper-exit-${helper.containerId}.json`);
  try {
    const existing = await readQuietPrivateJson(path, 8192);
    assert.deepEqual(existing, receipt, "QUIET_AUDIT_HELPER_EXIT_RECEIPT_CHANGED");
    return;
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT") {
      throw error;
    }
  }
  await writeQuietPrivateJson(path, receipt);
}
