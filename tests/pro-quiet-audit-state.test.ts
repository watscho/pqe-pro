import { activeQualification } from "./pro/active-qualification.ts";
import assert from "node:assert/strict";
import {
  chmod,
  link,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  quietAuditLimits,
  type QuietAuditFile,
  type QuietAuditHelper,
  type QuietAuditTarget,
} from "./pro/quiet-audit-contracts.ts";
import { quietAuditDecodeFile, quietAuditOffConfig } from "./pro/quiet-audit-docker-files.ts";
import {
  decodeQuietAuditFile,
  decodeQuietAuditTarget,
  encodeQuietAuditFile,
  encodeQuietAuditTarget,
  ownedQuietOffFile,
  quietAuditArmedReceiptSchema,
  quietAuditHash,
  quietAuditOperatorSchema,
  quietAuditStateSchema,
  readQuietPrivateJson,
  recordQuietHelperExit,
  writeQuietPrivateJson,
} from "./pro/quiet-audit-state.ts";

const runId = "11111111-1111-4111-8111-111111111111";
const otherRunId = "22222222-2222-4222-8222-222222222222";
const digest = "a".repeat(64);

function configuration(bytes = Buffer.from("# Original: café\r\n")): QuietAuditFile {
  return {
    bytes,
    sha256: quietAuditHash(bytes),
    size: bytes.length,
    uid: 999,
    gid: 999,
    mode: 0o600,
  };
}

function target(profile: "control" | "pg18"): QuietAuditTarget {
  return {
    profile,
    qualificationSet: activeQualification.qualificationSet,
    serverId:
      profile === "control" ? activeQualification.ids.control : activeQualification.ids.pg18,
    containerId: (profile === "control" ? "1" : "2").repeat(64),
    daemonId: "test-daemon",
    imageId: `sha256:${digest}`,
    imageDigest: `postgres@sha256:${digest}`,
    architecture: "arm64",
    volumeName: `test-${profile}`,
    volumeMount: "/var/lib/postgresql",
    pgData: "/var/lib/postgresql/pqe-data",
    dataRelativePath: "pqe-data",
    configPath: "/var/lib/postgresql/pqe-data/postgresql.auto.conf",
    postmasterStartedAt: "2026-10-30T00:00:00Z",
    processStartedAt: "2026-10-30T00:00:00Z",
    settingsSha256: digest,
    storageSha256: digest,
    containerSha256: digest,
    postgresElf: Buffer.alloc(64),
    originalConfig: configuration(),
  };
}

function helper(value = target("control")): QuietAuditHelper {
  return {
    profile: value.profile,
    containerId: "3".repeat(64),
    daemonId: value.daemonId,
    imageId: value.imageId,
    runId,
    targetContainerId: value.containerId,
    volumeName: value.volumeName,
    mode: "configuration",
  };
}

function state() {
  const targets = [target("control"), target("pg18")];

  return quietAuditStateSchema.parse({
    version: 1,
    runId,
    ownerPid: 123,
    sourceSha256: digest,
    phase: "quiet",
    targets: targets.map(encodeQuietAuditTarget),
    offConfigs: targets.map((value) => ({
      profile: value.profile,
      file: encodeQuietAuditFile(ownedQuietOffFile(value, runId)),
    })),
    helpers: [],
    onlineFacts: targets.map((value) => ({ profile: value.profile, value: {} })),
    observations: 0,
    restorationConfirmed: false,
    restorationReceipt: null,
  });
}

async function temporaryDirectory(context: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-quiet-state-")));
  context.after(() => rm(directory, { recursive: true, force: true }));

  return directory;
}

void test("quiet state rejects unknown keys and duplicate physical-profile records", () => {
  assert.throws(() => quietAuditStateSchema.parse({ ...state(), password: "not-a-real-secret" }));

  for (const key of ["targets", "offConfigs", "onlineFacts"] as const) {
    const candidate = state();
    const first = candidate[key][0];
    assert.ok(first);
    assert.throws(
      () => quietAuditStateSchema.parse({ ...candidate, [key]: [first, structuredClone(first)] }),
      /QUIET_AUDIT_DUPLICATE_PROFILE/u,
    );
  }
});

void test("helper ownership validates the whole batch before accepting identities", () => {
  for (const mutation of [
    { runId: otherRunId },
    { targetContainerId: "9".repeat(64) },
    { volumeName: "foreign-volume" },
    { daemonId: "foreign-daemon" },
    { imageId: `sha256:${"b".repeat(64)}` },
  ]) {
    const candidate = state();
    candidate.helpers.push({ ...helper(), ...mutation });
    assert.throws(() => quietAuditStateSchema.parse(candidate), /QUIET_AUDIT_HELPER_BINDING/u);
  }

  const duplicate = state();
  duplicate.helpers.push(helper(), helper());
  assert.throws(() => quietAuditStateSchema.parse(duplicate), /QUIET_AUDIT_HELPER_BINDING/u);
});

void test("an owner cannot register itself as its independent watchdog", () => {
  assert.throws(
    () =>
      quietAuditOperatorSchema.parse({
        version: 1,
        qualificationSet: activeQualification.qualificationSet,
        runId,
        ownerPid: 123,
        ownerStartedAt: "recorded-start",
        watchdogPid: 123,
        watchdogStartedAt: "recorded-start",
        watchdogSha256: digest,
        sourceSha256: digest,
        directory: "/private/tmp/unused-fixture",
      }),
    /QUIET_AUDIT_WATCHDOG_MUST_BE_INDEPENDENT/u,
  );
});

void test("watchdog acknowledgment cannot enlarge the frozen quiet or restoration bounds", () => {
  const receipt = {
    version: 1,
    runId,
    ownerPid: 123,
    watchdogPid: 124,
    maximumQuietMs: quietAuditLimits.totalQuietMs,
    restorationReserveMs: quietAuditLimits.restoreMs,
    sourceSha256: digest,
  };
  assert.deepEqual(quietAuditArmedReceiptSchema.parse(receipt), receipt);
  assert.throws(() =>
    quietAuditArmedReceiptSchema.parse({ ...receipt, maximumQuietMs: receipt.maximumQuietMs + 1 }),
  );
  assert.throws(() => quietAuditArmedReceiptSchema.parse({ ...receipt, restorationReserveMs: 0 }));
});

void test("quiet custody records preserve absent scope and accept only the two fixed bootstrap contracts", () => {
  const records = [
    {
      schema: quietAuditStateSchema,
      value: state(),
    },
    {
      schema: quietAuditOperatorSchema,
      value: {
        version: 1,
        qualificationSet: activeQualification.qualificationSet,
        runId,
        ownerPid: 123,
        ownerStartedAt: "recorded-owner-start",
        watchdogPid: 124,
        watchdogStartedAt: "recorded-watchdog-start",
        watchdogSha256: digest,
        sourceSha256: digest,
        directory: "/private/tmp/unused-fixture",
      },
    },
    {
      schema: quietAuditArmedReceiptSchema,
      value: {
        version: 1,
        runId,
        ownerPid: 123,
        watchdogPid: 124,
        maximumQuietMs: quietAuditLimits.totalQuietMs,
        restorationReserveMs: quietAuditLimits.restoreMs,
        sourceSha256: digest,
      },
    },
  ];

  for (const record of records) {
    assert.equal(Object.hasOwn(record.schema.parse(record.value), "bootstrapContract"), false);

    for (const bootstrapContract of ["operations_v8", "registered_session_borrow_v2"]) {
      const scoped = { ...record.value, bootstrapContract };

      assert.deepEqual(record.schema.parse(scoped), scoped);
    }

    for (const bootstrapContract of [
      null,
      "operations_v7",
      "control-v6-native",
      {},
      ["operations_v8"],
    ]) {
      assert.throws(() => record.schema.parse({ ...record.value, bootstrapContract }));
    }
  }
});

void test("both owners derive one byte-identical OFF delta without changing the original bytes or metadata", () => {
  const original = configuration();
  const before = Buffer.from(original.bytes);
  const value = { ...target("control"), originalConfig: original };
  const off = ownedQuietOffFile(value, runId);

  assert.deepEqual(off, quietAuditOffConfig(original, runId));
  assert.deepEqual(off.bytes.subarray(0, before.length), before);
  assert.deepEqual(original.bytes, before);
  assert.equal(off.uid, original.uid);
  assert.equal(off.gid, original.gid);
  assert.equal(off.mode, original.mode);
  assert.notEqual(off.sha256, original.sha256);
  assert.match(off.bytes.subarray(before.length).toString("utf8"), /autovacuum = 'off'\n$/u);
});

void test("the OFF delta refuses an oversized final file instead of truncating the original", () => {
  const original = configuration(Buffer.alloc(quietAuditLimits.configBytes, 32));
  const value = { ...target("control"), originalConfig: original };

  assert.throws(() => ownedQuietOffFile(value, runId), /QUIET_AUDIT_CONFIG_BOUND/u);
  assert.throws(() => quietAuditOffConfig(original, runId), /QUIET_AUDIT_OFF_CONFIG_LIMIT/u);
  assert.equal(original.size, quietAuditLimits.configBytes);
});

void test("private file and target round trips expose only the runtime contract", () => {
  const original = configuration();
  const decoded = decodeQuietAuditFile(encodeQuietAuditFile(original));

  assert.deepEqual(decoded, original);
  assert.equal(Object.hasOwn(decoded, "base64"), false);
  assert.deepEqual(
    decodeQuietAuditTarget(encodeQuietAuditTarget(target("control"))),
    target("control"),
  );
});

void test("serialized configuration refuses noncanonical base64, changed size and changed hash", () => {
  const encoded = encodeQuietAuditFile(configuration());

  for (const corruption of [
    { base64: `${encoded.base64}.` },
    { size: encoded.size + 1 },
    { sha256: "b".repeat(64) },
    { bytes: "untrusted-extra-key" },
  ]) {
    assert.throws(() => decodeQuietAuditFile({ ...encoded, ...corruption }));
  }
});

void test("the Docker file reply rejects symlinks, size races and unknown fields before publication", () => {
  const original = configuration();
  const reply = {
    stat: {
      size: original.size,
      uid: original.uid,
      gid: original.gid,
      mode: original.mode,
      regular: true,
      symbolicLink: false,
    },
    base64: original.bytes.toString("base64"),
  };
  assert.deepEqual(quietAuditDecodeFile(reply), original);
  assert.throws(() =>
    quietAuditDecodeFile({ ...reply, stat: { ...reply.stat, symbolicLink: true } }),
  );
  assert.throws(() => quietAuditDecodeFile({ ...reply, stat: { ...reply.stat, regular: false } }));
  assert.throws(() =>
    quietAuditDecodeFile({ ...reply, stat: { ...reply.stat, size: reply.stat.size + 1 } }),
  );
  assert.throws(() => quietAuditDecodeFile({ ...reply, expected: original.sha256 }));
});

void test("private JSON publication replaces atomically and keeps exact private permissions", async (context) => {
  const directory = await temporaryDirectory(context);
  const path = join(directory, "state.json");
  await writeQuietPrivateJson(path, { phase: "pinned" });
  const before = await stat(path);
  await writeQuietPrivateJson(path, { phase: "restored" }, true);
  const after = await stat(path);

  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.deepEqual(await readQuietPrivateJson(path), { phase: "restored" });
});

void test("private JSON refuses symlinks and multiply linked records", async (context) => {
  const directory = await temporaryDirectory(context);
  const original = join(directory, "original.json");
  const symbolic = join(directory, "symbolic.json");
  const hard = join(directory, "hard.json");
  await writeQuietPrivateJson(original, { safe: true });
  await symlink(original, symbolic);
  await assert.rejects(readQuietPrivateJson(symbolic));
  await link(original, hard);
  await assert.rejects(readQuietPrivateJson(hard));
});

void test("private JSON refuses broad permissions, oversized records and malformed JSON", async (context) => {
  const directory = await temporaryDirectory(context);
  const path = join(directory, "record.json");
  await writeQuietPrivateJson(path, { safe: true });
  await chmod(path, 0o644);
  await assert.rejects(readQuietPrivateJson(path));
  await chmod(path, 0o600);
  await assert.rejects(readQuietPrivateJson(path, 1), /QUIET_AUDIT_PRIVATE_BOUND/u);
  await writeFile(path, "{invalid");
  await assert.rejects(readQuietPrivateJson(path), SyntaxError);
});

void test("helper physical-exit evidence is idempotent and cannot be replaced by a conflicting receipt", async (context) => {
  const directory = await temporaryDirectory(context);
  const facts = {
    helper: helper(),
    state: {
      running: false,
      pid: 0,
      startedAt: "2026-10-30T00:00:00Z",
      finishedAt: "2026-10-30T00:00:01Z",
      exitCode: 137,
    },
  };
  await recordQuietHelperExit(directory, runId, facts);
  const path = join(directory, `helper-exit-${facts.helper.containerId}.json`);
  const original = await readFile(path);
  await recordQuietHelperExit(directory, runId, facts);

  await assert.rejects(
    recordQuietHelperExit(directory, runId, { ...facts, state: { ...facts.state, exitCode: 0 } }),
    /QUIET_AUDIT_HELPER_EXIT_RECEIPT_CHANGED/u,
  );
  await assert.rejects(recordQuietHelperExit(directory, otherRunId, facts));
  assert.deepEqual(await readFile(path), original);
});

void test("private JSON rejects linked ancestors and returns failures through its async port", async (context) => {
  const directory = await temporaryDirectory(context);
  const path = join(directory, "record.json");
  await writeQuietPrivateJson(path, { safe: "Unicode 🧭" });
  const alias = directory + "-alias";
  await symlink(directory, alias);
  context.after(() => rm(alias));
  await assert.rejects(
    readQuietPrivateJson(join(alias, "record.json")),
    /QUIET_AUDIT_PRIVATE_PATH/u,
  );

  for (const maximum of [0, -1, NaN, Infinity, 1024 * 1024 + 1, 1.5]) {
    let pending: Promise<unknown> | undefined;
    assert.doesNotThrow(() => {
      pending = readQuietPrivateJson(path, maximum);
    });
    assert.ok(pending);
    await assert.rejects(pending);
  }
});

void test("private JSON reads exact current bytes at the bound and never accepts a stale record", async (context) => {
  const directory = await temporaryDirectory(context);
  const path = join(directory, "record.json");
  await writeQuietPrivateJson(path, { state: "one" });
  const size = (await stat(path)).size;
  assert.deepEqual(await readQuietPrivateJson(path, size), { state: "one" });
  await writeFile(path, JSON.stringify({ state: "two" }) + "\n");
  assert.deepEqual(await readQuietPrivateJson(path, size), { state: "two" });
  await assert.rejects(readQuietPrivateJson(path, size - 1), /QUIET_AUDIT_PRIVATE_BOUND/u);
  await writeFile(path, "");
  await assert.rejects(readQuietPrivateJson(path, size), SyntaxError);
});
