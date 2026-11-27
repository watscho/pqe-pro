import { activeQualification } from "./active-qualification.ts";
import { observeQuietBudgetBaseline } from "./quiet-audit-budget.ts";
import {
  assertQuietInstallationPrerequisites,
  quietAuditSchemaExclusions,
  quietBootstrapAllocationBound,
  quietBootstrapContractSchema,
  type QuietBootstrapContract,
} from "./quiet-audit-installation-policy.ts";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { TLSSocket } from "node:tls";
import { Client } from "pg";
import { z } from "zod";
import {
  controlOperationV6AttestationSql,
  controlOperationV6Definitions,
  controlOperationV6Digest,
  controlOperationV6Version,
  controlOperationV7AttestationSql,
  controlOperationV7Definitions,
  controlOperationV7Digest,
  controlOperationV7Version,
  controlOperationV8AttestationSql,
  controlOperationV8Definitions,
  controlOperationV8Digest,
  controlOperationV8Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  controlOutcomeLookupAttestationSql,
  controlOutcomeLookupDefinitions,
  controlOutcomeLookupDigest,
  controlOutcomeLookupVersion,
  controlOutcomeLookupV2AttestationSql,
  controlOutcomeLookupV2Definitions,
  controlOutcomeLookupV2Digest,
  controlOutcomeLookupV2Version,
} from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import {
  registeredSessionBorrowV1AttestationSql,
  registeredSessionBorrowV1Definitions,
  registeredSessionBorrowV1Digest,
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV2AttestationSql,
  registeredSessionBorrowV2Definitions,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2Version,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";
import { fingerprintQuiescenceGuard } from "./control-v6-bootstrap-state.mjs";
import { connectionConfig, parseProfileSettings, profileTarget } from "./profiles.mjs";
import {
  quietAuditAllocationBudgets,
  quietAuditLimits,
  type QuietAuditAllocationBudget,
  type QuietAuditCustody,
  type QuietAuditDocker,
  type QuietAuditHelper,
  type QuietAuditProfile,
  type QuietAuditTarget,
} from "./quiet-audit-contracts.ts";

const maximumUint32 = 4294967295;
const memberSafeThreshold = 2147483647;
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const uint32Schema = z.number().int().min(0).max(maximumUint32);
const normalXidSchema = uint32Schema.min(3);
const multixactSchema = uint32Schema.min(1);
const boundedCountSchema = z.number().int().min(0).max(2147483647);
const oidSchema = uint32Schema.min(1);
const systemIdentifierSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/u)
  .refine((value) => {
    if (!/^[1-9][0-9]{0,19}$/u.test(value)) {
      return false;
    }

    return BigInt(value) <= 18446744073709551615n;
  });
const timestampSchema = z.iso.datetime({ precision: 6 });

export const quietCheckpointSchema = z
  .strictObject({
    nextXid: normalXidSchema,
    oldestXid: normalXidSchema,
    oldestXidDatabase: oidSchema,
    nextMultixact: multixactSchema,
    oldestMultixact: multixactSchema,
    oldestMultixactDatabase: oidSchema,
    nextOffset: uint32Schema,
    checkpointLsn: z.string().regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/u),
  })
  .superRefine((checkpoint, context) => {
    if (
      checkpoint.nextOffset === 0 &&
      (checkpoint.nextMultixact !== 1 || checkpoint.oldestMultixact !== 1)
    ) {
      context.addIssue({ code: "custom", message: "QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED" });
    }
  })
  .readonly();

export type QuietCheckpoint = z.infer<typeof quietCheckpointSchema>;

/** Corroborate the fixed installer proof before ON restoration; observations never replace that proof. */
export function proveQuietBootstrapAllocation(
  rawContract: unknown,
  rawProfile: unknown,
  rawBefore: unknown,
  rawAfter: unknown,
) {
  const contract = quietBootstrapContractSchema.parse(rawContract);
  const profile = z.enum(["control", "pg18"]).parse(rawProfile);
  const before = quietCheckpointSchema.parse(rawBefore);
  const after = quietCheckpointSchema.parse(rawAfter);
  const consumed = Object.freeze({
    xids: after.nextXid - before.nextXid,
    multixacts: after.nextMultixact - before.nextMultixact,
    members: after.nextOffset - before.nextOffset,
  });
  const reserve = quietAuditAllocationBudgets[profile];

  for (const allocator of ["xids", "multixacts", "members"] as const) {
    assert.ok(
      quietBootstrapAllocationBound[allocator] <= reserve[allocator],
      "QUIET_BOOTSTRAP_ALLOCATION_RESERVE_INSUFFICIENT",
    );
    assert.ok(consumed[allocator] >= 0, "QUIET_BOOTSTRAP_ALLOCATION_COUNTER_REVERSED");
    assert.ok(
      consumed[allocator] <= quietBootstrapAllocationBound[allocator],
      "QUIET_BOOTSTRAP_ALLOCATION_BOUND_EXCEEDED",
    );
  }

  return Object.freeze({
    version: 1,
    contract,
    profile,
    before,
    after,
    consumed,
    bound: quietBootstrapAllocationBound,
    reserve,
  });
}

export const quietDatabaseFactsSchema = z
  .strictObject({
    oid: oidSchema,
    name: z.string().min(1).max(63),
    allowsConnections: z.boolean(),
    template: z.boolean(),
    frozenXid: normalXidSchema,
    minimumMultixact: multixactSchema,
  })
  .readonly();

export type QuietDatabaseFacts = z.infer<typeof quietDatabaseFactsSchema>;

const databasesSchema = z
  .array(quietDatabaseFactsSchema)
  .min(4)
  .max(64)
  .superRefine((values, context) => {
    const identifiers = new Set<number>();
    const names = new Set<string>();

    for (const value of values) {
      if (identifiers.has(value.oid) || names.has(value.name)) {
        context.addIssue({ code: "custom", message: "QUIET_DATABASE_IDENTITY_DUPLICATE" });
      }

      identifiers.add(value.oid);
      names.add(value.name);
    }
  })
  .readonly();

const ownershipSchema = z
  .strictObject({
    generations: boundedCountSchema.nullable(),
    operations: boundedCountSchema.nullable(),
    providerGenerations: boundedCountSchema.nullable(),
    providerOperations: boundedCountSchema.nullable(),
  })
  .readonly();

export const quietOnlineFactsSchema = z
  .strictObject({
    version: z.literal(1),
    scope: z.enum(["quiet_eligibility", "restoration_only"]),
    restorationMode: z.enum(["not_restoration", "normal", "emergency"]),
    profile: z.enum(["control", "pg18"]),
    serverId: z.uuid(),
    systemIdentifier: systemIdentifierSchema,
    serverVersion: z.union([z.literal(170011), z.literal(180006)]),
    postmasterStartedAt: timestampSchema,
    mode: z.enum(["on", "off"]),
    dataDirectory: z.string().min(1).max(512),
    configFile: z.string().min(1).max(512),
    configSha256: fingerprintSchema,
    configurationSource: z.string().min(1).max(512).nullable(),
    profileSettingsSha256: fingerprintSchema,
    allSettingsSha256: fingerprintSchema,
    schemaSha256: fingerprintSchema,
    xidFreezeMaxAge: z.number().int().min(100000).max(2000000000),
    multixactFreezeMaxAge: z.number().int().min(10000).max(2000000000),
    checkpoint: quietCheckpointSchema,
    databases: databasesSchema,
    ownership: ownershipSchema,
    mutexOwned: z.boolean(),
    otherClients: boundedCountSchema,
    otherTransactions: boundedCountSchema,
    preparedTransactions: boundedCountSchema,
    launcherCount: z.number().int().min(0).max(1),
  })
  .readonly();

export type QuietOnlineFacts = z.infer<typeof quietOnlineFactsSchema>;

const restorationPendingSettingsSchema = z
  .array(
    z
      .strictObject({
        name: z
          .string()
          .min(1)
          .max(63)
          .regex(/^[a-z][a-z0-9_.]*$/u),
        setting: z.string().min(1).max(128),
        unit: z.string().min(1).max(32).nullable(),
        context: z.string().min(1).max(32),
        source: z.string().min(1).max(64),
        sourceFile: z.string().min(1).max(512).nullable(),
      })
      .readonly(),
  )
  .max(2)
  .superRefine((settings, context) => {
    const names = new Set<string>();

    for (const setting of settings) {
      if (names.has(setting.name)) {
        context.addIssue({ code: "custom", message: "QUIET_PENDING_SETTING_DUPLICATE" });
      }

      names.add(setting.name);
    }
  })
  .readonly();

export const quietRestorationQuiescenceSchema = z
  .strictObject({
    scope: z.literal("restoration_quiescence_only"),
    profile: z.enum(["control", "pg18"]),
    serverId: z.uuid(),
    systemIdentifier: systemIdentifierSchema,
    postmasterStartedAt: timestampSchema,
    mode: z.enum(["on", "off"]),
    configSha256: fingerprintSchema,
    profileSettingsSha256: fingerprintSchema,
    schemaSha256: fingerprintSchema,
    pendingRestart: z.boolean(),
    pendingSettings: restorationPendingSettingsSchema,
    mutexOwned: z.boolean(),
    otherClients: boundedCountSchema,
    otherTransactions: boundedCountSchema,
    preparedTransactions: boundedCountSchema,
    ownership: ownershipSchema,
  })
  .superRefine((facts, context) => {
    if (facts.pendingRestart !== facts.pendingSettings.length > 0) {
      context.addIssue({ code: "custom", message: "QUIET_PENDING_SETTINGS_INCONSISTENT" });
    }
  })
  .readonly();

export type QuietRestorationQuiescence = z.infer<typeof quietRestorationQuiescenceSchema>;

/** A caller must still bind original identities and hashes; this grants no readiness or debt release. */
export function permitsQuietOnRestart(input: unknown): boolean {
  let facts: QuietRestorationQuiescence;

  try {
    const parsed = quietRestorationQuiescenceSchema.safeParse(input);

    if (!parsed.success) {
      return false;
    }

    facts = parsed.data;
  } catch {
    return false;
  }

  if (
    !facts.mutexOwned ||
    facts.otherClients !== 0 ||
    facts.otherTransactions !== 0 ||
    facts.preparedTransactions !== 0 ||
    !Object.values(facts.ownership).every((count) => count === 0)
  ) {
    return false;
  }

  if (facts.mode === "off") {
    return !facts.pendingRestart;
  }

  if (!facts.pendingRestart) {
    return false;
  }

  return facts.pendingSettings.every((setting) => {
    if (
      setting.context !== "postmaster" ||
      setting.source !== "command line" ||
      setting.sourceFile !== null
    ) {
      return false;
    }

    if (setting.name === "max_connections") {
      return setting.setting === "64" && setting.unit === null;
    }

    if (setting.name === "shared_buffers") {
      return setting.setting === "4096" && setting.unit === "8kB";
    }

    return false;
  });
}

export const quietControlDataSchema = z
  .strictObject({
    systemIdentifier: systemIdentifierSchema,
    controlVersion: z.union([z.literal(1700), z.literal(1800)]),
    catalogVersion: z.union([z.literal(202406281), z.literal(202506291)]),
    state: z.literal("shut down"),
    blockSize: z.literal(8192),
    walBlockSize: z.literal(8192),
    walSegmentBytes: z.literal(16777216),
    checkpoint: quietCheckpointSchema,
  })
  .readonly();

export type QuietControlData = z.infer<typeof quietControlDataSchema>;

export const quietElfSchema = z
  .strictObject({
    architecture: z.enum(["amd64", "arm64"]),
    byteOrder: z.enum(["little", "big"]),
    machine: z.union([z.literal(62), z.literal(183)]),
    headerSha256: fingerprintSchema,
  })
  .readonly();

export type QuietElf = z.infer<typeof quietElfSchema>;

const allocationBudgetSchema = z
  .strictObject({
    xids: z
      .number()
      .int()
      .positive()
      .max(memberSafeThreshold - 1),
    multixacts: z
      .number()
      .int()
      .positive()
      .max(memberSafeThreshold - 1),
    members: z
      .number()
      .int()
      .positive()
      .max(memberSafeThreshold - 1),
  })
  .readonly();

export const quietHeadroomSchema = z
  .strictObject({
    budget: allocationBudgetSchema,
    oldestOffset: uint32Schema,
    usedMembers: uint32Schema,
    maximumXidAge: uint32Schema,
    maximumMultixactAge: uint32Schema,
    remainingXids: z.number().int().positive().max(memberSafeThreshold),
    remainingMultixacts: z.number().int().positive().max(memberSafeThreshold),
    remainingMembers: z.number().int().positive().max(memberSafeThreshold),
  })
  .readonly();

export type QuietHeadroom = z.infer<typeof quietHeadroomSchema>;

export const quietOfflineHeadroomProofSchema = z
  .strictObject({
    version: z.literal(1),
    runId: z.uuid(),
    sourceSha256: fingerprintSchema,
    profile: z.enum(["control", "pg18"]),
    serverId: z.uuid(),
    containerId: fingerprintSchema,
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    original: quietOnlineFactsSchema,
    control: quietControlDataSchema,
    elf: quietElfSchema,
    offsetRelativePath: z.string().regex(/^pg_multixact\/offsets\/[0-9A-F]{4}$/u),
    offsetFilePosition: z.number().int().min(0).max(262140),
    headroom: quietHeadroomSchema,
  })
  .readonly();

export type QuietOfflineHeadroomProof = z.infer<typeof quietOfflineHeadroomProofSchema>;

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function transportError(value: unknown, code: string): Error {
  if (value instanceof Error) {
    return value;
  }

  return new Error(code, { cause: value });
}

function unsignedDecimal(raw: string, minimum = 0): number {
  assert.ok(/^(?:0|[1-9][0-9]{0,9})$/u.test(raw), "QUIET_UNSIGNED_DECIMAL_INVALID");
  const value = Number(raw);

  assert.ok(value >= minimum && value <= maximumUint32, "QUIET_UNSIGNED_DECIMAL_RANGE");
  return value;
}

function nextXid(raw: string): number {
  assert.ok(/^0:[1-9][0-9]{0,9}$/u.test(raw), "QUIET_XID_EPOCH_OR_WRAP_UNSUPPORTED");
  return unsignedDecimal(raw.slice(2), 3);
}

/** Parse only bounded C-locale control output; neither raw output nor its authentication nonce escapes. */
export function parseQuietControlData(raw: unknown, profile: QuietAuditProfile): QuietControlData {
  z.enum(["control", "pg18"]).parse(profile);
  const value = z.string().min(1).max(quietAuditLimits.outputBytes).parse(raw);

  assert.ok(
    Buffer.byteLength(value, "utf8") <= quietAuditLimits.outputBytes,
    "QUIET_CONTROL_OUTPUT_BOUND",
  );
  for (let index = 0; index < value.length; index++) {
    const character = value.charCodeAt(index);
    const whitespace = character === 9 || character === 10 || character === 13;
    const printable = character >= 32 && character <= 126;

    assert.ok(whitespace || printable, "QUIET_CONTROL_OUTPUT_ENCODING");
  }

  const fields = new Map<string, string>();
  const lines = value.split(/\r?\n/u);

  assert.ok(lines.length <= 96, "QUIET_CONTROL_OUTPUT_LINES");

  for (const line of lines) {
    if (line === "") {
      continue;
    }

    const separator = line.indexOf(":");

    assert.ok(separator > 0, "QUIET_CONTROL_OUTPUT_LINE");
    const key = line.slice(0, separator).trim();
    const field = line.slice(separator + 1).trim();

    assert.ok(key.length <= 96 && field.length <= 256, "QUIET_CONTROL_OUTPUT_FIELD_BOUND");
    assert.equal(fields.has(key), false, "QUIET_CONTROL_OUTPUT_DUPLICATE");
    fields.set(key, field);
  }

  function required(key: string): string {
    const field = fields.get(key);

    assert.ok(field !== undefined && field !== "", "QUIET_CONTROL_OUTPUT_REQUIRED_FIELD");
    return field;
  }

  const parsed = quietControlDataSchema.parse({
    systemIdentifier: required("Database system identifier"),
    controlVersion: unsignedDecimal(required("pg_control version number")),
    catalogVersion: unsignedDecimal(required("Catalog version number")),
    state: required("Database cluster state"),
    blockSize: unsignedDecimal(required("Database block size")),
    walBlockSize: unsignedDecimal(required("WAL block size")),
    walSegmentBytes: unsignedDecimal(required("Bytes per WAL segment")),
    checkpoint: {
      nextXid: nextXid(required("Latest checkpoint's NextXID")),
      oldestXid: unsignedDecimal(required("Latest checkpoint's oldestXID"), 3),
      oldestXidDatabase: unsignedDecimal(required("Latest checkpoint's oldestXID's DB"), 1),
      nextMultixact: unsignedDecimal(required("Latest checkpoint's NextMultiXactId"), 1),
      oldestMultixact: unsignedDecimal(required("Latest checkpoint's oldestMultiXid"), 1),
      oldestMultixactDatabase: unsignedDecimal(required("Latest checkpoint's oldestMulti's DB"), 1),
      nextOffset: unsignedDecimal(required("Latest checkpoint's NextMultiOffset"), 0),
      checkpointLsn: required("Latest checkpoint location"),
    },
  });
  const controlVersion = profile === "control" ? 1700 : 1800;
  const catalogVersion = profile === "control" ? 202406281 : 202506291;

  assert.equal(parsed.controlVersion, controlVersion, "QUIET_CONTROL_VERSION_MISMATCH");
  assert.equal(parsed.catalogVersion, catalogVersion, "QUIET_CATALOG_VERSION_MISMATCH");
  return parsed;
}

/** The image-bound server ELF determines byte order; the host's architecture is irrelevant. */
export function parseQuietElf(
  raw: unknown,
  architecture: QuietAuditTarget["architecture"],
): QuietElf {
  assert.ok(Buffer.isBuffer(raw), "QUIET_ELF_BYTES_REQUIRED");
  assert.ok(
    raw.length >= 20 && raw.length <= quietAuditLimits.outputBytes,
    "QUIET_ELF_HEADER_BOUND",
  );
  assert.ok(raw[0] === 127 && raw[1] === 69 && raw[2] === 76 && raw[3] === 70, "QUIET_ELF_MAGIC");
  assert.equal(raw[4], 2, "QUIET_ELF_64_BIT_REQUIRED");
  assert.ok(raw[5] === 1 || raw[5] === 2, "QUIET_ELF_BYTE_ORDER");
  assert.equal(raw[6], 1, "QUIET_ELF_VERSION");
  assert.ok(raw[7] === 0 || raw[7] === 3, "QUIET_ELF_OS_ABI");
  const byteOrder = raw[5] === 1 ? "little" : "big";
  const fileType = byteOrder === "little" ? raw.readUInt16LE(16) : raw.readUInt16BE(16);
  const machine = byteOrder === "little" ? raw.readUInt16LE(18) : raw.readUInt16BE(18);

  assert.ok(fileType === 2 || fileType === 3, "QUIET_ELF_EXECUTABLE_REQUIRED");
  assert.equal(machine, architecture === "amd64" ? 62 : 183, "QUIET_ELF_IMAGE_ARCHITECTURE");

  if (architecture === "amd64") {
    assert.equal(byteOrder, "little", "QUIET_ELF_AMD64_BYTE_ORDER");
  }

  return quietElfSchema.parse({
    architecture,
    byteOrder,
    machine,
    headerSha256: sha256(raw.subarray(0, 20)),
  });
}

function assertDatabaseIdentities(left: QuietOnlineFacts, right: QuietOnlineFacts): void {
  const identity = (database: QuietDatabaseFacts) => ({
    oid: database.oid,
    name: database.name,
    allowsConnections: database.allowsConnections,
    template: database.template,
  });

  assert.deepEqual(
    left.databases.map(identity),
    right.databases.map(identity),
    "QUIET_DATABASE_SET_CHANGED",
  );
}

/** All counters use the supported non-wrapping epoch-zero layout; uncertain arithmetic refuses. */
export function proveQuietHeadroom(
  rawOnline: unknown,
  rawControl: unknown,
  rawOldestOffset: unknown,
  budget: QuietAuditAllocationBudget,
): QuietHeadroom {
  const online = quietOnlineFactsSchema.parse(rawOnline);
  const control = quietControlDataSchema.parse(rawControl);
  const oldestOffset = uint32Schema.parse(rawOldestOffset);
  const parsedBudget = allocationBudgetSchema.parse(budget);
  const minimum = quietAuditAllocationBudgets[online.profile];

  if (
    oldestOffset === 0 ||
    online.checkpoint.nextOffset === 0 ||
    control.checkpoint.nextOffset === 0
  ) {
    for (const checkpoint of [online.checkpoint, control.checkpoint]) {
      assert.equal(checkpoint.nextMultixact, 1, "QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED");
      assert.equal(checkpoint.oldestMultixact, 1, "QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED");
      assert.equal(checkpoint.nextOffset, 0, "QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED");
    }

    assert.equal(oldestOffset, 0, "QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED");
    assert.ok(
      online.databases.every((database) => database.minimumMultixact === 1),
      "QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED",
    );
  }

  assert.equal(online.scope, "quiet_eligibility", "QUIET_ELIGIBILITY_REQUIRED");
  assert.equal(online.restorationMode, "not_restoration", "QUIET_RESTORATION_FACTS_INELIGIBLE");
  assert.equal(online.mode, "on", "QUIET_ORIGINAL_ON_REQUIRED");
  assert.equal(
    online.serverVersion,
    online.profile === "control" ? 170011 : 180006,
    "QUIET_HEADROOM_EXACT_VERSION",
  );
  assert.equal(online.mutexOwned, true, "QUIET_HEADROOM_MUTEX_REQUIRED");
  assert.equal(online.otherClients, 0, "QUIET_HEADROOM_OTHER_CLIENTS");
  assert.equal(online.otherTransactions, 0, "QUIET_HEADROOM_OTHER_TRANSACTIONS");
  assert.equal(online.preparedTransactions, 0, "QUIET_HEADROOM_PREPARED_TRANSACTIONS");
  assert.equal(online.launcherCount, 1, "QUIET_HEADROOM_ORIGINAL_LAUNCHER");
  assert.ok(settledOwnership(online), "QUIET_HEADROOM_OWNERSHIP_UNSETTLED");
  assert.equal(
    control.controlVersion,
    online.profile === "control" ? 1700 : 1800,
    "QUIET_HEADROOM_CONTROL_VERSION",
  );
  assert.equal(
    control.catalogVersion,
    online.profile === "control" ? 202406281 : 202506291,
    "QUIET_HEADROOM_CATALOG_VERSION",
  );
  assert.equal(
    control.systemIdentifier,
    online.systemIdentifier,
    "QUIET_CONTROL_SYSTEM_ID_CHANGED",
  );
  assert.ok(
    parsedBudget.xids >= minimum.xids &&
      parsedBudget.multixacts >= minimum.multixacts &&
      parsedBudget.members >= minimum.members,
    "QUIET_ALLOCATION_CERTIFICATE_WEAKENED",
  );
  assert.ok(control.checkpoint.nextXid >= online.checkpoint.nextXid, "QUIET_XID_COUNTER_REVERSED");
  assert.ok(
    control.checkpoint.nextMultixact >= online.checkpoint.nextMultixact,
    "QUIET_MULTIXACT_COUNTER_REVERSED",
  );
  assert.ok(
    control.checkpoint.nextOffset >= online.checkpoint.nextOffset,
    "QUIET_MEMBER_COUNTER_REVERSED",
  );
  const databaseOids = new Set(online.databases.map((database) => database.oid));

  assert.ok(
    databaseOids.has(control.checkpoint.oldestXidDatabase),
    "QUIET_OLDEST_XID_DATABASE_UNKNOWN",
  );
  assert.ok(
    databaseOids.has(control.checkpoint.oldestMultixactDatabase),
    "QUIET_OLDEST_MULTIXACT_DATABASE_UNKNOWN",
  );
  const oldestXid = Math.min(
    online.checkpoint.oldestXid,
    control.checkpoint.oldestXid,
    ...online.databases.map((database) => database.frozenXid),
  );
  const oldestMultixact = Math.min(
    online.checkpoint.oldestMultixact,
    control.checkpoint.oldestMultixact,
    ...online.databases.map((database) => database.minimumMultixact),
  );

  assert.ok(
    online.checkpoint.oldestXid <= online.checkpoint.nextXid &&
      control.checkpoint.oldestXid <= control.checkpoint.nextXid,
    "QUIET_GLOBAL_XID_ORDER_INVALID",
  );
  assert.ok(
    online.checkpoint.oldestMultixact <= online.checkpoint.nextMultixact &&
      control.checkpoint.oldestMultixact <= control.checkpoint.nextMultixact,
    "QUIET_GLOBAL_MULTIXACT_ORDER_INVALID",
  );
  assert.ok(
    online.databases.every(
      (database) =>
        database.frozenXid <= online.checkpoint.nextXid &&
        database.minimumMultixact <= online.checkpoint.nextMultixact,
    ),
    "QUIET_DATABASE_COUNTER_ORDER_INVALID",
  );
  assert.ok(control.checkpoint.nextXid >= oldestXid, "QUIET_XID_WRAP_UNSUPPORTED");
  assert.ok(
    control.checkpoint.nextMultixact >= oldestMultixact,
    "QUIET_MULTIXACT_WRAP_UNSUPPORTED",
  );
  assert.ok(oldestOffset <= control.checkpoint.nextOffset, "QUIET_MEMBER_WRAP_UNSUPPORTED");
  assert.ok(
    control.checkpoint.nextXid + parsedBudget.xids <= maximumUint32,
    "QUIET_XID_WRAP_BUDGET",
  );
  assert.ok(
    control.checkpoint.nextMultixact + parsedBudget.multixacts <= maximumUint32,
    "QUIET_MULTIXACT_WRAP_BUDGET",
  );
  assert.ok(
    control.checkpoint.nextOffset + parsedBudget.members <= maximumUint32,
    "QUIET_MEMBER_WRAP_BUDGET",
  );
  const maximumXidAge = control.checkpoint.nextXid - oldestXid;
  const maximumMultixactAge = control.checkpoint.nextMultixact - oldestMultixact;
  const usedMembers = control.checkpoint.nextOffset - oldestOffset;
  const remainingXids = online.xidFreezeMaxAge - maximumXidAge - parsedBudget.xids;
  const remainingMultixacts =
    online.multixactFreezeMaxAge - maximumMultixactAge - parsedBudget.multixacts;
  const remainingMembers = memberSafeThreshold - usedMembers - parsedBudget.members;

  assert.ok(remainingXids > 0, "QUIET_XID_HEADROOM_INSUFFICIENT");
  assert.ok(remainingMultixacts > 0, "QUIET_MULTIXACT_HEADROOM_INSUFFICIENT");
  assert.ok(remainingMembers > 0, "QUIET_MEMBER_HEADROOM_INSUFFICIENT");
  return quietHeadroomSchema.parse({
    budget: parsedBudget,
    oldestOffset,
    usedMembers,
    maximumXidAge,
    maximumMultixactAge,
    remainingXids,
    remainingMultixacts,
    remainingMembers,
  });
}

async function assertStopped(
  target: QuietAuditTarget,
  docker: QuietAuditDocker,
  custody: QuietAuditCustody,
): Promise<void> {
  await custody.check();
  const state = await docker.assertTarget(target);

  assert.equal(state.running, false, "QUIET_OFFLINE_SERVER_RUNNING");
  assert.equal(state.pid, 0, "QUIET_OFFLINE_SERVER_PID_PRESENT");
  assert.equal(state.exitCode, 0, "QUIET_OFFLINE_SHUTDOWN_UNCONFIRMED");
  assert.equal(state.startedAt, target.processStartedAt, "QUIET_OFFLINE_PROCESS_CHANGED");
  assert.ok(Number.isFinite(Date.parse(state.finishedAt)), "QUIET_OFFLINE_EXIT_TIME_UNKNOWN");
}

export async function inspectQuietOfflineHeadroom(
  target: QuietAuditTarget,
  helper: QuietAuditHelper,
  docker: QuietAuditDocker,
  rawOnline: unknown,
  custody: QuietAuditCustody,
  budget: QuietAuditAllocationBudget = quietAuditAllocationBudgets[target.profile],
): Promise<QuietOfflineHeadroomProof> {
  const online = quietOnlineFactsSchema.parse(rawOnline);

  assert.equal(online.profile, target.profile, "QUIET_OFFLINE_PROFILE_CHANGED");
  assert.equal(online.serverId, target.serverId, "QUIET_OFFLINE_SERVER_CHANGED");
  assert.equal(helper.mode, "inspection", "QUIET_OFFLINE_INSPECTION_HELPER_REQUIRED");
  await assertStopped(target, docker, custody);
  await docker.assertHelper(target, helper);
  const control = parseQuietControlData(
    await docker.readControlData(target, helper),
    target.profile,
  );
  const elf = parseQuietElf(target.postgresElf, target.architecture);
  const page = Math.floor(control.checkpoint.oldestMultixact / 2048);
  const segment = Math.floor(page / 32);
  const offsetRelativePath = `pg_multixact/offsets/${segment.toString(16).toUpperCase().padStart(4, "0")}`;
  const pageStart = (page % 32) * 8192;
  const offsetFilePosition = pageStart + (control.checkpoint.oldestMultixact % 2048) * 4;

  assert.ok(segment <= 65535, "QUIET_OFFSET_SEGMENT_UNSUPPORTED");
  await assertStopped(target, docker, custody);
  await docker.assertHelper(target, helper);
  const stat = await docker.statFile(target, helper, offsetRelativePath);

  assert.ok(stat.regular && !stat.symbolicLink, "QUIET_OFFSET_FILE_TYPE");
  assert.ok(
    Number.isSafeInteger(stat.size) &&
      stat.size >= pageStart + 8192 &&
      stat.size <= 262144 &&
      stat.size % 8192 === 0,
    "QUIET_OFFSET_FILE_LAYOUT",
  );
  assert.equal(stat.uid, target.originalConfig.uid, "QUIET_OFFSET_FILE_OWNER");
  assert.equal(stat.gid, target.originalConfig.gid, "QUIET_OFFSET_FILE_GROUP");
  assert.ok(
    Number.isInteger(stat.mode) &&
      stat.mode >= 0 &&
      stat.mode <= 0o777 &&
      (stat.mode & 0o022) === 0 &&
      (stat.mode & 0o400) !== 0,
    "QUIET_OFFSET_FILE_PERMISSIONS",
  );
  await assertStopped(target, docker, custody);
  await docker.assertHelper(target, helper);
  const bytes = await docker.readFile(target, helper, offsetRelativePath, offsetFilePosition, 4);

  assert.ok(Buffer.isBuffer(bytes) && bytes.length === 4, "QUIET_OFFSET_READ_LENGTH");
  const oldestOffset = elf.byteOrder === "little" ? bytes.readUInt32LE(0) : bytes.readUInt32BE(0);
  const headroom = proveQuietHeadroom(online, control, oldestOffset, budget);

  await assertStopped(target, docker, custody);
  await docker.assertHelper(target, helper);
  const proof = quietOfflineHeadroomProofSchema.parse({
    version: 1,
    runId: custody.runId,
    sourceSha256: custody.sourceSha256,
    profile: target.profile,
    serverId: target.serverId,
    containerId: target.containerId,
    imageId: target.imageId,
    original: online,
    control,
    elf,
    offsetRelativePath,
    offsetFilePosition,
    headroom,
  });

  await custody.record("offline_headroom_confirmed", {
    profile: target.profile,
    serverId: target.serverId,
    xidBudget: headroom.budget.xids,
    multixactBudget: headroom.budget.multixacts,
    memberBudget: headroom.budget.members,
    remainingXids: headroom.remainingXids,
    remainingMultixacts: headroom.remainingMultixacts,
    remainingMembers: headroom.remainingMembers,
  });
  return proof;
}

const components = Object.freeze([
  {
    ledger: "operations",
    version: controlOperationV8Version,
    digest: controlOperationV8Digest,
    definitions: controlOperationV8Definitions,
    attestation: controlOperationV8AttestationSql,
  },
  {
    ledger: "operations",
    version: registeredSessionBorrowV2Version,
    digest: registeredSessionBorrowV2Digest,
    definitions: registeredSessionBorrowV2Definitions,
    attestation: registeredSessionBorrowV2AttestationSql,
  },
  {
    ledger: "operations",
    version: controlOperationV6Version,
    digest: controlOperationV6Digest,
    definitions: controlOperationV6Definitions,
    attestation: controlOperationV6AttestationSql,
  },
  {
    ledger: "operations",
    version: controlOperationV7Version,
    digest: controlOperationV7Digest,
    definitions: controlOperationV7Definitions,
    attestation: controlOperationV7AttestationSql,
  },
  {
    ledger: "operations",
    version: registeredSessionBorrowV1Version,
    digest: registeredSessionBorrowV1Digest,
    definitions: registeredSessionBorrowV1Definitions,
    attestation: registeredSessionBorrowV1AttestationSql,
  },
  {
    ledger: "lookup",
    version: controlOutcomeLookupVersion,
    digest: controlOutcomeLookupDigest,
    definitions: controlOutcomeLookupDefinitions,
    attestation: controlOutcomeLookupAttestationSql,
  },
  {
    ledger: "lookup",
    version: controlOutcomeLookupV2Version,
    digest: controlOutcomeLookupV2Digest,
    definitions: controlOutcomeLookupV2Definitions,
    attestation: controlOutcomeLookupV2AttestationSql,
  },
]);
const baseRelations = Object.freeze([
  "allocations",
  "authority",
  "budgets",
  "generations",
  "operations",
  "outcomes",
  "resources",
]);
const providerRelations = Object.freeze([
  "provider_generations",
  "provider_identity",
  "provider_operations",
]);
const ledgerRelations = Object.freeze([
  "operation_function_installations",
  "outcome_lookup_installations",
]);
const allowedDefaults = Object.freeze([
  "true",
  "0",
  "1",
  "13",
  "24",
  "'-infinity'::timestamp with time zone",
  "clock_timestamp()",
  "SESSION_USER",
  "CURRENT_USER",
]);
const allowedChecks = Object.freeze([
  "singleton",
  "(epoch >= 0)",
  "(max_units > 0)",
  "(operations_reserve >= 0)",
  "(controller_units >= 0)",
  "((operations_reserve + controller_units) <= max_units)",
  "(generation_units > 0)",
  "(length(token_hash) = 64)",
  "(length(artifact_hash) = 64)",
  "(state = ANY (ARRAY['active'::text, 'draining'::text, 'orphan'::text, 'fenced'::text, 'retired'::text]))",
  "((operation_count >= 0) AND (operation_count <= 1000000))",
  "(units > 0)",
  "(octet_length(operation_id) <= 256)",
  "(phase = ANY (ARRAY['acquiring'::text, 'running'::text, 'debt'::text, 'settled'::text]))",
  "(unknown_remote_outcomes >= 0)",
  "(length(command_hash) = 64)",
  "(length(resource_hash) = 64)",
  "(length(operation_id) = 64)",
  "(state = ANY (ARRAY['running'::text, 'unknown'::text, 'settled'::text]))",
  "(outcome = ANY (ARRAY['ready'::text, 'cancelled'::text, 'rejected'::text]))",
  "(maximum_operations > 0)",
  "((active_limit >= 1) AND (active_limit <= 24))",
  "((stored_operations >= 0) AND (stored_operations <= 1000000))",
  "(state = ANY (ARRAY['active'::text, 'retired'::text]))",
  "(length(digest) = 64)",
]);
const foreignKeys = Object.freeze([
  { relation: "allocations", column: "generation", parent: "generations", parentColumn: "id" },
  { relation: "allocations", column: "server_id", parent: "budgets", parentColumn: "server_id" },
  { relation: "operations", column: "generation", parent: "generations", parentColumn: "id" },
  { relation: "resources", column: "generation", parent: "generations", parentColumn: "id" },
]);

async function oneRow(
  client: Client,
  text: string,
  values: readonly unknown[] = [],
): Promise<unknown> {
  const result = await client.query<Record<string, unknown>>({ text, values: [...values] });

  assert.equal(result.rows.length, 1, "QUIET_SQL_ROW_COUNT");
  return result.rows[0];
}

async function withClient<T>(
  target: QuietAuditTarget,
  custody: QuietAuditCustody,
  observe: (client: Client) => Promise<T>,
): Promise<T> {
  await custody.check();
  assert.equal(
    target.qualificationSet,
    activeQualification.qualificationSet,
    "QUIET_QUALIFICATION_SET",
  );
  const selected = profileTarget(target.profile);

  assert.equal(selected.qualificationSet, target.qualificationSet, "QUIET_PROFILE_SET_CHANGED");
  assert.equal(selected.id, target.serverId, "QUIET_PROFILE_SERVER_CHANGED");
  const client = new Client({
    ...(await connectionConfig(target.profile, "pqe_pro_owner")),
    connectionTimeoutMillis: 1000,
    statement_timeout: 2000,
    query_timeout: 3000,
    application_name: "pqe.pro.quiet-audit",
    options:
      "-c default_transaction_read_only=off -c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000 -c timezone=UTC -c search_path=pg_catalog -c max_parallel_workers_per_gather=0",
  });
  let transportFailure: unknown;
  let failed = false;
  let failure: unknown;
  let result: T | undefined;

  client.on("error", (error: Error) => {
    transportFailure ??= error;
  });

  try {
    await client.connect();
    const stream: unknown = Reflect.get(client.connection, "stream");

    assert.ok(stream instanceof TLSSocket && stream.authorized, "QUIET_TLS_UNVERIFIED");
    const identity = z
      .strictObject({
        database: z.string(),
        role: z.literal("pqe_pro_owner"),
        superuser: z.literal(true),
        version: z.union([z.literal(170011), z.literal(180006)]),
        tls: z.literal(true),
        maximum: z.literal(64),
        recovery: z.literal(false),
        dataDirectory: z.string(),
      })
      .parse(
        await oneRow(
          client,
          `SELECT current_database() AS database,current_user AS role,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
      current_setting('server_version_num')::integer AS version,
      (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
      current_setting('max_connections')::integer AS maximum,pg_is_in_recovery() AS recovery,
      current_setting('data_directory') AS "dataDirectory"`,
        ),
      );

    assert.equal(identity.database, selected.database, "QUIET_DATABASE_IDENTITY");
    assert.equal(
      identity.version,
      target.profile === "control" ? 170011 : 180006,
      "QUIET_EXACT_SERVER_VERSION",
    );
    assert.equal(identity.dataDirectory, target.pgData, "QUIET_PGDATA_CHANGED");
    const meta = z.strictObject({ qualified: z.literal(true) }).parse(
      await oneRow(
        client,
        `SELECT EXISTS(
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='pqe_meta' AND c.relname='identity' AND c.relkind='r'
        AND NOT c.relisshared AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
        AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner')
        AND NOT EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class=c.oid)
        AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND attname='server_id'
          AND atttypid='uuid'::regtype AND attnum>0 AND NOT attisdropped)
    ) AS qualified`,
      ),
    );

    assert.equal(meta.qualified, true, "QUIET_IDENTITY_HEAP_UNVERIFIED");
    const server = z
      .strictObject({ id: z.uuid() })
      .parse(
        await oneRow(
          client,
          "SELECT server_id::text AS id FROM pqe_meta.identity WHERE singleton LIMIT 2",
        ),
      );

    assert.equal(server.id, target.serverId, "QUIET_SERVER_UUID_CHANGED");
    result = await observe(client);

    if (transportFailure !== undefined) {
      throw transportError(transportFailure, "QUIET_CLIENT_TRANSPORT_FAILED");
    }

    await custody.check();
  } catch (error) {
    failed = true;
    failure = error;
  }

  try {
    await client.end();
  } catch (error) {
    failure = failed
      ? new AggregateError([failure, error], "QUIET_CLIENT_AND_CLOSE_FAILED")
      : error;
    failed = true;
  }

  if (!failed && transportFailure !== undefined) {
    failure = transportFailure;
    failed = true;
  }

  if (failed) {
    throw failure;
  }

  assert.ok(result !== undefined, "QUIET_SQL_OBSERVATION_MISSING");
  return result;
}

async function ownMutex(client: Client, required: boolean): Promise<boolean> {
  const result = z
    .strictObject({ owned: z.boolean() })
    .parse(await oneRow(client, "SELECT pg_try_advisory_lock(1347503414,6) AS owned"));

  if (required) {
    assert.equal(result.owned, true, "QUIET_DATABASE_MUTEX_BUSY");
  }

  return result.owned;
}

async function certificateSchemaGuard(
  client: Client,
  profile: QuietAuditProfile,
  bootstrapContract?: QuietBootstrapContract,
  phase: "preparation" | "completion" = "preparation",
): Promise<"configured" | "initial"> {
  const definitions = components.flatMap((component) => component.definitions);
  const signatures = definitions.map((definition) => definition.signature);

  // PG18 catalogs table NOT NULL constraints; PG17 records them in pg_attribute.
  // Only these intrinsic checks preserve the allocation proof without new tuple-lock sites.
  const constraintKindsPredicate =
    profile === "pg18"
      ? `NOT EXISTS(
        SELECT 1 FROM pg_constraint k
        WHERE k.conrelid=c.oid AND k.contype NOT IN('c','p','f')
          AND NOT COALESCE(
            k.contype='n' AND k.conenforced AND k.convalidated
            AND NOT k.condeferrable AND NOT k.condeferred
            AND k.conislocal AND k.coninhcount=0 AND k.conparentid=0
            AND k.contypid=0 AND k.conindid=0 AND k.confrelid=0 AND k.conbin IS NULL
            AND k.connamespace=c.relnamespace AND cardinality(k.conkey)=1
            AND EXISTS(
              SELECT 1 FROM pg_attribute x JOIN pg_type t ON t.oid=x.atttypid
              JOIN pg_namespace tn ON tn.oid=t.typnamespace
              WHERE x.attrelid=c.oid AND x.attnum=k.conkey[1] AND x.attnum>0
                AND NOT x.attisdropped AND x.attnotnull
                AND x.attgenerated='' AND x.attidentity='' AND tn.nspname='pg_catalog'
            )
            AND NOT EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid)
            AND NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgconstraint=k.oid),
            false
          )
      )`
      : "NOT EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype NOT IN('c','p','f'))";

  const relationFacts = z
    .array(z.strictObject({ name: z.string().max(63), qualified: z.boolean() }))
    .max(32)
    .parse(
      (
        await client.query<Record<string, unknown>>({
          text: `SELECT c.relname AS name,c.relkind='r' AND c.relpersistence='p' AND NOT c.relisshared
      AND a.amname='heap' AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
      AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner') AND n.nspowner=c.relowner
      AND NOT EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid)
      AND NOT EXISTS(SELECT 1 FROM pg_attribute x JOIN pg_type t ON t.oid=x.atttypid
        JOIN pg_namespace n ON n.oid=t.typnamespace WHERE x.attrelid=c.oid AND x.attnum>0
        AND NOT x.attisdropped AND (n.nspname<>'pg_catalog' OR x.attgenerated<>'' OR x.attidentity<>''))
      AND NOT EXISTS(SELECT 1 FROM pg_attrdef d WHERE d.adrelid=c.oid AND NOT pg_get_expr(d.adbin,d.adrelid)=ANY($1::text[]))
      AND NOT EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='c'
        AND (NOT k.convalidated OR NOT pg_get_expr(k.conbin,k.conrelid)=ANY($2::text[])))
      AND ${constraintKindsPredicate} AS qualified
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_am a ON a.oid=c.relam
      WHERE n.nspname='pqe_control' AND c.relkind IN('r','p','v','m','S','f') ORDER BY c.relname LIMIT 33`,
          values: [allowedDefaults, allowedChecks],
        })
      ).rows,
    );
  const hookFacts = z.strictObject({ qualified: z.literal(true) }).parse(
    await oneRow(
      client,
      `SELECT
    NOT EXISTS(SELECT 1 FROM pg_event_trigger) AND
    NOT EXISTS(SELECT 1 FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='pqe_control') AND
    NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_constraint k ON k.oid=t.tgconstraint
      JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace
      WHERE n.nspname='pqe_control' AND (NOT t.tgisinternal OR k.contype IS DISTINCT FROM 'f'
        OR t.tgenabled<>'O' OR t.tgnargs<>0 OR t.tgqual IS NOT NULL OR t.tgdeferrable OR t.tginitdeferred
        OR pn.nspname<>'pg_catalog' OR p.proname NOT IN('RI_FKey_check_ins','RI_FKey_check_upd','RI_FKey_noaction_del','RI_FKey_noaction_upd'))) AND
    NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_am a ON a.oid=c.relam
      WHERE n.nspname='pqe_control' AND (a.amname<>'btree' OR NOT i.indisvalid OR NOT i.indisready
        OR i.indexprs IS NOT NULL OR (i.indpred IS NOT NULL AND pg_get_expr(i.indpred,i.indrelid)
          NOT IN('(phase <> ''settled''::text)','(state <> ''settled''::text)'))
        OR EXISTS(SELECT 1 FROM unnest(i.indclass::oid[]) op(oid) JOIN pg_opclass oc ON oc.oid=op.oid
          JOIN pg_namespace ons ON ons.oid=oc.opcnamespace WHERE ons.nspname<>'pg_catalog'
          OR oc.opcname NOT IN('bool_ops','int8_ops','int4_ops','uuid_ops','text_ops','timestamptz_ops','name_ops')))) AS qualified`,
    ),
  );

  assert.equal(hookFacts.qualified, true, "QUIET_SCHEMA_HOOKS_UNQUALIFIED");
  assert.ok(
    relationFacts.every((relation) => relation.qualified),
    "QUIET_SCHEMA_RELATION_UNQUALIFIED",
  );
  const foundRelations = relationFacts.map((relation) => relation.name);
  const expectedBase = [...baseRelations, ...(profile === "control" ? providerRelations : [])];

  if (profile === "pg18" && foundRelations.length === 0) {
    const namespace = z
      .strictObject({ absent: z.boolean() })
      .parse(await oneRow(client, "SELECT to_regnamespace('pqe_control') IS NULL AS absent"));

    assert.equal(namespace.absent, true, "QUIET_CONTROL_BASELINE_INCOMPLETE");
    const roles = z
      .strictObject({ count: z.number().int().min(0).max(2) })
      .parse(
        await oneRow(
          client,
          "SELECT count(*)::integer AS count FROM pg_roles WHERE rolname IN('pqe_control_writer','pqe_control_writer_1')",
        ),
      );

    assert.equal(roles.count, 0, "QUIET_CONTROL_ROLE_COLLISION");
    throw new Error("QUIET_AUDIT_CONTRACTS_NOT_INSTALLED");
  }

  assert.ok(
    expectedBase.every((name) => foundRelations.includes(name)),
    "QUIET_CONTROL_BASELINE_INCOMPLETE",
  );
  assert.ok(
    foundRelations.every((name) => expectedBase.includes(name) || ledgerRelations.includes(name)),
    "QUIET_CONTROL_OBJECT_UNEXPECTED",
  );
  const keys = z
    .array(
      z.strictObject({
        relation: z.string(),
        column: z.string(),
        parent: z.string(),
        parentColumn: z.string(),
        qualified: z.literal(true),
        triggers: z.literal(4),
      }),
    )
    .length(4)
    .parse(
      (
        await client.query<Record<string, unknown>>(`SELECT
    c.relname AS relation,a.attname AS column,p.relname AS parent,pa.attname AS "parentColumn",
    cardinality(k.conkey)=1 AND cardinality(k.confkey)=1 AND pn.nspname='pqe_control'
      AND k.confupdtype='a' AND k.confdeltype='a' AND k.confmatchtype='s'
      AND NOT k.condeferrable AND NOT k.condeferred AND k.convalidated AS qualified,
    (SELECT count(*)::integer FROM pg_trigger WHERE tgconstraint=k.oid) AS triggers
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class p ON p.oid=k.confrelid JOIN pg_namespace pn ON pn.oid=p.relnamespace
    LEFT JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=k.conkey[1]
    LEFT JOIN pg_attribute pa ON pa.attrelid=k.confrelid AND pa.attnum=k.confkey[1]
    WHERE n.nspname='pqe_control' AND k.contype='f' ORDER BY c.relname,a.attname LIMIT 5`)
      ).rows,
    );

  assert.deepEqual(
    keys.map(({ relation, column, parent, parentColumn }) => ({
      relation,
      column,
      parent,
      parentColumn,
    })),
    foreignKeys,
    "QUIET_FOREIGN_KEY_SET_CHANGED",
  );
  const roles = z.strictObject({ qualified: z.boolean() }).parse(
    await oneRow(
      client,
      `SELECT
    (SELECT count(*)=2 AND bool_and(rolinherit AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
      AND rolcanlogin=(rolname='pqe_control_writer_1')
      AND (NOT rolcanlogin OR rolconnlimit=2)) FROM pg_roles
      WHERE rolname IN('pqe_control_writer','pqe_control_writer_1'))
    AND (SELECT count(*)=1 AND bool_and(r.rolname='pqe_control_writer'
      AND m.rolname='pqe_control_writer_1' AND NOT a.admin_option AND a.inherit_option AND a.set_option)
      FROM pg_auth_members a JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles m ON m.oid=a.member
      WHERE m.rolname IN('pqe_control_writer','pqe_control_writer_1')) AS qualified`,
    ),
  );

  assert.equal(roles.qualified, true, "QUIET_WRITER_ROLE_CONTRACT_CHANGED");
  const functionRows = z
    .array(z.strictObject({ signature: z.string(), present: z.boolean(), qualified: z.boolean() }))
    .length(definitions.length)
    .parse(
      (
        await client.query<Record<string, unknown>>({
          text: `SELECT e.signature,p.oid IS NOT NULL AS present,COALESCE(p.prosrc=e.body
      AND pg_get_function_result(p.oid)=e.result AND p.provolatile='v' AND NOT p.prosecdef
      AND p.proparallel='u' AND l.lanname='plpgsql' AND p.proowner=n.nspowner
      AND p.proconfig=ARRAY['search_path=pg_catalog, pqe_control, pg_temp']::text[],false) AS qualified
      FROM jsonb_to_recordset($1::jsonb) e(signature text,body text,result text)
      LEFT JOIN pg_proc p ON p.oid=to_regprocedure(e.signature)
      LEFT JOIN pg_namespace n ON n.oid=p.pronamespace LEFT JOIN pg_language l ON l.oid=p.prolang`,
          values: [JSON.stringify(definitions)],
        })
      ).rows,
    );
  const extra = z.strictObject({ count: z.literal(0) }).parse(
    await oneRow(
      client,
      `SELECT count(*)::integer AS count FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='pqe_control'
    AND NOT EXISTS(SELECT 1 FROM unnest($1::text[]) e(signature) WHERE to_regprocedure(e.signature)=p.oid)`,
      [signatures],
    ),
  );

  assert.equal(extra.count, 0, "QUIET_CONTROL_FUNCTION_UNEXPECTED");
  assert.ok(
    functionRows.every((row) => !row.present || row.qualified),
    "QUIET_AUDIT_CONTRACT_DEFINITION_MISMATCH",
  );
  const installations: { ledger: string; version: string; digest: string }[] = [];

  if (foundRelations.includes("operation_function_installations")) {
    const rows = z
      .array(z.strictObject({ version: z.string().max(128), digest: fingerprintSchema }))
      .max(5)
      .parse(
        (
          await client.query<Record<string, unknown>>(
            "SELECT version,digest FROM pqe_control.operation_function_installations ORDER BY version LIMIT 6",
          )
        ).rows,
      );

    installations.push(...rows.map((row) => ({ ledger: "operations", ...row })));
  }

  if (foundRelations.includes("outcome_lookup_installations")) {
    const rows = z
      .array(z.strictObject({ version: z.string().max(128), digest: fingerprintSchema }))
      .max(2)
      .parse(
        (
          await client.query<Record<string, unknown>>(
            "SELECT version,digest FROM pqe_control.outcome_lookup_installations ORDER BY version LIMIT 3",
          )
        ).rows,
      );

    installations.push(...rows.map((row) => ({ ledger: "lookup", ...row })));
  }

  assert.ok(
    installations.every((installation) =>
      components.some(
        (component) =>
          component.ledger === installation.ledger &&
          component.version === installation.version &&
          component.digest === installation.digest,
      ),
    ),
    "QUIET_AUDIT_INSTALLATION_CONFLICT",
  );
  const installedComponents = components.filter((component) =>
    installations.some(
      (installation) =>
        installation.ledger === component.ledger && installation.version === component.version,
    ),
  );

  for (const component of components) {
    const installed = installedComponents.includes(component);
    // V8 reuses the existing command helper; its presence cannot prove a partial V8 installation.
    const ownedDefinitions =
      component.version === controlOperationV8Version
        ? component.definitions.filter(
            (definition) => !definition.signature.startsWith("pqe_control.command_lock_v1("),
          )
        : component.definitions;
    const componentFunctions = functionRows.filter((row) =>
      ownedDefinitions.some((definition) => definition.signature === row.signature),
    );

    assert.equal(
      componentFunctions.every((row) => row.present),
      installed,
      "QUIET_AUDIT_CONTRACT_PARTIAL",
    );
    assert.equal(
      componentFunctions.some((row) => row.present),
      installed,
      "QUIET_AUDIT_CONTRACT_PARTIAL",
    );
  }

  await client.query("SET ROLE pqe_control_writer");
  let failed = false;
  let failure: unknown;

  try {
    for (const component of installedComponents) {
      z.strictObject({ qualified: z.literal(true) }).parse(
        await oneRow(client, component.attestation, [
          component.version,
          component.digest,
          JSON.stringify(component.definitions),
        ]),
      );
    }
  } catch (error) {
    failed = true;
    failure = error;
  }

  try {
    await client.query("RESET ROLE");
  } catch (error) {
    failure = failed
      ? new AggregateError([failure, error], "QUIET_ATTESTATION_AND_ROLE_RESET_FAILED")
      : error;
    failed = true;
  }

  if (failed) {
    throw failure;
  }

  assertQuietInstallationPrerequisites(
    installedComponents.map((component) => component.version),
    bootstrapContract,
    phase,
  );

  if (!installedComponents.some((component) => component.version === controlOperationV8Version)) {
    const index = z
      .strictObject({ present: z.boolean() })
      .parse(
        await oneRow(client, "SELECT to_regclass($1::text) IS NOT NULL AS present", [
          "pqe_control.authority_epoch_fence_v1",
        ]),
      );

    assert.equal(index.present, false, "QUIET_AUDIT_CONTRACT_PARTIAL");
  }

  const budgetServerId =
    profile === "control" ? activeQualification.ids.pg17 : activeQualification.ids.pg18;

  return await observeQuietBudgetBaseline(client, profile, budgetServerId);
}

const schemaDigestSql = `SELECT encode(sha256(convert_to(jsonb_build_object(
  'relations',(SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.relkind,c.relowner,c.relacl,c.relrowsecurity,c.relforcerowsecurity,
    (SELECT jsonb_agg(jsonb_build_array(a.attname,a.atttypid,a.atttypmod,a.attnotnull,a.attgenerated,a.attidentity,pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
    (SELECT jsonb_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname) FROM pg_constraint k WHERE k.conrelid=c.oid),
    (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid) FROM pg_index i WHERE i.indrelid=c.oid AND i.indexrelid IS DISTINCT FROM to_regclass($2::text)),
    (SELECT jsonb_agg(jsonb_build_array(t.tgname,t.tgfoid,t.tgtype,t.tgenabled,t.tgconstraint,pg_get_triggerdef(t.oid)) ORDER BY t.tgname) FROM pg_trigger t WHERE t.tgrelid=c.oid)) ORDER BY n.nspname,c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('pqe_control','pqe_meta','catalog','work_items') AND c.relkind IN('r','p','v','m','S','f')),
  'functions',(SELECT jsonb_agg(jsonb_build_array(n.nspname,p.proname,p.proargtypes::text,p.prosrc,p.proowner,p.proacl,p.proconfig,p.prosecdef,p.provolatile,p.proparallel) ORDER BY n.nspname,p.proname,p.proargtypes::text)
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('pqe_control','pqe_meta','catalog','work_items','public')
      AND NOT EXISTS(SELECT 1 FROM unnest($1::text[]) selected(signature) WHERE p.oid=to_regprocedure(selected.signature))),
  'namespaces',(SELECT jsonb_agg(jsonb_build_array(n.nspname,n.nspowner,n.nspacl) ORDER BY n.nspname) FROM pg_namespace n WHERE n.nspname IN('pqe_control','pqe_meta','catalog','work_items','public')),
  'roles',(SELECT jsonb_agg(jsonb_build_array(r.oid,r.rolname,r.rolsuper,r.rolinherit,r.rolcreaterole,r.rolcreatedb,r.rolcanlogin,r.rolreplication,r.rolconnlimit,r.rolbypassrls,r.rolconfig) ORDER BY r.rolname) FROM pg_roles r WHERE left(r.rolname,4)='pqe_'),
  'memberships',(SELECT jsonb_agg(jsonb_build_array(m.roleid,m.member,m.admin_option,m.inherit_option,m.set_option) ORDER BY m.roleid,m.member) FROM pg_auth_members m),
  'policies',(SELECT jsonb_agg(row_to_json(p) ORDER BY p.schemaname,p.tablename,p.policyname) FROM pg_policies p WHERE p.schemaname IN('pqe_control','pqe_meta','catalog','work_items'))
)::text,'UTF8')),'hex') AS digest`;

const settingsProjection = `jsonb_build_object(
  'fsync',current_setting('fsync'),'fullPageWrites',current_setting('full_page_writes'),
  'synchronousCommit',current_setting('synchronous_commit'),'walSyncMethod',current_setting('wal_sync_method'),
  'walInitZero',current_setting('wal_init_zero'),'walRecycle',current_setting('wal_recycle'),
  'sharedBuffers',current_setting('shared_buffers'),'walBuffers',current_setting('wal_buffers'),
  'trackIoTiming',current_setting('track_io_timing'),'trackWalIoTiming',current_setting('track_wal_io_timing'),
  'commitDelayUs',current_setting('commit_delay')::integer,'commitSiblings',current_setting('commit_siblings')::integer)`;

const onlineRowSchema = z.strictObject({
  systemIdentifier: systemIdentifierSchema,
  serverVersion: z.union([z.literal(170011), z.literal(180006)]),
  postmasterStartedAt: timestampSchema,
  mode: z.enum(["on", "off"]),
  dataDirectory: z.string().min(1).max(512),
  configFile: z.string().min(1).max(512),
  configurationSource: z.string().min(1).max(512).nullable(),
  pendingRestart: z.literal(false),
  profileSettings: z.unknown(),
  allSettingsSha256: fingerprintSchema,
  xidFreezeMaxAge: z.number().int().min(100000).max(2000000000),
  multixactFreezeMaxAge: z.number().int().min(10000).max(2000000000),
  nextXid: z.string().max(32),
  oldestXid: normalXidSchema,
  oldestXidDatabase: oidSchema,
  nextMultixact: multixactSchema,
  oldestMultixact: multixactSchema,
  oldestMultixactDatabase: oidSchema,
  nextOffset: uint32Schema,
  checkpointLsn: z.string().regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/u),
  databases: databasesSchema,
  otherClients: boundedCountSchema,
  otherTransactions: boundedCountSchema,
  preparedTransactions: boundedCountSchema,
  launcherCount: z.number().int().min(0).max(1),
  tracking: z.literal(true),
  allocatingBackgroundSources: z.literal(false),
});

async function boundedConfigHash(client: Client, target: QuietAuditTarget): Promise<string> {
  const stat = z
    .strictObject({
      size: z.number().int().min(0).max(quietAuditLimits.configBytes),
      directory: z.literal(false),
    })
    .parse(
      await oneRow(
        client,
        "SELECT size::integer AS size,isdir AS directory FROM pg_stat_file($1,true)",
        [target.configPath],
      ),
    );
  const contents = z
    .strictObject({
      size: z.number().int().min(0).max(quietAuditLimits.configBytes),
      digest: fingerprintSchema,
    })
    .parse(
      await oneRow(
        client,
        `WITH bytes AS MATERIALIZED (SELECT pg_read_binary_file($1,0,$2::bigint) AS value)
    SELECT octet_length(value) AS size,encode(sha256(value),'hex') AS digest FROM bytes`,
        [target.configPath, stat.size + 1],
      ),
    );

  assert.equal(contents.size, stat.size, "QUIET_CONFIG_SIZE_CHANGED");
  return contents.digest;
}

function assertKnownDatabases(
  facts: QuietOnlineFacts,
  target: QuietAuditTarget,
  requireCounterConsistency: boolean,
): void {
  const names = facts.databases.map((database) => database.name).sort();
  const expected = [
    "postgres",
    "template0",
    "template1",
    profileTarget(target.profile).database,
  ].sort();

  assert.deepEqual(names, expected, "QUIET_DATABASE_SET_UNEXPECTED");
  const template0 = facts.databases.find((database) => database.name === "template0");
  const template1 = facts.databases.find((database) => database.name === "template1");

  assert.ok(template0?.template && !template0.allowsConnections, "QUIET_TEMPLATE0_UNQUALIFIED");
  assert.ok(template1?.template, "QUIET_TEMPLATE1_UNQUALIFIED");
  const knownOids = new Set(facts.databases.map((database) => database.oid));

  assert.ok(knownOids.has(facts.checkpoint.oldestXidDatabase), "QUIET_GLOBAL_XID_DATABASE_UNKNOWN");
  assert.ok(
    knownOids.has(facts.checkpoint.oldestMultixactDatabase),
    "QUIET_GLOBAL_MULTIXACT_DATABASE_UNKNOWN",
  );

  if (requireCounterConsistency) {
    for (const database of facts.databases) {
      assert.ok(
        database.frozenXid <= facts.checkpoint.nextXid,
        "QUIET_DATABASE_XID_WRAP_UNSUPPORTED",
      );
      assert.ok(
        database.minimumMultixact <= facts.checkpoint.nextMultixact,
        "QUIET_DATABASE_MULTIXACT_WRAP_UNSUPPORTED",
      );
    }
  }
}

function settledOwnership(facts: QuietOnlineFacts): boolean {
  return Object.values(facts.ownership).every((count) => count === 0);
}

async function observeOwnership(
  client: Client,
  profile: QuietAuditProfile,
): Promise<z.infer<typeof ownershipSchema>> {
  const presence = await client.query<
    Record<string, unknown>
  >(`SELECT c.relname AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='pqe_control'
    AND c.relname IN('generations','operations','provider_generations','provider_operations')
    AND c.relkind='r' AND NOT c.relisshared AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
    AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner')
    AND NOT EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class=c.oid)
    AND NOT EXISTS(SELECT 1 FROM pg_inherits WHERE inhparent=c.oid OR inhrelid=c.oid)
    AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND attname=CASE WHEN c.relname='operations' THEN 'phase' ELSE 'state' END
      AND atttypid='text'::regtype AND attnum>0 AND NOT attisdropped)
    ORDER BY c.relname LIMIT 5`);
  const present = z
    .array(
      z.strictObject({
        name: z.enum(["generations", "operations", "provider_generations", "provider_operations"]),
      }),
    )
    .max(4)
    .parse(presence.rows)
    .map((row) => row.name);
  let generations: number | null = null;
  let operations: number | null = null;
  let providerGenerations: number | null = profile === "control" ? null : 0;
  let providerOperations: number | null = profile === "control" ? null : 0;

  if (present.includes("generations") && present.includes("operations")) {
    const rows = z
      .strictObject({ generations: boundedCountSchema, operations: boundedCountSchema })
      .parse(
        await oneRow(
          client,
          `SELECT
      (SELECT count(*)::integer FROM pqe_control.generations WHERE state<>'retired') AS generations,
      (SELECT count(*)::integer FROM pqe_control.operations WHERE phase<>'settled') AS operations`,
        ),
      );

    generations = rows.generations;
    operations = rows.operations;
  }

  if (
    profile === "control" &&
    present.includes("provider_generations") &&
    present.includes("provider_operations")
  ) {
    const rows = z
      .strictObject({ generations: boundedCountSchema, operations: boundedCountSchema })
      .parse(
        await oneRow(
          client,
          `SELECT
      (SELECT count(*)::integer FROM pqe_control.provider_generations WHERE state<>'retired') AS generations,
      (SELECT count(*)::integer FROM pqe_control.provider_operations WHERE state<>'settled') AS operations`,
        ),
      );

    providerGenerations = rows.generations;
    providerOperations = rows.operations;
  }

  return ownershipSchema.parse({
    generations,
    operations,
    providerGenerations,
    providerOperations,
  });
}

async function observeOnline(
  target: QuietAuditTarget,
  custody: QuietAuditCustody,
  expectedMode: "on" | "off",
  restorationOnly: boolean,
  allowUnsettledOwnership: boolean,
): Promise<QuietOnlineFacts> {
  return await withClient(target, custody, async (client) => {
    const mutexOwned = await ownMutex(client, !allowUnsettledOwnership);

    if (!restorationOnly) {
      const budgetBaseline = await certificateSchemaGuard(
        client,
        target.profile,
        custody.bootstrapContract,
      );

      if (budgetBaseline === "initial") {
        await custody.record("initial-budget-baseline-confirmed", {
          profile: target.profile,
        });
      }

      await fingerprintQuiescenceGuard(client, target.profile, () => custody.check());
      await client.query("CHECKPOINT");
      await fingerprintQuiescenceGuard(client, target.profile, () => custody.check());
    }

    if (restorationOnly && !allowUnsettledOwnership && custody.bootstrapContract !== undefined) {
      await certificateSchemaGuard(client, target.profile, custody.bootstrapContract, "completion");
    }

    const row = onlineRowSchema.parse(
      await oneRow(
        client,
        `SELECT s.system_identifier::text AS "systemIdentifier",
      current_setting('server_version_num')::integer AS "serverVersion",
      to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "postmasterStartedAt",
      current_setting('autovacuum') AS mode,current_setting('data_directory') AS "dataDirectory",
      current_setting('config_file') AS "configFile",
      (SELECT sourcefile FROM pg_settings WHERE name='autovacuum') AS "configurationSource",
      EXISTS(SELECT 1 FROM pg_settings WHERE pending_restart) AS "pendingRestart",
      ${settingsProjection} AS "profileSettings",
      (SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(name,setting,unit,context,vartype,pending_restart) ORDER BY name)::text,'UTF8')),'hex')
        FROM pg_settings WHERE name<>'autovacuum') AS "allSettingsSha256",
      current_setting('autovacuum_freeze_max_age')::integer AS "xidFreezeMaxAge",
      current_setting('autovacuum_multixact_freeze_max_age')::integer AS "multixactFreezeMaxAge",
      c.next_xid AS "nextXid",c.oldest_xid::text::double precision AS "oldestXid",c.oldest_xid_dbid::bigint::double precision AS "oldestXidDatabase",
      c.next_multixact_id::text::double precision AS "nextMultixact",c.oldest_multi_xid::text::double precision AS "oldestMultixact",
      c.oldest_multi_dbid::bigint::double precision AS "oldestMultixactDatabase",c.next_multi_offset::text::double precision AS "nextOffset",
      c.checkpoint_lsn::text AS "checkpointLsn",
      (SELECT jsonb_agg(jsonb_build_object('oid',d.oid::bigint,'name',d.datname,
        'allowsConnections',d.datallowconn,'template',d.datistemplate,'frozenXid',d.datfrozenxid::text::bigint,
        'minimumMultixact',d.datminmxid::text::bigint) ORDER BY d.oid)
        FROM (SELECT oid,datname,datallowconn,datistemplate,datfrozenxid,datminmxid
          FROM pg_database ORDER BY oid LIMIT 65) d) AS databases,
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) AS "otherClients",
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid() AND xact_start IS NOT NULL) AS "otherTransactions",
      (SELECT count(*)::integer FROM pg_prepared_xacts) AS "preparedTransactions",
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='autovacuum launcher') AS "launcherCount",
      current_setting('track_counts')='on' AND current_setting('track_activities')='on' AS tracking,
      current_setting('shared_preload_libraries')<>'' OR current_setting('session_preload_libraries')<>''
        OR current_setting('local_preload_libraries')<>'' OR EXISTS(SELECT 1 FROM pg_subscription WHERE subenabled) AS "allocatingBackgroundSources"
      FROM pg_control_system() s CROSS JOIN pg_control_checkpoint() c`,
      ),
    );
    const profileSettings = parseProfileSettings(target.profile, row.profileSettings);
    const exclusions = quietAuditSchemaExclusions(custody.bootstrapContract);
    const schema = z
      .strictObject({ digest: fingerprintSchema })
      .parse(await oneRow(client, schemaDigestSql, [exclusions.signatures, exclusions.index]));
    const ownership = await observeOwnership(client, target.profile);
    const configSha256 = await boundedConfigHash(client, target);
    let restorationMode = "not_restoration";

    if (restorationOnly) {
      restorationMode = allowUnsettledOwnership ? "emergency" : "normal";
    }

    const facts = quietOnlineFactsSchema.parse({
      version: 1,
      scope: restorationOnly ? "restoration_only" : "quiet_eligibility",
      restorationMode,
      profile: target.profile,
      serverId: target.serverId,
      systemIdentifier: row.systemIdentifier,
      serverVersion: row.serverVersion,
      postmasterStartedAt: row.postmasterStartedAt,
      mode: row.mode,
      dataDirectory: row.dataDirectory,
      configFile: row.configFile,
      configSha256,
      configurationSource: row.configurationSource,
      profileSettingsSha256: sha256(JSON.stringify(profileSettings)),
      allSettingsSha256: row.allSettingsSha256,
      schemaSha256: schema.digest,
      xidFreezeMaxAge: row.xidFreezeMaxAge,
      multixactFreezeMaxAge: row.multixactFreezeMaxAge,
      checkpoint: {
        nextXid: nextXid(row.nextXid),
        oldestXid: row.oldestXid,
        oldestXidDatabase: row.oldestXidDatabase,
        nextMultixact: row.nextMultixact,
        oldestMultixact: row.oldestMultixact,
        oldestMultixactDatabase: row.oldestMultixactDatabase,
        nextOffset: row.nextOffset,
        checkpointLsn: row.checkpointLsn,
      },
      databases: row.databases,
      ownership,
      mutexOwned,
      otherClients: row.otherClients,
      otherTransactions: row.otherTransactions,
      preparedTransactions: row.preparedTransactions,
      launcherCount: row.launcherCount,
    });

    assert.equal(facts.mode, expectedMode, "QUIET_EFFECTIVE_AUTOVACUUM_MISMATCH");
    assert.equal(facts.dataDirectory, target.pgData, "QUIET_DATA_DIRECTORY_CHANGED");
    assert.equal(
      facts.configFile,
      `${target.pgData}/postgresql.conf`,
      "QUIET_CONFIG_FILE_UNSUPPORTED",
    );
    assert.equal(
      facts.profileSettingsSha256,
      target.settingsSha256,
      "QUIET_PROFILE_SETTINGS_CHANGED",
    );
    assert.equal(
      facts.launcherCount,
      expectedMode === "on" ? 1 : 0,
      "QUIET_LAUNCHER_STATE_UNCONFIRMED",
    );

    if (!allowUnsettledOwnership) {
      assert.equal(facts.mutexOwned, true, "QUIET_DATABASE_MUTEX_REQUIRED");
      assert.equal(facts.otherClients, 0, "QUIET_OTHER_CLIENTS");
      assert.equal(facts.otherTransactions, 0, "QUIET_OTHER_TRANSACTIONS");
      assert.equal(facts.preparedTransactions, 0, "QUIET_PREPARED_TRANSACTIONS");
      assert.ok(settledOwnership(facts), "QUIET_OWNERSHIP_UNSETTLED");
      assertKnownDatabases(facts, target, !restorationOnly);
    }

    if (!restorationOnly) {
      await fingerprintQuiescenceGuard(client, target.profile, () => custody.check());
    }

    return facts;
  });
}

function instant(raw: string): number {
  z.string().min(1).max(64).parse(raw);
  assert.ok(
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00(?::?00)?)$/u.test(raw),
    "QUIET_POSTMASTER_TIME_FORMAT",
  );
  const normalized = raw.replace(" ", "T").replace(/\+00(?::?00)?$/u, "Z");
  z.iso.datetime().parse(normalized);
  const value = Date.parse(normalized);

  assert.ok(Number.isFinite(value), "QUIET_POSTMASTER_TIME_UNSUPPORTED");
  return value;
}

/** Initial ON capture and OFF captures remain eligibility observations with the unchanged maintenance gate. */
export async function captureQuietOnlineFacts(
  target: QuietAuditTarget,
  custody: QuietAuditCustody,
  expectedMode: "on" | "off",
): Promise<QuietOnlineFacts> {
  z.enum(["on", "off"]).parse(expectedMode);
  const facts = await observeOnline(target, custody, expectedMode, false, false);

  if (expectedMode === "on") {
    assert.equal(
      instant(facts.postmasterStartedAt),
      instant(target.postmasterStartedAt),
      "QUIET_ORIGINAL_POSTMASTER_CHANGED",
    );
    assert.equal(facts.configSha256, target.originalConfig.sha256, "QUIET_ORIGINAL_CONFIG_CHANGED");
  } else {
    assert.equal(
      facts.configurationSource,
      target.configPath,
      "QUIET_OFF_CONFIG_SOURCE_UNCONFIRMED",
    );
  }

  return facts;
}

export async function verifyQuietStartup(
  target: QuietAuditTarget,
  rawProof: unknown,
  custody: QuietAuditCustody,
  expectedOffSha256: string,
): Promise<QuietOnlineFacts> {
  const proof = quietOfflineHeadroomProofSchema.parse(rawProof);
  const expectedHash = fingerprintSchema.parse(expectedOffSha256);

  assert.equal(proof.runId, custody.runId, "QUIET_PROOF_RUN_CHANGED");
  assert.equal(proof.sourceSha256, custody.sourceSha256, "QUIET_PROOF_SOURCE_CHANGED");
  assert.equal(proof.profile, target.profile, "QUIET_PROOF_PROFILE_CHANGED");
  assert.equal(proof.serverId, target.serverId, "QUIET_PROOF_SERVER_CHANGED");
  assert.equal(proof.containerId, target.containerId, "QUIET_PROOF_CONTAINER_CHANGED");
  assert.equal(proof.imageId, target.imageId, "QUIET_PROOF_IMAGE_CHANGED");
  assert.equal(proof.original.profile, target.profile, "QUIET_PROOF_ORIGINAL_PROFILE_CHANGED");
  assert.equal(proof.original.serverId, target.serverId, "QUIET_PROOF_ORIGINAL_SERVER_CHANGED");
  assert.equal(
    proof.original.configSha256,
    target.originalConfig.sha256,
    "QUIET_PROOF_ORIGINAL_CONFIG_CHANGED",
  );
  assert.equal(
    proof.original.profileSettingsSha256,
    target.settingsSha256,
    "QUIET_PROOF_ORIGINAL_SETTINGS_CHANGED",
  );
  assert.deepEqual(
    proof.elf,
    parseQuietElf(target.postgresElf, target.architecture),
    "QUIET_PROOF_ELF_CHANGED",
  );
  const page = Math.floor(proof.control.checkpoint.oldestMultixact / 2048);
  const segment = Math.floor(page / 32);
  const offsetPath = `pg_multixact/offsets/${segment.toString(16).toUpperCase().padStart(4, "0")}`;
  const offsetPosition = (page % 32) * 8192 + (proof.control.checkpoint.oldestMultixact % 2048) * 4;

  assert.equal(proof.offsetRelativePath, offsetPath, "QUIET_PROOF_OFFSET_PATH_CHANGED");
  assert.equal(proof.offsetFilePosition, offsetPosition, "QUIET_PROOF_OFFSET_POSITION_CHANGED");
  assert.notEqual(expectedHash, target.originalConfig.sha256, "QUIET_OFF_CONFIG_DELTA_MISSING");
  const facts = await captureQuietOnlineFacts(target, custody, "off");

  assert.equal(facts.configSha256, expectedHash, "QUIET_OFF_CONFIG_HASH_CHANGED");
  assert.equal(
    facts.systemIdentifier,
    proof.control.systemIdentifier,
    "QUIET_STARTUP_SYSTEM_CHANGED",
  );
  assert.ok(
    instant(facts.postmasterStartedAt) > instant(proof.original.postmasterStartedAt),
    "QUIET_FRESH_POSTMASTER_REQUIRED",
  );
  const counters = (checkpoint: QuietCheckpoint) => ({
    nextXid: checkpoint.nextXid,
    oldestXid: checkpoint.oldestXid,
    oldestXidDatabase: checkpoint.oldestXidDatabase,
    nextMultixact: checkpoint.nextMultixact,
    oldestMultixact: checkpoint.oldestMultixact,
    oldestMultixactDatabase: checkpoint.oldestMultixactDatabase,
    nextOffset: checkpoint.nextOffset,
  });

  assert.deepEqual(
    counters(facts.checkpoint),
    counters(proof.control.checkpoint),
    "QUIET_STARTUP_COUNTERS_CHANGED",
  );
  assert.equal(
    facts.allSettingsSha256,
    proof.original.allSettingsSha256,
    "QUIET_STARTUP_SETTINGS_CHANGED",
  );
  assert.equal(facts.schemaSha256, proof.original.schemaSha256, "QUIET_STARTUP_SCHEMA_CHANGED");
  assert.equal(
    facts.xidFreezeMaxAge,
    proof.original.xidFreezeMaxAge,
    "QUIET_STARTUP_XID_LIMIT_CHANGED",
  );
  assert.equal(
    facts.multixactFreezeMaxAge,
    proof.original.multixactFreezeMaxAge,
    "QUIET_STARTUP_MULTIXACT_LIMIT_CHANGED",
  );
  assertDatabaseIdentities(proof.original, facts);

  for (const database of facts.databases) {
    const original = proof.original.databases.find((entry) => entry.oid === database.oid);

    assert.ok(original !== undefined, "QUIET_STARTUP_DATABASE_UNKNOWN");
    assert.ok(
      database.frozenXid >= original.frozenXid &&
        database.minimumMultixact >= original.minimumMultixact,
      "QUIET_STARTUP_DATABASE_COUNTER_REVERSED",
    );
  }

  const recomputed = proveQuietHeadroom(
    proof.original,
    proof.control,
    proof.headroom.oldestOffset,
    proof.headroom.budget,
  );

  assert.deepEqual(recomputed, proof.headroom, "QUIET_HEADROOM_PROOF_INCONSISTENT");
  await custody.record("off_startup_confirmed", {
    profile: target.profile,
    serverId: target.serverId,
    configSha256: expectedHash,
  });
  return facts;
}

/** Emergency observations confirm ON restoration only; they never qualify quiet work or release ownership. */
export async function verifyQuietRestored(
  target: QuietAuditTarget,
  rawOriginal: unknown,
  custody: QuietAuditCustody,
  options: { readonly allowUnsettledOwnership?: true } = {},
): Promise<QuietOnlineFacts> {
  const original = quietOnlineFactsSchema.parse(rawOriginal);
  const allowUnsettledOwnership = options.allowUnsettledOwnership === true;

  assert.equal(original.profile, target.profile, "QUIET_RESTORE_PROFILE_CHANGED");
  assert.equal(original.serverId, target.serverId, "QUIET_RESTORE_SERVER_CHANGED");
  assert.equal(original.mode, "on", "QUIET_RESTORE_ORIGINAL_ON_REQUIRED");
  assert.equal(original.scope, "quiet_eligibility", "QUIET_RESTORE_ORIGINAL_ELIGIBILITY_REQUIRED");
  const facts = await observeOnline(target, custody, "on", true, allowUnsettledOwnership);

  assert.equal(facts.systemIdentifier, original.systemIdentifier, "QUIET_RESTORE_SYSTEM_CHANGED");
  assert.equal(
    facts.configSha256,
    target.originalConfig.sha256,
    "QUIET_RESTORE_CONFIG_BYTES_UNCONFIRMED",
  );
  assert.equal(facts.configSha256, original.configSha256, "QUIET_RESTORE_ORIGINAL_CONFIG_MISMATCH");
  assert.equal(
    facts.configurationSource,
    original.configurationSource,
    "QUIET_RESTORE_CONFIG_SOURCE_CHANGED",
  );
  assert.equal(
    facts.allSettingsSha256,
    original.allSettingsSha256,
    "QUIET_RESTORE_SETTINGS_CHANGED",
  );

  if (!allowUnsettledOwnership) {
    assert.equal(facts.schemaSha256, original.schemaSha256, "QUIET_RESTORE_SCHEMA_CHANGED");
    assertDatabaseIdentities(original, facts);
  }

  await custody.record("on_configuration_restoration_confirmed", {
    profile: target.profile,
    serverId: target.serverId,
    scope: "restoration_only",
    emergency: allowUnsettledOwnership,
    mutexOwned: facts.mutexOwned,
    otherClients: facts.otherClients,
    ownershipSettled: settledOwnership(facts),
    configSha256: facts.configSha256,
  });
  return facts;
}

/** Observe restart conditions without qualifying quiet work, readiness, or ownership release. */
export async function observeQuietRestorationQuiescence(
  target: QuietAuditTarget,
  custody: QuietAuditCustody,
): Promise<QuietRestorationQuiescence> {
  return await withClient(target, custody, async (client) => {
    const mutexOwned = await ownMutex(client, false);

    await client.query("SELECT pg_stat_clear_snapshot()");
    const row = z
      .strictObject({
        systemIdentifier: systemIdentifierSchema,
        postmasterStartedAt: timestampSchema,
        mode: z.enum(["on", "off"]),
        profileSettings: z.unknown(),
        pendingRestart: z.boolean(),
        pendingSettings: restorationPendingSettingsSchema,
        otherClients: boundedCountSchema,
        otherTransactions: boundedCountSchema,
        preparedTransactions: boundedCountSchema,
      })
      .parse(
        await oneRow(
          client,
          `SELECT s.system_identifier::text AS "systemIdentifier",
      to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "postmasterStartedAt",
      current_setting('autovacuum') AS mode,${settingsProjection} AS "profileSettings",
      EXISTS(SELECT 1 FROM pg_settings WHERE pending_restart) AS "pendingRestart",
      (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'name',p.name,'setting',CASE WHEN p.name IN('max_connections','shared_buffers')
          THEN p.setting ELSE '[unqualified]' END,
        'unit',p.unit,'context',p.context,'source',p.source,'sourceFile',p.sourcefile
      ) ORDER BY p.name),'[]'::jsonb)
        FROM (SELECT name,setting,unit,context,source,sourcefile FROM pg_settings
          WHERE pending_restart ORDER BY name LIMIT 3) p) AS "pendingSettings",
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) AS "otherClients",
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid() AND xact_start IS NOT NULL) AS "otherTransactions",
      (SELECT count(*)::integer FROM pg_prepared_xacts) AS "preparedTransactions"
      FROM pg_control_system() s`,
        ),
      );
    const profileSettings = parseProfileSettings(target.profile, row.profileSettings);
    const profileSettingsSha256 = sha256(JSON.stringify(profileSettings));

    assert.equal(profileSettingsSha256, target.settingsSha256, "QUIET_PROFILE_SETTINGS_CHANGED");
    const exclusions = quietAuditSchemaExclusions(custody.bootstrapContract);
    const schema = z
      .strictObject({ digest: fingerprintSchema })
      .parse(await oneRow(client, schemaDigestSql, [exclusions.signatures, exclusions.index]));
    const ownership = await observeOwnership(client, target.profile);
    const configSha256 = await boundedConfigHash(client, target);

    return quietRestorationQuiescenceSchema.parse({
      scope: "restoration_quiescence_only",
      profile: target.profile,
      serverId: target.serverId,
      systemIdentifier: row.systemIdentifier,
      postmasterStartedAt: row.postmasterStartedAt,
      mode: row.mode,
      configSha256,
      profileSettingsSha256,
      schemaSha256: schema.digest,
      pendingRestart: row.pendingRestart,
      pendingSettings: row.pendingSettings,
      mutexOwned,
      otherClients: row.otherClients,
      otherTransactions: row.otherTransactions,
      preparedTransactions: row.preparedTransactions,
      ownership,
    });
  });
}

export const quietSourceCensusSchema = z
  .strictObject({
    scope: z.literal("quiet_preparation_source_census"),
    profile: z.literal("pg17"),
    serverId: z.literal(activeQualification.ids.pg17),
    serverVersion: z.literal(170011),
    tls: z.literal(true),
    mode: z.literal("on"),
    otherClients: z.literal(0),
    otherTransactions: z.literal(0),
    preparedTransactions: z.literal(0),
  })
  .readonly();

export type QuietSourceCensus = z.infer<typeof quietSourceCensusSchema>;

/** Observe the unchanged PG17 source before preparation and after normal settled restoration. */
export async function verifyQuietSourceCensus(
  custody: QuietAuditCustody,
): Promise<QuietSourceCensus> {
  await custody.check();
  const target = profileTarget("pg17");

  assert.equal(
    target.qualificationSet,
    activeQualification.qualificationSet,
    "QUIET_SOURCE_QUALIFICATION_SET",
  );
  assert.equal(target.id, activeQualification.ids.pg17, "QUIET_SOURCE_PROFILE_ID");
  assert.equal(target.port, activeQualification.ports.pg17, "QUIET_SOURCE_PROFILE_PORT");
  const client = new Client({
    ...(await connectionConfig("pg17", "pqe_pro_owner")),
    connectionTimeoutMillis: 1000,
    statement_timeout: 2000,
    query_timeout: 3000,
    application_name: "pqe.pro.quiet-audit.source-census",
    options:
      "-c default_transaction_read_only=on -c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000 -c timezone=UTC -c search_path=pg_catalog -c max_parallel_workers_per_gather=0",
  });
  let transportFailure: unknown;
  let failed = false;
  let failure: unknown;
  let census: QuietSourceCensus | undefined;

  client.on("error", (error: Error) => {
    transportFailure ??= error;
  });

  try {
    await client.connect();
    const stream: unknown = Reflect.get(client.connection, "stream");

    assert.ok(stream instanceof TLSSocket && stream.authorized, "QUIET_SOURCE_TLS_UNVERIFIED");
    const metadata = z.strictObject({ qualified: z.literal(true) }).parse(
      await oneRow(
        client,
        `SELECT EXISTS(
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='pqe_meta' AND c.relname='identity' AND c.relkind='r' AND NOT c.relisshared
        AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
        AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner')
        AND NOT EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class=c.oid)
        AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND attname='server_id'
          AND atttypid='uuid'::regtype AND attnum>0 AND NOT attisdropped)) AS qualified`,
      ),
    );

    assert.equal(metadata.qualified, true, "QUIET_SOURCE_IDENTITY_HEAP_UNVERIFIED");
    await client.query("SELECT pg_stat_clear_snapshot()");
    const facts = z
      .strictObject({
        database: z.string(),
        role: z.literal("pqe_pro_owner"),
        superuser: z.literal(true),
        maximum: z.literal(64),
        recovery: z.literal(false),
        dataDirectory: z.string(),
        tracking: z.literal(true),
        serverId: z.literal(activeQualification.ids.pg17),
        serverVersion: z.literal(170011),
        tls: z.literal(true),
        mode: z.literal("on"),
        otherClients: z.literal(0),
        otherTransactions: z.literal(0),
        preparedTransactions: z.literal(0),
      })
      .parse(
        await oneRow(
          client,
          `SELECT current_database() AS database,current_user AS role,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
      current_setting('max_connections')::integer AS maximum,pg_is_in_recovery() AS recovery,
      current_setting('data_directory') AS "dataDirectory",
      current_setting('track_counts')='on' AND current_setting('track_activities')='on' AS tracking,
      (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS "serverId",
      current_setting('server_version_num')::integer AS "serverVersion",
      (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,current_setting('autovacuum') AS mode,
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()) AS "otherClients",
      (SELECT count(*)::integer FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid() AND xact_start IS NOT NULL) AS "otherTransactions",
      (SELECT count(*)::integer FROM pg_prepared_xacts) AS "preparedTransactions"`,
        ),
      );

    assert.equal(facts.database, target.database, "QUIET_SOURCE_DATABASE_CHANGED");
    assert.equal(facts.dataDirectory, target.dataDirectory, "QUIET_SOURCE_PGDATA_CHANGED");
    census = quietSourceCensusSchema.parse({
      scope: "quiet_preparation_source_census",
      profile: "pg17",
      serverId: facts.serverId,
      serverVersion: facts.serverVersion,
      tls: facts.tls,
      mode: facts.mode,
      otherClients: facts.otherClients,
      otherTransactions: facts.otherTransactions,
      preparedTransactions: facts.preparedTransactions,
    });

    if (transportFailure !== undefined) {
      throw transportError(transportFailure, "QUIET_SOURCE_CENSUS_TRANSPORT_FAILED");
    }

    await custody.check();
  } catch (error) {
    failed = true;
    failure = error;
  }

  try {
    await client.end();
  } catch (error) {
    failure = failed
      ? new AggregateError([failure, error], "QUIET_SOURCE_CENSUS_AND_CLOSE_FAILED")
      : error;
    failed = true;
  }

  if (!failed && transportFailure !== undefined) {
    failure = transportFailure;
    failed = true;
  }

  if (failed) {
    throw failure;
  }

  assert.ok(census !== undefined, "QUIET_SOURCE_CENSUS_MISSING");
  await custody.record("source_census_confirmed", census);
  return census;
}
