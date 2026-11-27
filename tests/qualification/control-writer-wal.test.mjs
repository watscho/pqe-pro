import assert from "node:assert/strict";
import test from "node:test";
import {
  expectedControlWriterWalPolicy,
  parseControlWriterWalPolicy,
  verifyControlWriterWalPolicy,
  installControlWriterWalPolicy,
} from "../../scripts/qualification/control-writer-wal.mjs";

const current = "candidate-20261104-rc11";
const expected = expectedControlWriterWalPolicy(current);

test("the approved M5 set preserves the existing five-writer ON/ON policy", async () => {
  const selected = "candidate-20261112-m5-rc12";
  assert.deepEqual(expectedControlWriterWalPolicy(selected), expected);
  const ready = fixture(true);
  assert.deepEqual(await verifyControlWriterWalPolicy(ready.client, selected), expected);
  await installControlWriterWalPolicy(ready.client, selected);
  assert.equal(ready.mutations.length, 0);
  ready.rows[0].settings = ["wal_init_zero=off", "wal_recycle=off"];
  await assert.rejects(verifyControlWriterWalPolicy(ready.client, selected), /SETTINGS_DRIFT/u);
  assert.equal(ready.mutations.length, 0);
});

function fixture(configured = false) {
  const rows = expected.roles.map(({ role }) => ({
    role,
    superuser: false,
    createRole: false,
    bypassRls: false,
    connectionLimit: 2,
    settings: configured ? ["wal_init_zero=on", "wal_recycle=on"] : [],
  }));
  const mutations = [];
  const client = {
    async query(command) {
      if (typeof command !== "string") {
        return { rows: structuredClone(rows) };
      }

      mutations.push(command);
      const match =
        /^ALTER ROLE "([a-z_0-9]+)" IN DATABASE pqe_pro_control SET (wal_init_zero|wal_recycle)='on'$/u.exec(
          command,
        );
      assert.ok(match);
      const row = rows.find((candidate) => candidate.role === match[1]);
      assert.ok(row);
      row.settings.push(`${match[2]}=on`);

      return { rows: [] };
    },
  };

  return { rows, mutations, client };
}

test("writer WAL defaults never mutate retained namespaces and expose immutable bounded policy", async () => {
  assert.equal(Object.isFrozen(expected), true);
  assert.equal(Object.isFrozen(expected.roles), true);
  assert.equal(expected.roles.length, 5);
  assert.ok(expected.roles.every(Object.isFrozen));
  const client = {
    async query() {
      throw new Error("UNEXPECTED_HISTORICAL_IO");
    },
  };

  for (const namespace of ["component", "candidate-20261101-rc9", "candidate-20261104-rc10"]) {
    assert.equal(await verifyControlWriterWalPolicy(client, namespace), null);
    await installControlWriterWalPolicy(client, namespace);
  }
});

test("final evidence rejects missing, foreign, partial and extended writer WAL policies", () => {
  assert.deepEqual(parseControlWriterWalPolicy(structuredClone(expected), current), expected);

  for (const value of [
    undefined,
    null,
    { ...expected, database: "foreign" },
    { ...expected, roles: expected.roles.slice(1) },
    { ...expected, unreviewed: true },
    { ...expected, roles: expected.roles.map((row) => ({ ...row, walRecycle: "off" })) },
  ]) {
    assert.throws(() => parseControlWriterWalPolicy(value, current), /POLICY_MISMATCH/u);
  }
});

test("writer WAL installation validates every role before the first mutation", async () => {
  for (const mutation of [
    (rows) => {
      rows[4].settings = ["wal_init_zero=on"];
    },
    (rows) => {
      rows[4].settings = ["wal_init_zero=off", "wal_recycle=off"];
    },
    (rows) => {
      rows[4].superuser = true;
    },
    (rows) => {
      rows[4].connectionLimit = 3;
    },
    (rows) => {
      rows[4].role = rows[0].role;
    },
  ]) {
    const f = fixture();
    mutation(f.rows);
    await assert.rejects(installControlWriterWalPolicy(f.client, current));
    assert.equal(f.mutations.length, 0);
  }
});

test("writer WAL installation preserves ready roles and is idempotent after full verification", async () => {
  const f = fixture();
  f.rows[0].settings = ["wal_recycle=on", "wal_init_zero=on"];
  await installControlWriterWalPolicy(f.client, current);
  assert.equal(f.mutations.length, 8);
  assert.deepEqual(await verifyControlWriterWalPolicy(f.client, current), expected);
  await installControlWriterWalPolicy(f.client, current);
  assert.equal(f.mutations.length, 8);
});

test("writer WAL verification fails closed on role drift without repairing it", async () => {
  const f = fixture(true);
  assert.deepEqual(await verifyControlWriterWalPolicy(f.client, current), expected);
  f.rows[2].settings = [];
  await assert.rejects(verifyControlWriterWalPolicy(f.client, current), /SETTINGS_DRIFT/u);
  assert.equal(f.mutations.length, 0);
});
