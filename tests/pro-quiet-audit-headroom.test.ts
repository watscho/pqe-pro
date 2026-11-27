import { activeQualification } from "./pro/active-qualification.ts";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  inspectQuietOfflineHeadroom,
  parseQuietControlData,
  parseQuietElf,
  permitsQuietOnRestart,
  proveQuietHeadroom,
  proveQuietBootstrapAllocation,
  quietControlDataSchema,
  quietOfflineHeadroomProofSchema,
  quietOnlineFactsSchema,
  quietRestorationQuiescenceSchema,
  type QuietControlData,
  type QuietOnlineFacts,
  type QuietRestorationQuiescence,
} from "./pro/quiet-audit-headroom.ts";
import {
  quietAuditAllocationBudgets,
  quietAuditLimits,
  type QuietAuditContainerState,
  type QuietAuditCustody,
  type QuietAuditDocker,
  type QuietAuditFile,
  type QuietAuditFileStat,
  type QuietAuditHelper,
  type QuietAuditProfile,
  type QuietAuditTarget,
} from "./pro/quiet-audit-contracts.ts";

const uint32Maximum = 4294967295;
const memberSafetyThreshold = 2147483647;
const runId = "11111111-1111-4111-8111-111111111111";
const systemIdentifier = "7621234567890123456";
const sourceSha256 = "a".repeat(64);

void test("each additive bootstrap fits the unchanged reserve with zero or one writing transaction", () => {
  for (const profile of ["control", "pg18"] as const) {
    for (const contract of ["operations_v8", "registered_session_borrow_v2"]) {
      const before = onlineFacts(profile).checkpoint;

      for (const xids of [0, 1]) {
        const after = { ...before, nextXid: before.nextXid + xids };
        const proof = proveQuietBootstrapAllocation(contract, profile, before, after);

        assert.deepEqual(proof.consumed, { xids, multixacts: 0, members: 0 });
        assert.deepEqual(proof.bound, { xids: 1, multixacts: 0, members: 0 });
        assert.deepEqual(proof.reserve, quietAuditAllocationBudgets[profile]);
      }
    }
  }
});

void test("bootstrap counter corroboration refuses unaccounted allocations, reversal and wrap", () => {
  const before = onlineFacts().checkpoint;

  for (const mutation of [
    { nextXid: before.nextXid + 2 },
    { nextMultixact: before.nextMultixact + 1 },
    { nextOffset: before.nextOffset + 1 },
    { nextXid: before.nextXid - 1 },
    { nextMultixact: before.nextMultixact - 1 },
    { nextOffset: before.nextOffset - 1 },
    { nextXid: "3" },
    { arbitraryCounter: 0 },
  ]) {
    assert.throws(() =>
      proveQuietBootstrapAllocation("operations_v8", "control", before, { ...before, ...mutation }),
    );
  }

  assert.throws(() => proveQuietBootstrapAllocation("operations_v8", "pg17", before, before));
  assert.throws(() => proveQuietBootstrapAllocation("operations_v7", "control", before, before));
  assert.throws(() =>
    proveQuietBootstrapAllocation(
      "operations_v8",
      "control",
      { ...before, nextXid: uint32Maximum },
      { ...before, nextXid: 3 },
    ),
  );
});

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function elf(architecture: "amd64" | "arm64", byteOrder: "little" | "big" = "little"): Buffer {
  const bytes = Buffer.alloc(20);

  bytes.set([127, 69, 76, 70, 2, byteOrder === "little" ? 1 : 2, 1, 0]);

  if (byteOrder === "little") {
    bytes.writeUInt16LE(3, 16);
    bytes.writeUInt16LE(architecture === "amd64" ? 62 : 183, 18);
  } else {
    bytes.writeUInt16BE(3, 16);
    bytes.writeUInt16BE(architecture === "amd64" ? 62 : 183, 18);
  }

  return bytes;
}

/** Selected fields use the pinned pg_controldata C-locale labels, including case. */
function controlOutput(
  profile: QuietAuditProfile,
  overrides: Readonly<Record<string, string>> = {},
): string {
  const fields: readonly (readonly [string, string])[] = [
    ["pg_control version number", profile === "control" ? "1700" : "1800"],
    ["Catalog version number", profile === "control" ? "202406281" : "202506291"],
    ["Database system identifier", systemIdentifier],
    ["Database cluster state", "shut down"],
    ["Latest checkpoint location", "0/100"],
    ["Latest checkpoint's NextXID", profile === "control" ? "0:1713147" : "0:1572"],
    ["Latest checkpoint's NextMultiXactId", profile === "control" ? "307123" : "29"],
    ["Latest checkpoint's NextMultiOffset", profile === "control" ? "624369" : "59"],
    ["Latest checkpoint's oldestXID", "3"],
    ["Latest checkpoint's oldestXID's DB", "1"],
    ["Latest checkpoint's oldestMultiXid", "1"],
    ["Latest checkpoint's oldestMulti's DB", "1"],
    ["Database block size", "8192"],
    ["WAL block size", "8192"],
    ["Bytes per WAL segment", "16777216"],
    ["Mock authentication nonce", "0".repeat(64)],
  ];

  return fields.map(([label, value]) => `${label}: ${overrides[label] ?? value}`).join("\n") + "\n";
}

function onlineFacts(profile: QuietAuditProfile = "control"): QuietOnlineFacts {
  const control = parseQuietControlData(controlOutput(profile), profile);
  const pgData =
    profile === "control" ? "/var/lib/postgresql/data/pqe-data" : "/var/lib/postgresql/pqe-data";

  return quietOnlineFactsSchema.parse({
    version: 1,
    scope: "quiet_eligibility",
    restorationMode: "not_restoration",
    profile,
    serverId:
      profile === "control" ? activeQualification.ids.control : activeQualification.ids.pg18,
    systemIdentifier,
    serverVersion: profile === "control" ? 170011 : 180006,
    postmasterStartedAt: "2026-10-30T10:00:00.000000Z",
    mode: "on",
    dataDirectory: pgData,
    configFile: `${pgData}/postgresql.conf`,
    configSha256: "b".repeat(64),
    configurationSource: null,
    profileSettingsSha256: "c".repeat(64),
    allSettingsSha256: "d".repeat(64),
    schemaSha256: "e".repeat(64),
    xidFreezeMaxAge: 200000000,
    multixactFreezeMaxAge: 400000000,
    checkpoint: control.checkpoint,
    databases: [
      {
        oid: 1,
        name: "template1",
        allowsConnections: true,
        template: true,
        frozenXid: 3,
        minimumMultixact: 1,
      },
      {
        oid: 4,
        name: "template0",
        allowsConnections: false,
        template: true,
        frozenXid: 3,
        minimumMultixact: 1,
      },
      {
        oid: 5,
        name: "postgres",
        allowsConnections: true,
        template: false,
        frozenXid: 3,
        minimumMultixact: 1,
      },
      {
        oid: 16384,
        name: profile === "control" ? "pqe_pro_control" : "pqe_pro_source",
        allowsConnections: true,
        template: false,
        frozenXid: 3,
        minimumMultixact: 1,
      },
    ],
    ownership: { generations: 0, operations: 0, providerGenerations: 0, providerOperations: 0 },
    mutexOwned: true,
    otherClients: 0,
    otherTransactions: 0,
    preparedTransactions: 0,
    launcherCount: 1,
  });
}

await test("initial multixact storage proves zero member usage without changing headroom budgets", () => {
  const control = parseQuietControlData(
    controlOutput("pg18", {
      "Latest checkpoint's NextMultiXactId": "1",
      "Latest checkpoint's oldestMultiXid": "1",
      "Latest checkpoint's NextMultiOffset": "0",
    }),
    "pg18",
  );
  const original = { ...onlineFacts("pg18"), checkpoint: control.checkpoint };
  const budget = quietAuditAllocationBudgets.pg18;
  const proof = proveQuietHeadroom(original, control, 0, budget);

  assert.equal(proof.oldestOffset, 0);
  assert.equal(proof.usedMembers, 0);
  assert.equal(proof.remainingMembers, memberSafetyThreshold - budget.members);
  assert.deepEqual(proof.budget, budget);

  for (const checkpoint of [
    { ...control.checkpoint, nextMultixact: 2 },
    { ...control.checkpoint, oldestMultixact: 2 },
    { ...control.checkpoint, nextOffset: 1 },
  ]) {
    assert.throws(
      () => proveQuietHeadroom(original, { ...control, checkpoint }, 0, budget),
      /QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED/u,
    );
    assert.throws(
      () => proveQuietHeadroom({ ...original, checkpoint }, control, 0, budget),
      /QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED/u,
    );
  }

  assert.throws(
    () => proveQuietHeadroom(original, control, 1, budget),
    /QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED/u,
  );
  assert.throws(
    () =>
      proveQuietHeadroom(
        {
          ...original,
          databases: original.databases.map((database) => ({ ...database, minimumMultixact: 2 })),
        },
        control,
        0,
        budget,
      ),
    /QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED/u,
  );
});

await test("zero oldest member offset never qualifies noninitial multixact history", () => {
  const original = onlineFacts("pg18");
  const control = parseQuietControlData(controlOutput("pg18"), "pg18");

  assert.throws(
    () => proveQuietHeadroom(original, control, 0, quietAuditAllocationBudgets.pg18),
    /QUIET_INITIAL_MULTIXACT_STATE_UNCONFIRMED/u,
  );
});

function restorationQuiescence(
  profile: QuietAuditProfile = "control",
  mode: "on" | "off" = "off",
): QuietRestorationQuiescence {
  const original = onlineFacts(profile);

  return quietRestorationQuiescenceSchema.parse({
    scope: "restoration_quiescence_only",
    profile: original.profile,
    serverId: original.serverId,
    systemIdentifier: original.systemIdentifier,
    postmasterStartedAt: original.postmasterStartedAt,
    mode,
    configSha256: original.configSha256,
    profileSettingsSha256: original.profileSettingsSha256,
    schemaSha256: original.schemaSha256,
    pendingRestart: mode === "on",
    pendingSettings:
      mode === "on"
        ? [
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
          ]
        : [],
    mutexOwned: true,
    otherClients: 0,
    otherTransactions: 0,
    preparedTransactions: 0,
    ownership: { ...original.ownership },
  });
}

class OfflineDocker implements QuietAuditDocker {
  readonly calls: string[] = [];
  readonly reads: {
    readonly relativePath: string;
    readonly offset: number;
    readonly length: number;
  }[] = [];
  controlData: string;
  fileStat: QuietAuditFileStat;
  bytes: Buffer;
  statFailure: Error | undefined;
  readFailure: Error | undefined;
  helperFailureWhen: (() => boolean) | undefined;
  targetStateAt: (() => QuietAuditContainerState) | undefined;
  readonly target: QuietAuditTarget;
  readonly helper: QuietAuditHelper;
  readonly state: QuietAuditContainerState;

  constructor(target: QuietAuditTarget, helper: QuietAuditHelper) {
    this.target = target;
    this.helper = helper;
    this.controlData = controlOutput(target.profile);
    this.fileStat = {
      size: 8192,
      uid: 999,
      gid: 999,
      mode: 0o600,
      regular: true,
      symbolicLink: false,
    };
    this.bytes = Buffer.from([1, 0, 0, 0]);
    this.state = {
      running: false,
      pid: 0,
      startedAt: target.processStartedAt,
      finishedAt: "2026-10-30T10:01:00.000000000Z",
      exitCode: 0,
    };
  }

  pin(): Promise<QuietAuditTarget> {
    throw new Error("UNEXPECTED_TARGET_PIN");
  }

  assertTarget(target: QuietAuditTarget): Promise<QuietAuditContainerState> {
    assert.equal(target, this.target);
    this.calls.push("assertTarget");
    return Promise.resolve(this.targetStateAt?.() ?? this.state);
  }

  createHelper(): Promise<QuietAuditHelper> {
    throw new Error("UNEXPECTED_HELPER_CREATION");
  }

  assertHelper(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<void> {
    assert.equal(target, this.target);
    assert.equal(helper, this.helper);
    this.calls.push("assertHelper");
    if (this.helperFailureWhen?.()) {
      throw new Error("TEST_HELPER_CUSTODY_LOST");
    }

    return Promise.resolve();
  }

  fenceHelper(): Promise<void> {
    throw new Error("HELPER_LIFETIME_BELONGS_TO_PARENT");
  }

  stopClean(): Promise<QuietAuditContainerState> {
    throw new Error("UNEXPECTED_SERVER_STOP");
  }

  start(): Promise<QuietAuditContainerState> {
    throw new Error("UNEXPECTED_SERVER_START");
  }

  reload(): Promise<void> {
    throw new Error("UNEXPECTED_SERVER_RELOAD");
  }

  readControlData(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<string> {
    assert.equal(target, this.target);
    assert.equal(helper, this.helper);
    this.calls.push("readControlData");
    return Promise.resolve(this.controlData);
  }

  statFile(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    relativePath: string,
  ): Promise<QuietAuditFileStat> {
    assert.equal(target, this.target);
    assert.equal(helper, this.helper);
    assert.match(relativePath, /^pg_multixact\/offsets\/[0-9A-F]{4}$/u);
    this.calls.push("statFile");

    if (this.statFailure) {
      throw this.statFailure;
    }

    return Promise.resolve({ ...this.fileStat });
  }

  readFile(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    relativePath: string,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    assert.equal(target, this.target);
    assert.equal(helper, this.helper);
    this.calls.push("readFile");
    this.reads.push({ relativePath, offset, length });

    if (this.readFailure) {
      throw this.readFailure;
    }

    return Promise.resolve(Buffer.from(this.bytes));
  }

  readConfig(): Promise<QuietAuditFile> {
    throw new Error("UNEXPECTED_CONFIG_READ");
  }

  publishConfig(): Promise<QuietAuditFile> {
    throw new Error("UNEXPECTED_CONFIG_WRITE");
  }
}

function offlineFixture(
  profile: QuietAuditProfile = "control",
  byteOrder: "little" | "big" = "little",
) {
  const bytes = Buffer.from("# Original owned configuration\n");
  const original = quietOnlineFactsSchema.parse({
    ...onlineFacts(profile),
    configSha256: digest(bytes),
  });
  const target: QuietAuditTarget = {
    profile,
    qualificationSet: activeQualification.qualificationSet,
    serverId: original.serverId,
    containerId: "f".repeat(64),
    daemonId: "test-owned-daemon",
    imageId: `sha256:${"1".repeat(64)}`,
    imageDigest: `postgres@sha256:${"2".repeat(64)}`,
    architecture: "arm64",
    volumeName: `owned-${profile}-data`,
    volumeMount: profile === "control" ? "/var/lib/postgresql/data" : "/var/lib/postgresql",
    pgData: original.dataDirectory,
    dataRelativePath: "pqe-data",
    configPath: `${original.dataDirectory}/postgresql.auto.conf`,
    postmasterStartedAt: original.postmasterStartedAt,
    processStartedAt: "2026-10-30T10:00:00.000000000Z",
    settingsSha256: original.profileSettingsSha256,
    storageSha256: "3".repeat(64),
    containerSha256: "4".repeat(64),
    postgresElf: elf("arm64", byteOrder),
    originalConfig: {
      bytes,
      sha256: digest(bytes),
      uid: 999,
      gid: 999,
      mode: 0o600,
      size: bytes.length,
    },
  };
  const helper: QuietAuditHelper = {
    profile,
    containerId: "5".repeat(64),
    daemonId: target.daemonId,
    imageId: target.imageId,
    runId,
    targetContainerId: target.containerId,
    volumeName: target.volumeName,
    mode: "inspection",
  };
  const docker = new OfflineDocker(target, helper);
  const evidence: { readonly stage: string; readonly facts: Readonly<Record<string, unknown>> }[] =
    [];
  const custodyState: { failWhen: (() => boolean) | undefined } = { failWhen: undefined };
  const custodyFailure = new Error("TEST_FILE_CUSTODY_LOST");
  const custody: QuietAuditCustody = {
    runId,
    sourceSha256,
    check() {
      if (custodyState.failWhen?.()) {
        return Promise.reject(custodyFailure);
      }

      return Promise.resolve();
    },
    record(stage, facts) {
      evidence.push({ stage, facts });
      return Promise.resolve();
    },
  };

  if (byteOrder === "big") {
    docker.bytes = Buffer.from([0, 0, 0, 1]);
  }

  return { original, target, helper, docker, custody, custodyState, custodyFailure, evidence };
}

function offlineProof(
  fixture: ReturnType<typeof offlineFixture>,
  original: QuietOnlineFacts = fixture.original,
) {
  return inspectQuietOfflineHeadroom(
    fixture.target,
    fixture.helper,
    fixture.docker,
    original,
    fixture.custody,
  );
}

void test("pinned PG17.11 and PG18.6 control fields retain the complete checkpoint counters", () => {
  const pg17 = parseQuietControlData(controlOutput("control"), "control");
  const pg18 = parseQuietControlData(controlOutput("pg18"), "pg18");

  assert.deepEqual(pg17.checkpoint, {
    nextXid: 1713147,
    oldestXid: 3,
    oldestXidDatabase: 1,
    nextMultixact: 307123,
    oldestMultixact: 1,
    oldestMultixactDatabase: 1,
    nextOffset: 624369,
    checkpointLsn: "0/100",
  });
  assert.deepEqual(pg18.checkpoint, {
    nextXid: 1572,
    oldestXid: 3,
    oldestXidDatabase: 1,
    nextMultixact: 29,
    oldestMultixact: 1,
    oldestMultixactDatabase: 1,
    nextOffset: 59,
    checkpointLsn: "0/100",
  });
  assert.equal(pg17.controlVersion, 1700);
  assert.equal(pg17.catalogVersion, 202406281);
  assert.equal(pg18.controlVersion, 1800);
  assert.equal(pg18.catalogVersion, 202506291);
  assert.ok(Object.isFrozen(pg17) && Object.isFrozen(pg17.checkpoint));
  assert.equal(JSON.stringify(pg17).includes("Mock authentication nonce"), false);
});

void test("control parsing rejects duplicate, missing, ambiguous and unsupported shutdown facts", () => {
  const valid = controlOutput("control");

  assert.throws(
    () => parseQuietControlData(valid + "Latest checkpoint's oldestXID: 3\n", "control"),
    /QUIET_CONTROL_OUTPUT_DUPLICATE/u,
  );
  assert.throws(
    () =>
      parseQuietControlData(
        valid.replace(/^Latest checkpoint's oldestMulti's DB:.*\n/mu, ""),
        "control",
      ),
    /QUIET_CONTROL_OUTPUT_REQUIRED_FIELD/u,
  );
  assert.throws(
    () =>
      parseQuietControlData(
        valid.replace("Database cluster state:", "Database cluster state"),
        "control",
      ),
    /QUIET_CONTROL_OUTPUT_LINE/u,
  );
  assert.throws(
    () => parseQuietControlData(valid + String.fromCharCode(0), "control"),
    /QUIET_CONTROL_OUTPUT_ENCODING/u,
  );
  assert.throws(() =>
    parseQuietControlData("x".repeat(quietAuditLimits.outputBytes + 1), "control"),
  );
  assert.throws(() => parseQuietControlData(null, "control"));
  assert.throws(
    () => parseQuietControlData(controlOutput("control"), "pg18"),
    /QUIET_CONTROL_VERSION_MISMATCH/u,
  );

  const variants: readonly Readonly<Record<string, string>>[] = [
    { "Database cluster state": "in production" },
    { "Database cluster state": "shut down in recovery" },
    { "Database block size": "4096" },
    { "WAL block size": "4096" },
    { "Bytes per WAL segment": "33554432" },
    { "Catalog version number": "202506291" },
    { "Latest checkpoint's NextXID": "1:1713147" },
    { "Latest checkpoint's oldestXID's DB": "0" },
    { "Latest checkpoint's oldestMultiXid": "0" },
    { "Database system identifier": "18446744073709551616" },
  ];

  for (const overrides of variants) {
    assert.throws(() => parseQuietControlData(controlOutput("control", overrides), "control"));
  }
});

void test("control decimal fields accept uint32 endpoints and reject coercion or overflow", () => {
  const maximum = parseQuietControlData(
    controlOutput("control", {
      "Latest checkpoint's NextXID": `0:${uint32Maximum}`,
      "Latest checkpoint's NextMultiXactId": String(uint32Maximum),
      "Latest checkpoint's NextMultiOffset": String(uint32Maximum),
    }),
    "control",
  );

  assert.equal(maximum.checkpoint.nextXid, uint32Maximum);
  assert.equal(maximum.checkpoint.nextMultixact, uint32Maximum);
  assert.equal(maximum.checkpoint.nextOffset, uint32Maximum);

  for (const invalid of ["4294967296", "-1", "+1", "01", "1.5", "1e3", "NaN"]) {
    assert.throws(() =>
      parseQuietControlData(
        controlOutput("control", { "Latest checkpoint's NextMultiXactId": invalid }),
        "control",
      ),
    );
  }
});

void test("ELF byte order comes from qualified 64-bit image headers rather than the host", () => {
  assert.equal(parseQuietElf(elf("amd64"), "amd64").byteOrder, "little");
  assert.equal(parseQuietElf(elf("arm64"), "arm64").machine, 183);
  assert.equal(parseQuietElf(elf("arm64", "big"), "arm64").byteOrder, "big");
  assert.throws(() => parseQuietElf(elf("arm64"), "amd64"), /QUIET_ELF_IMAGE_ARCHITECTURE/u);
  assert.throws(() => parseQuietElf(elf("amd64", "big"), "amd64"), /QUIET_ELF_AMD64_BYTE_ORDER/u);
  assert.throws(() => parseQuietElf(Buffer.alloc(19), "arm64"), /QUIET_ELF_HEADER_BOUND/u);
  assert.throws(
    () => parseQuietElf(Buffer.alloc(quietAuditLimits.outputBytes + 1), "arm64"),
    /QUIET_ELF_HEADER_BOUND/u,
  );
  assert.throws(() => parseQuietElf("ELF", "arm64"), /QUIET_ELF_BYTES_REQUIRED/u);

  for (const [offset, value] of [
    [0, 0],
    [4, 1],
    [5, 0],
    [6, 2],
    [7, 9],
    [16, 1],
    [18, 40],
  ]) {
    assert.ok(offset !== undefined && value !== undefined);
    const corrupted = elf("arm64");

    corrupted[offset] = value;
    assert.throws(() => parseQuietElf(corrupted, "arm64"));
  }
});

void test("frozen quiet-group budgets reserve independent XID, MXID and member headroom for both targets", () => {
  assert.deepEqual(quietAuditAllocationBudgets, {
    control: { xids: 354, multixacts: 13572360, members: 488604961 },
    pg18: { xids: 333, multixacts: 12011976, members: 432431137 },
  });
  const control = proveQuietHeadroom(
    onlineFacts(),
    parseQuietControlData(controlOutput("control"), "control"),
    1,
    quietAuditAllocationBudgets.control,
  );
  const pg18 = proveQuietHeadroom(
    onlineFacts("pg18"),
    parseQuietControlData(controlOutput("pg18"), "pg18"),
    1,
    quietAuditAllocationBudgets.pg18,
  );

  assert.deepEqual(
    {
      xidAge: control.maximumXidAge,
      mxidAge: control.maximumMultixactAge,
      members: control.usedMembers,
      xidRemaining: control.remainingXids,
      mxidRemaining: control.remainingMultixacts,
      membersRemaining: control.remainingMembers,
    },
    {
      xidAge: 1713144,
      mxidAge: 307122,
      members: 624368,
      xidRemaining: 198286502,
      mxidRemaining: 386120518,
      membersRemaining: 1658254318,
    },
  );
  assert.deepEqual(
    {
      xidAge: pg18.maximumXidAge,
      mxidAge: pg18.maximumMultixactAge,
      members: pg18.usedMembers,
      xidRemaining: pg18.remainingXids,
      mxidRemaining: pg18.remainingMultixacts,
      membersRemaining: pg18.remainingMembers,
    },
    {
      xidAge: 1569,
      mxidAge: 28,
      members: 58,
      xidRemaining: 199998098,
      mxidRemaining: 387987996,
      membersRemaining: 1715052452,
    },
  );
  assert.ok(Object.isFrozen(control) && Object.isFrozen(control.budget));
});

void test("old template and global checkpoint minima cannot be replaced by younger database estimates", () => {
  const original = onlineFacts();
  const control = parseQuietControlData(controlOutput("control"), "control");
  const younger = original.databases.map((database) => ({
    ...database,
    frozenXid: 1000,
    minimumMultixact: 100,
  }));
  const templateOld = younger.map((database) =>
    database.name === "template0" ? { ...database, frozenXid: 3, minimumMultixact: 1 } : database,
  );
  const optimisticCheckpoint = { ...original.checkpoint, oldestXid: 1000, oldestMultixact: 100 };
  const optimisticControl = { ...control, checkpoint: optimisticCheckpoint };
  const budget = quietAuditAllocationBudgets.control;
  const templateProof = proveQuietHeadroom(
    { ...original, databases: templateOld, checkpoint: optimisticCheckpoint },
    optimisticControl,
    1,
    budget,
  );

  assert.equal(templateProof.maximumXidAge, 1713144);
  assert.equal(templateProof.maximumMultixactAge, 307122);
  const onlineGlobal = proveQuietHeadroom(
    { ...original, databases: younger },
    optimisticControl,
    1,
    budget,
  );
  const offlineGlobal = proveQuietHeadroom(
    { ...original, databases: younger, checkpoint: optimisticCheckpoint },
    control,
    1,
    budget,
  );

  assert.equal(onlineGlobal.maximumXidAge, 1713144);
  assert.equal(onlineGlobal.maximumMultixactAge, 307122);
  assert.equal(offlineGlobal.maximumXidAge, 1713144);
  assert.equal(offlineGlobal.maximumMultixactAge, 307122);
});

void test("equality at any forced-autovacuum safety margin refuses while one remaining unit is explicit", () => {
  const original = onlineFacts();
  const control = parseQuietControlData(controlOutput("control"), "control");
  const budget = quietAuditAllocationBudgets.control;
  const xidEquality = control.checkpoint.nextXid - 3 + budget.xids;
  const mxidEquality = control.checkpoint.nextMultixact - 1 + budget.multixacts;

  assert.throws(
    () => proveQuietHeadroom({ ...original, xidFreezeMaxAge: xidEquality }, control, 1, budget),
    /QUIET_XID_HEADROOM_INSUFFICIENT/u,
  );
  assert.equal(
    proveQuietHeadroom({ ...original, xidFreezeMaxAge: xidEquality + 1 }, control, 1, budget)
      .remainingXids,
    1,
  );
  assert.throws(
    () =>
      proveQuietHeadroom({ ...original, multixactFreezeMaxAge: mxidEquality }, control, 1, budget),
    /QUIET_MULTIXACT_HEADROOM_INSUFFICIENT/u,
  );
  assert.equal(
    proveQuietHeadroom({ ...original, multixactFreezeMaxAge: mxidEquality + 1 }, control, 1, budget)
      .remainingMultixacts,
    1,
  );
  const memberEquality = memberSafetyThreshold - budget.members + 1;
  const exhausted = {
    ...control,
    checkpoint: { ...control.checkpoint, nextOffset: memberEquality },
  };
  const oneMemberRemaining = {
    ...control,
    checkpoint: { ...control.checkpoint, nextOffset: memberEquality - 1 },
  };

  assert.throws(
    () => proveQuietHeadroom(original, exhausted, 1, budget),
    /QUIET_MEMBER_HEADROOM_INSUFFICIENT/u,
  );
  assert.equal(proveQuietHeadroom(original, oneMemberRemaining, 1, budget).remainingMembers, 1);
});

void test("every frozen allocation term is a minimum reserve and parsed budgets are copy-safe", () => {
  const original = onlineFacts();
  const control = parseQuietControlData(controlOutput("control"), "control");
  const minimum = quietAuditAllocationBudgets.control;

  for (const key of ["xids", "multixacts", "members"] as const) {
    assert.throws(
      () => proveQuietHeadroom(original, control, 1, { ...minimum, [key]: minimum[key] - 1 }),
      /QUIET_ALLOCATION_CERTIFICATE_WEAKENED/u,
    );
  }

  const input = { ...minimum };
  const proof = proveQuietHeadroom(original, control, 1, input);

  input.members++;
  assert.equal(proof.budget.members, 488604961);
  assert.throws(() => proveQuietHeadroom(original, control, 1, { ...minimum, members: 0 }));
  assert.throws(() =>
    proveQuietHeadroom(original, control, 1, { ...minimum, xids: memberSafetyThreshold }),
  );
  const unknownBudget = { ...minimum, extra: true };

  assert.throws(() => proveQuietHeadroom(original, control, 1, unknownBudget));
});

void test("counter reversal, uint32 wrap and unknown global database identities fail closed", () => {
  const original = onlineFacts();
  const control = parseQuietControlData(controlOutput("control"), "control");
  const budget = quietAuditAllocationBudgets.control;
  const invalid: readonly {
    readonly checkpoint: QuietControlData["checkpoint"];
    readonly code: RegExp;
  }[] = [
    {
      checkpoint: { ...control.checkpoint, nextXid: control.checkpoint.nextXid - 1 },
      code: /QUIET_XID_COUNTER_REVERSED/u,
    },
    {
      checkpoint: { ...control.checkpoint, nextMultixact: control.checkpoint.nextMultixact - 1 },
      code: /QUIET_MULTIXACT_COUNTER_REVERSED/u,
    },
    {
      checkpoint: { ...control.checkpoint, nextOffset: control.checkpoint.nextOffset - 1 },
      code: /QUIET_MEMBER_COUNTER_REVERSED/u,
    },
    {
      checkpoint: { ...control.checkpoint, nextXid: uint32Maximum },
      code: /QUIET_XID_WRAP_BUDGET/u,
    },
    {
      checkpoint: { ...control.checkpoint, nextMultixact: uint32Maximum },
      code: /QUIET_MULTIXACT_WRAP_BUDGET/u,
    },
    {
      checkpoint: { ...control.checkpoint, nextOffset: uint32Maximum },
      code: /QUIET_MEMBER_WRAP_BUDGET/u,
    },
    {
      checkpoint: { ...control.checkpoint, oldestXidDatabase: 99999 },
      code: /QUIET_OLDEST_XID_DATABASE_UNKNOWN/u,
    },
    {
      checkpoint: { ...control.checkpoint, oldestMultixactDatabase: 99999 },
      code: /QUIET_OLDEST_MULTIXACT_DATABASE_UNKNOWN/u,
    },
    {
      checkpoint: { ...control.checkpoint, oldestXid: control.checkpoint.nextXid + 1 },
      code: /QUIET_GLOBAL_XID_ORDER_INVALID/u,
    },
    {
      checkpoint: { ...control.checkpoint, oldestMultixact: control.checkpoint.nextMultixact + 1 },
      code: /QUIET_GLOBAL_MULTIXACT_ORDER_INVALID/u,
    },
  ];

  for (const entry of invalid) {
    assert.throws(
      () => proveQuietHeadroom(original, { ...control, checkpoint: entry.checkpoint }, 1, budget),
      entry.code,
    );
  }

  assert.throws(() => proveQuietHeadroom(original, control, 0, budget));
  assert.throws(
    () => proveQuietHeadroom(original, control, control.checkpoint.nextOffset + 1, budget),
    /QUIET_MEMBER_WRAP_UNSUPPORTED/u,
  );
});

void test("strict snapshots reject missing, duplicate, unknown and restoration-only eligibility", () => {
  const original = onlineFacts();
  const control = parseQuietControlData(controlOutput("control"), "control");
  const budget = quietAuditAllocationBudgets.control;
  const duplicate = original.databases[0];

  assert.ok(duplicate);
  assert.equal(
    quietOnlineFactsSchema.safeParse({ ...original, databases: original.databases.slice(1) })
      .success,
    false,
  );
  assert.equal(
    quietOnlineFactsSchema.safeParse({ ...original, databases: [...original.databases, duplicate] })
      .success,
    false,
  );
  const oversized = Array.from({ length: 65 }, (_, index) => ({
    ...duplicate,
    oid: index + 1,
    name: `database-${index}`,
  }));

  assert.equal(
    quietOnlineFactsSchema.safeParse({ ...original, databases: oversized }).success,
    false,
  );
  assert.equal(
    quietOnlineFactsSchema.safeParse({ ...original, secret: "never-public" }).success,
    false,
  );
  assert.equal(
    quietOnlineFactsSchema.safeParse({
      ...original,
      checkpoint: { ...original.checkpoint, nextOffset: Number.NaN },
    }).success,
    false,
  );
  assert.equal(quietControlDataSchema.safeParse({ ...control, unexpected: true }).success, false);
  assert.throws(
    () =>
      proveQuietHeadroom(
        { ...original, scope: "restoration_only", restorationMode: "emergency" },
        control,
        1,
        budget,
      ),
    /QUIET_ELIGIBILITY_REQUIRED/u,
  );
  assert.throws(
    () =>
      proveQuietHeadroom(
        { ...original, ownership: { ...original.ownership, operations: null } },
        control,
        1,
        budget,
      ),
    /QUIET_HEADROOM_OWNERSHIP_UNSETTLED/u,
  );
  assert.throws(
    () => proveQuietHeadroom({ ...original, mutexOwned: false }, control, 1, budget),
    /QUIET_HEADROOM_MUTEX_REQUIRED/u,
  );
  assert.throws(
    () => proveQuietHeadroom({ ...original, preparedTransactions: 1 }, control, 1, budget),
    /QUIET_HEADROOM_PREPARED_TRANSACTIONS/u,
  );
});

void test("offline readers use the fixed four-byte SLRU port and qualified ELF byte order on both targets", async () => {
  for (const profile of ["control", "pg18"] as const) {
    for (const byteOrder of ["little", "big"] as const) {
      const fixture = offlineFixture(profile, byteOrder);
      const proof = await offlineProof(fixture);

      assert.deepEqual(fixture.docker.reads, [
        { relativePath: "pg_multixact/offsets/0000", offset: 4, length: 4 },
      ]);
      assert.equal(proof.headroom.oldestOffset, 1);
      assert.equal(proof.elf.byteOrder, byteOrder);
      assert.equal(proof.runId, runId);
      assert.equal(proof.sourceSha256, sourceSha256);
      assert.equal(proof.profile, profile);
      assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.original.databases));
      assert.equal(fixture.evidence.length, 1);
      assert.equal(fixture.evidence[0]?.stage, "offline_headroom_confirmed");
      assert.equal(
        JSON.stringify(fixture.evidence).includes("Original owned configuration"),
        false,
      );
      assert.deepEqual(quietOfflineHeadroomProofSchema.parse(proof), proof);
    }
  }
});

void test("SLRU addressing crosses page and segment boundaries without reading adjacent bytes", async () => {
  for (const entry of [
    {
      oldest: 2048,
      nextMultixact: 100000,
      nextOffset: 200001,
      size: 16384,
      path: "0000",
      position: 8192,
    },
    {
      oldest: 65535,
      nextMultixact: 100000,
      nextOffset: 200001,
      size: 262144,
      path: "0000",
      position: 262140,
    },
    {
      oldest: 65536,
      nextMultixact: 100000,
      nextOffset: 200001,
      size: 8192,
      path: "0001",
      position: 0,
    },
    {
      oldest: 655360,
      nextMultixact: 700000,
      nextOffset: 1400001,
      size: 8192,
      path: "000A",
      position: 0,
    },
  ]) {
    const fixture = offlineFixture();
    const checkpoint = {
      ...fixture.original.checkpoint,
      oldestMultixact: entry.oldest,
      nextMultixact: entry.nextMultixact,
      nextOffset: entry.nextOffset,
    };
    const original = quietOnlineFactsSchema.parse({
      ...fixture.original,
      checkpoint,
      databases: fixture.original.databases.map((database) => ({
        ...database,
        minimumMultixact: entry.oldest,
      })),
    });

    fixture.docker.controlData = controlOutput("control", {
      "Latest checkpoint's oldestMultiXid": String(entry.oldest),
      "Latest checkpoint's NextMultiXactId": String(entry.nextMultixact),
      "Latest checkpoint's NextMultiOffset": String(entry.nextOffset),
    });
    fixture.docker.fileStat = { ...fixture.docker.fileStat, size: entry.size };
    fixture.docker.bytes.writeUInt32LE(entry.oldest * 2 - 1);
    const proof = await offlineProof(fixture, original);

    assert.equal(proof.headroom.oldestOffset, entry.oldest * 2 - 1);
    assert.deepEqual(fixture.docker.reads, [
      { relativePath: `pg_multixact/offsets/${entry.path}`, offset: entry.position, length: 4 },
    ]);
  }
});

void test("a missing, short or foreign SLRU file refuses before any byte read or proof publication", async () => {
  const invalid: readonly Partial<QuietAuditFileStat>[] = [
    { size: 8191 },
    { size: 8193 },
    { size: 270336 },
    { regular: false },
    { symbolicLink: true },
    { uid: 998 },
    { gid: 998 },
    { mode: 0o666 },
  ];

  for (const stat of invalid) {
    const fixture = offlineFixture();

    fixture.docker.fileStat = { ...fixture.docker.fileStat, ...stat };
    await assert.rejects(offlineProof(fixture));
    assert.deepEqual(fixture.docker.reads, []);
    assert.deepEqual(fixture.evidence, []);
  }

  const missing = offlineFixture();
  const failure = new Error("TEST_OFFSET_FILE_MISSING");

  missing.docker.statFailure = failure;
  await assert.rejects(offlineProof(missing), (error: unknown) => error === failure);
  assert.deepEqual(missing.docker.reads, []);
  assert.deepEqual(missing.evidence, []);
});

void test("a complete containing page is required even when the selected four-byte slot would fit", async () => {
  const fixture = offlineFixture();
  const checkpoint = { ...fixture.original.checkpoint, oldestMultixact: 2048 };
  const original = quietOnlineFactsSchema.parse({
    ...fixture.original,
    checkpoint,
    databases: fixture.original.databases.map((database) => ({
      ...database,
      minimumMultixact: 2048,
    })),
  });

  fixture.docker.controlData = controlOutput("control", {
    "Latest checkpoint's oldestMultiXid": "2048",
  });
  fixture.docker.fileStat = { ...fixture.docker.fileStat, size: 8196 };
  fixture.docker.bytes.writeUInt32LE(4095);
  await assert.rejects(offlineProof(fixture, original), /QUIET_OFFSET_FILE_LAYOUT/u);
  assert.deepEqual(fixture.docker.reads, []);
  assert.deepEqual(fixture.evidence, []);
});

void test("short, excess, zero and reversed member-offset replies never publish partial headroom", async () => {
  for (const bytes of [
    Buffer.alloc(3),
    Buffer.alloc(5),
    Buffer.alloc(4),
    Buffer.from([255, 255, 255, 255]),
  ]) {
    const fixture = offlineFixture();

    fixture.docker.bytes = bytes;
    await assert.rejects(offlineProof(fixture));
    assert.equal(fixture.docker.reads.length, 1);
    assert.deepEqual(fixture.evidence, []);
  }

  const failure = new Error("TEST_OFFSET_READ_FAILED");
  const fixture = offlineFixture();

  fixture.docker.readFailure = failure;
  await assert.rejects(offlineProof(fixture), (error: unknown) => error === failure);
  assert.deepEqual(fixture.evidence, []);
});

void test("lost file custody, changed target state and helper drift prevent later reads or publication", async () => {
  const lost = offlineFixture();

  lost.custodyState.failWhen = () => lost.docker.calls.includes("statFile");
  await assert.rejects(offlineProof(lost), (error: unknown) => error === lost.custodyFailure);
  assert.deepEqual(lost.docker.reads, []);
  assert.deepEqual(lost.evidence, []);
  const running = offlineFixture();

  running.docker.targetStateAt = () =>
    running.docker.calls.includes("statFile")
      ? { ...running.docker.state, running: true, pid: 42 }
      : running.docker.state;
  await assert.rejects(offlineProof(running), /QUIET_OFFLINE_SERVER_RUNNING/u);
  assert.deepEqual(running.docker.reads, []);
  assert.deepEqual(running.evidence, []);
  const helper = offlineFixture();

  helper.docker.helperFailureWhen = () => helper.docker.calls.includes("statFile");
  await assert.rejects(offlineProof(helper), /TEST_HELPER_CUSTODY_LOST/u);
  assert.deepEqual(helper.docker.reads, []);
  assert.deepEqual(helper.evidence, []);
  const finalBoundary = offlineFixture();

  finalBoundary.custodyState.failWhen = () => finalBoundary.docker.reads.length > 0;
  await assert.rejects(
    offlineProof(finalBoundary),
    (error: unknown) => error === finalBoundary.custodyFailure,
  );
  assert.equal(finalBoundary.docker.reads.length, 1);
  assert.deepEqual(finalBoundary.evidence, []);
});

void test("cross-profile facts and a configuration helper refuse before any offline inspection", async () => {
  const wrongProfile = offlineFixture();

  await assert.rejects(
    offlineProof(wrongProfile, onlineFacts("pg18")),
    /QUIET_OFFLINE_PROFILE_CHANGED/u,
  );
  assert.deepEqual(wrongProfile.docker.calls, []);
  const wrongHelper = offlineFixture();

  await assert.rejects(
    inspectQuietOfflineHeadroom(
      wrongHelper.target,
      { ...wrongHelper.helper, mode: "configuration" },
      wrongHelper.docker,
      wrongHelper.original,
      wrongHelper.custody,
    ),
    /QUIET_OFFLINE_INSPECTION_HELPER_REQUIRED/u,
  );
  assert.deepEqual(wrongHelper.docker.calls, []);
});

void test("restart conditions permit quiet OFF and the two pinned ON pending settings for both targets", () => {
  for (const profile of ["control", "pg18"] as const) {
    const off = restorationQuiescence(profile);
    const on = restorationQuiescence(profile, "on");

    assert.equal(permitsQuietOnRestart(off), true);
    assert.equal(permitsQuietOnRestart(on), true);
    assert.deepEqual(
      on.pendingSettings.map((setting) => setting.name),
      ["max_connections", "shared_buffers"],
    );
    assert.equal(quietOnlineFactsSchema.safeParse(off).success, false);
    assert.equal(quietOnlineFactsSchema.safeParse(on).success, false);
  }
});

void test("ON without pending settings refuses a needless restart and OFF cannot carry pending settings", () => {
  const off = restorationQuiescence();
  const on = restorationQuiescence("control", "on");
  const alreadyRestored = { ...off, mode: "on" };
  const pendingOff = { ...on, mode: "off" };

  assert.equal(quietRestorationQuiescenceSchema.safeParse(alreadyRestored).success, true);
  assert.equal(quietRestorationQuiescenceSchema.safeParse(pendingOff).success, true);
  assert.equal(permitsQuietOnRestart(alreadyRestored), false);
  assert.equal(permitsQuietOnRestart(pendingOff), false);
});

void test("restart conditions require an owned mutex and known zero global client and transaction counts", () => {
  const facts = restorationQuiescence();

  for (const mutexOwned of [false, null, 1]) {
    assert.equal(permitsQuietOnRestart({ ...facts, mutexOwned }), false);
  }

  for (const key of ["otherClients", "otherTransactions", "preparedTransactions"] as const) {
    for (const value of [1, null]) {
      assert.equal(permitsQuietOnRestart({ ...facts, [key]: value }), false, key);
    }
  }
});

void test("every source and provider ownership counter must be positively known zero before restart", () => {
  const facts = restorationQuiescence("control", "on");

  for (const key of [
    "generations",
    "operations",
    "providerGenerations",
    "providerOperations",
  ] as const) {
    for (const value of [1, null]) {
      const charged = { ...facts, ownership: { ...facts.ownership, [key]: value } };

      assert.equal(quietRestorationQuiescenceSchema.safeParse(charged).success, true, key);
      assert.equal(permitsQuietOnRestart(charged), false, key);
    }
  }
});

void test("pending setting qualification rejects changes to GUC, value, unit and provenance", () => {
  const facts = restorationQuiescence("control", "on");
  const changes: readonly {
    readonly label: string;
    readonly index: number;
    readonly patch: Partial<QuietRestorationQuiescence["pendingSettings"][number]>;
  }[] = [
    { label: "unknown GUC", index: 0, patch: { name: "max_worker_processes" } },
    { label: "connection value", index: 0, patch: { setting: "65" } },
    { label: "connection unit", index: 0, patch: { unit: "connections" } },
    { label: "buffer value", index: 1, patch: { setting: "4097" } },
    { label: "buffer unit", index: 1, patch: { unit: "8KB" } },
    { label: "missing buffer unit", index: 1, patch: { unit: null } },
    { label: "context", index: 0, patch: { context: "sighup" } },
    { label: "source", index: 0, patch: { source: "configuration file" } },
    {
      label: "source file",
      index: 0,
      patch: { sourceFile: "/var/lib/postgresql/data/pqe-data/postgresql.auto.conf" },
    },
  ];

  for (const change of changes) {
    const changed = {
      ...facts,
      pendingSettings: facts.pendingSettings.map((setting, index) =>
        index === change.index ? { ...setting, ...change.patch } : setting,
      ),
    };

    assert.equal(quietRestorationQuiescenceSchema.safeParse(changed).success, true, change.label);
    assert.equal(permitsQuietOnRestart(changed), false, change.label);
  }
});

void test("pending descriptors reject duplicates, count overflow and contradictions with the pending flag", () => {
  const off = restorationQuiescence();
  const on = restorationQuiescence("control", "on");
  const first = on.pendingSettings[0];

  assert.ok(first !== undefined);
  const invalid = [
    { ...on, pendingSettings: [first, { ...first }] },
    {
      ...on,
      pendingSettings: [...on.pendingSettings, { ...first, name: "max_worker_processes" }],
    },
    { ...on, pendingRestart: false },
    { ...off, pendingRestart: true },
  ];

  for (const input of invalid) {
    assert.equal(quietRestorationQuiescenceSchema.safeParse(input).success, false);
    assert.equal(permitsQuietOnRestart(input), false);
  }
});

void test("restart observations reject wrong scopes, malformed identities and unknown keys at every boundary", () => {
  const facts = restorationQuiescence("control", "on");
  const malformed: readonly unknown[] = [
    undefined,
    null,
    false,
    1,
    "restoration_quiescence_only",
    [],
    {},
    onlineFacts(),
    { ...facts, scope: "quiet_eligibility" },
    { ...facts, profile: "pg17" },
    { ...facts, serverId: "not-a-uuid" },
    { ...facts, systemIdentifier: "0" },
    { ...facts, postmasterStartedAt: "not-an-instant" },
    { ...facts, configSha256: "b".repeat(63) },
    { ...facts, pendingRestart: "true" },
    { ...facts, secret: "never-public" },
    { ...facts, ownership: { ...facts.ownership, unknown: 0 } },
    {
      ...facts,
      pendingSettings: facts.pendingSettings.map((setting) => ({
        ...setting,
        secret: "never-public",
      })),
    },
  ];

  for (const input of malformed) {
    assert.equal(quietRestorationQuiescenceSchema.safeParse(input).success, false);
    assert.equal(permitsQuietOnRestart(input), false);
  }
});

void test("restart observations reject non-finite, negative and overflowing counters and descriptor fields", () => {
  const facts = restorationQuiescence("control", "on");

  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2147483648]) {
    for (const input of [
      { ...facts, otherClients: value },
      { ...facts, ownership: { ...facts.ownership, operations: value } },
    ]) {
      assert.equal(quietRestorationQuiescenceSchema.safeParse(input).success, false);
      assert.equal(permitsQuietOnRestart(input), false);
    }
  }

  for (const patch of [
    { name: "x".repeat(64) },
    { setting: "6".repeat(129) },
    { unit: "x".repeat(33) },
    { context: "x".repeat(33) },
    { source: "x".repeat(65) },
    { sourceFile: "/" + "x".repeat(512) },
  ]) {
    const input = {
      ...facts,
      pendingSettings: facts.pendingSettings.map((setting, index) =>
        index === 0 ? { ...setting, ...patch } : setting,
      ),
    };

    assert.equal(quietRestorationQuiescenceSchema.safeParse(input).success, false);
    assert.equal(permitsQuietOnRestart(input), false);
  }
});

void test("parsed restart observations copy and freeze ownership and pending descriptors", () => {
  const facts = restorationQuiescence("control", "on");
  const input = {
    ...facts,
    ownership: { ...facts.ownership },
    pendingSettings: facts.pendingSettings.map((setting) => ({ ...setting })),
  };
  const parsed = quietRestorationQuiescenceSchema.parse(input);
  const originalSetting = input.pendingSettings[0];
  const retainedSetting = parsed.pendingSettings[0];

  assert.ok(originalSetting !== undefined);
  assert.ok(retainedSetting !== undefined);
  originalSetting.setting = "65";
  input.ownership.operations = 1;

  assert.equal(parsed.ownership.operations, 0);
  assert.equal(retainedSetting.setting, "64");
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.ownership), true);
  assert.equal(Object.isFrozen(parsed.pendingSettings), true);
  assert.equal(Object.isFrozen(retainedSetting), true);
  assert.equal(Reflect.set(parsed, "mode", "off"), false);
  assert.equal(Reflect.set(parsed.ownership, "operations", 1), false);
  assert.equal(Reflect.set(parsed.pendingSettings, "length", 0), false);
  assert.equal(Reflect.set(retainedSetting, "setting", "65"), false);
  assert.equal(permitsQuietOnRestart(parsed), true);
});
