import assert from "node:assert/strict";
import test from "node:test";
import {
  referencePostgresResources,
  parsePostgresResources,
  readDockerPostgresResources,
  referencePostgresSettings,
  parsePostgresSettings,
  readDatabasePostgresSettings,
} from "../../scripts/qualification/postgres-resources.mjs";

const source = Object.freeze({
  NanoCpus: 1000000000,
  Memory: 536870912,
  MemorySwap: 1073741824,
  CpuPeriod: 0,
  CpuQuota: 0,
  CpuShares: 0,
  CpusetCpus: "",
  PidsLimit: null,
  ShmSize: 67108864,
});
const control = Object.freeze({ ...source, NanoCpus: 2000000000 });

void test("sparse control WAL requires both settings and preserves historical and source policies", () => {
  const previous = referencePostgresSettings(true, "fdatasync");
  const expected = { ...previous, walInitZero: "off", walRecycle: "off" };
  const selected = referencePostgresSettings(true, "fdatasync", "sparse");

  assert.deepEqual(selected, expected);
  assert.equal(Object.isFrozen(selected), true);
  assert.deepEqual(parsePostgresSettings(expected, true, "fdatasync", "sparse"), expected);
  assert.deepEqual(
    readDatabasePostgresSettings(
      { ...expected, serverId: "private-fixture" },
      true,
      "fdatasync",
      "sparse",
    ),
    expected,
  );
  assert.equal(referencePostgresSettings(false).walInitZero, "on");
  assert.equal(referencePostgresSettings(false).walRecycle, "on");
  assert.deepEqual(referencePostgresSettings(true, "fdatasync"), previous);

  for (const change of [
    { walInitZero: "on" },
    { walRecycle: "on" },
    { walInitZero: false },
    { walRecycle: false },
    { walInitZero: undefined },
    { walRecycle: undefined },
    { fsync: "off" },
    { fullPageWrites: "off" },
    { synchronousCommit: "off" },
    { walSyncMethod: "open_datasync" },
    { unknown: true },
  ]) {
    assert.throws(
      () => parsePostgresSettings({ ...expected, ...change }, true, "fdatasync", "sparse"),
      /PRO_PROFILE_DURABILITY_GUARD/u,
    );
  }

  for (const layout of [null, false, 1, "off", {}, ["sparse"]]) {
    assert.throws(
      () => referencePostgresSettings(true, "fdatasync", layout),
      /PRO_PROFILE_DURABILITY_GUARD/u,
    );
  }

  assert.throws(
    () => referencePostgresSettings(false, "open_datasync", "sparse"),
    /PRO_PROFILE_DURABILITY_GUARD/u,
  );
  assert.throws(
    () => referencePostgresSettings(true, "open_datasync", "sparse"),
    /PRO_PROFILE_DURABILITY_GUARD/u,
  );
  assert.throws(
    () => parsePostgresSettings(expected, true, "fdatasync"),
    /PRO_PROFILE_DURABILITY_GUARD/u,
  );
});

void test("buffered control WAL preserves every durability and resource bound", () => {
  const previous = referencePostgresSettings(true);
  const expected = { ...previous, walSyncMethod: "fdatasync" };
  const selected = referencePostgresSettings(true, "fdatasync");

  assert.deepEqual(selected, expected);
  assert.equal(Object.isFrozen(selected), true);
  assert.deepEqual(parsePostgresSettings(expected, true, "fdatasync"), expected);
  assert.deepEqual(
    readDatabasePostgresSettings({ ...expected, serverId: "private-fixture" }, true, "fdatasync"),
    expected,
  );
  assert.deepEqual(referencePostgresSettings(true), previous);
  assert.deepEqual(referencePostgresResources(true), control);

  for (const change of [
    { fsync: "off" },
    { fullPageWrites: "off" },
    { synchronousCommit: "off" },
    { walSyncMethod: "open_datasync" },
    { sharedBuffers: "128MB" },
    { walBuffers: "8MB" },
    { trackIoTiming: "off" },
    { trackWalIoTiming: "off" },
    { commitDelayUs: 1000 },
    { commitSiblings: 1 },
    { unknown: true },
  ]) {
    assert.throws(
      () => parsePostgresSettings({ ...expected, ...change }, true, "fdatasync"),
      /PRO_PROFILE_DURABILITY_GUARD/u,
    );
  }

  for (const key of Object.keys(expected)) {
    const incomplete = { ...expected };
    delete incomplete[key];

    assert.throws(
      () => parsePostgresSettings(incomplete, true, "fdatasync"),
      /PRO_PROFILE_DURABILITY_GUARD/u,
    );
  }
});

void test("control WAL selection rejects coercion, foreign methods and source overrides", () => {
  for (const method of [null, false, 1, "off", "fsync", "open_sync", {}, ["fdatasync"]]) {
    assert.throws(() => referencePostgresSettings(true, method), /PRO_PROFILE_DURABILITY_GUARD/u);
  }

  assert.throws(
    () => referencePostgresSettings(false, "fdatasync"),
    /PRO_PROFILE_DURABILITY_GUARD/u,
  );
});

for (const activeControl of [false, true]) {
  void test(`reference durability and sync method are strict with activeControl=${activeControl}`, () => {
    const expected = {
      fsync: "on",
      fullPageWrites: "on",
      synchronousCommit: "on",
      walSyncMethod: activeControl ? "open_datasync" : "fdatasync",
      walInitZero: "on",
      walRecycle: "on",
      sharedBuffers: "32MB",
      walBuffers: "1MB",
      trackIoTiming: activeControl ? "on" : "off",
      trackWalIoTiming: activeControl ? "on" : "off",
      commitDelayUs: 0,
      commitSiblings: 5,
    };
    assert.deepEqual(referencePostgresSettings(activeControl), expected);
    assert.equal(Object.isFrozen(referencePostgresSettings(activeControl)), true);
    assert.deepEqual(parsePostgresSettings(expected, activeControl), expected);
    assert.equal(Object.isFrozen(parsePostgresSettings(expected, activeControl)), true);
    const raw = { ...expected, database: "owned_control", privateContext: "private-fixture" };
    assert.deepEqual(readDatabasePostgresSettings(raw, activeControl), expected);
    assert.equal(
      JSON.stringify(readDatabasePostgresSettings(raw, activeControl)).includes("private-fixture"),
      false,
    );

    for (const change of [
      { fsync: "off" },
      { fullPageWrites: "off" },
      { synchronousCommit: "off" },
      { fsync: true },
      { walSyncMethod: activeControl ? "fdatasync" : "open_datasync" },
      { walSyncMethod: "open_sync" },
      { sharedBuffers: "128MB" },
      { sharedBuffers: 33554432 },
      { walBuffers: "8MB" },
      { walBuffers: 1048576 },
      { trackIoTiming: activeControl ? "off" : "on" },
      { trackWalIoTiming: activeControl ? "off" : "on" },
      { trackIoTiming: true },
      { trackWalIoTiming: 1 },
      { commitDelayUs: 1000 },
      { commitDelayUs: "1000" },
      { commitDelayUs: -1 },
      { commitDelayUs: 1000.5 },
      { commitSiblings: 1 },
      { commitSiblings: "1" },
      { commitSiblings: 0 },
      { unknown: true },
    ]) {
      assert.throws(
        () => parsePostgresSettings({ ...expected, ...change }, activeControl),
        /PRO_PROFILE_DURABILITY_GUARD/u,
      );
    }
    for (const key of Object.keys(expected)) {
      const incomplete = { ...expected };
      delete incomplete[key];
      assert.throws(
        () => parsePostgresSettings(incomplete, activeControl),
        /PRO_PROFILE_DURABILITY_GUARD/u,
      );
    }
  });
}

for (const [activeControl, expected] of [
  [false, source],
  [true, control],
]) {
  void test(`physical resource profile is immutable with activeControl=${activeControl}`, () => {
    const policy = referencePostgresResources(activeControl);
    assert.deepEqual(policy, expected);
    assert.equal(Object.isFrozen(policy), true);
    assert.throws(() => {
      policy.NanoCpus = 4000000000;
    });

    const input = { ...expected };
    const parsed = parsePostgresResources(input, activeControl);
    input.Memory = 1;

    assert.deepEqual(parsed, expected);
    assert.equal(Object.isFrozen(parsed), true);
  });

  void test(`physical resource drift fails closed with activeControl=${activeControl}`, () => {
    const variants = [
      { NanoCpus: 0 },
      { NanoCpus: 1500000000 },
      { NanoCpus: activeControl ? 1000000000 : 2000000000 },
      { NanoCpus: 4000000000 },
      { NanoCpus: "2000000000" },
      { NanoCpus: Number.NaN },
      { NanoCpus: Number.POSITIVE_INFINITY },
      { NanoCpus: expected.NanoCpus + 0.5 },
      { Memory: 805306368 },
      { MemorySwap: 0 },
      { CpuPeriod: 100000 },
      { CpuQuota: 50000 },
      { CpuShares: 1024 },
      { CpusetCpus: "0" },
      { PidsLimit: 4096 },
      { ShmSize: 134217728 },
    ];

    for (const change of variants) {
      assert.throws(
        () => parsePostgresResources({ ...expected, ...change }, activeControl),
        /PRO_PROFILE_RESOURCE_GUARD/u,
      );
    }

    for (const key of Object.keys(expected)) {
      const incomplete = { ...expected };
      delete incomplete[key];
      assert.throws(
        () => parsePostgresResources(incomplete, activeControl),
        /PRO_PROFILE_RESOURCE_GUARD/u,
      );
    }
  });
}

void test("physical resources reject missing, coerced or foreign frozen values", () => {
  for (const input of [undefined, null, [], 1, "control", { ...control, unreviewed: true }]) {
    assert.throws(() => parsePostgresResources(input, true), /PRO_PROFILE_RESOURCE_GUARD/u);
  }

  for (const selector of [undefined, null, 0, 1, "true", {}]) {
    assert.throws(() => referencePostgresResources(selector), /PRO_PROFILE_RESOURCE_GUARD/u);
  }
});

void test("Docker resource projection strips unrelated configuration without weakening pins", () => {
  const host = {
    ...control,
    PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "59032" }] },
    Binds: ["synthetic-private-path"],
  };
  const projected = readDockerPostgresResources(host, true);

  assert.deepEqual(projected, control);
  assert.equal(Object.isFrozen(projected), true);
  assert.equal(JSON.stringify(projected).includes("synthetic-private"), false);
  assert.throws(() => parsePostgresResources(host, true), /PRO_PROFILE_RESOURCE_GUARD/u);
  assert.throws(
    () => readDockerPostgresResources({ ...host, CpuQuota: 100000 }, true),
    /PRO_PROFILE_RESOURCE_GUARD/u,
  );
});
