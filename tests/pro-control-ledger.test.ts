import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as coordination from "../src/exports/coordination.ts";

const statements = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.replaceAll(/\s+/gu, ""))
    .filter((statement) => statement !== "");

void test("the control ledger DDL is versioned by the digest of its exact bytes", () => {
  assert.equal(coordination.controlLedgerVersion, "pro-control-ledger-v1");
  assert.equal(
    coordination.controlLedgerDigest,
    createHash("sha256").update(coordination.controlLedgerInstallSql).digest("hex"),
  );
});

void test("the control ledger DDL creates only control objects and touches no role", () => {
  const sql = coordination.controlLedgerInstallSql;
  assert.doesNotMatch(sql, /provider/iu);
  assert.doesNotMatch(sql, /\b(?:CREATE|ALTER|DROP)\s+ROLE\b/iu);
  assert.doesNotMatch(sql, /\bIF\s+(?:NOT\s+)?EXISTS\b|\bOR\s+REPLACE\b/iu);
  assert.doesNotMatch(sql, /\bGRANT\s+pqe_control_writer\s+TO\b/iu);
});

void test("the control ledger DDL has the statements of the qualified PG18 control-only fixture", async () => {
  // The fixture also grants the group role to its own writer login, which the owner does instead.
  const fixture = statements(
    await readFile("tests/pro/control-v6-bootstrap-pg18.sql", "utf8"),
  ).filter((statement) => statement !== "GRANTpqe_control_writerTOpqe_control_writer_1");
  assert.deepEqual(
    [...statements(coordination.controlLedgerInstallSql)].sort(),
    [...fixture].sort(),
  );
});

void test("installation steps run the ledger first and every function version once, in order", () => {
  const steps = coordination.controlInstallationSteps;
  assert.ok(Object.isFrozen(steps));
  assert.deepEqual(
    steps.map((step) => step.version),
    [
      coordination.controlLedgerVersion,
      coordination.controlOperationV6Version,
      coordination.controlOutcomeLookupVersion,
      coordination.controlOperationV7Version,
      coordination.controlOutcomeLookupV2Version,
      coordination.registeredSessionBorrowV1Version,
      coordination.controlOperationV8Version,
      coordination.registeredSessionBorrowV2Version,
    ],
  );
  assert.deepEqual(
    steps.map((step) => step.installSql),
    [
      coordination.controlLedgerInstallSql,
      coordination.controlOperationV6InstallSql,
      coordination.controlOutcomeLookupInstallSql,
      coordination.controlOperationV7InstallSql,
      coordination.controlOutcomeLookupV2InstallSql,
      coordination.registeredSessionBorrowV1InstallSql,
      coordination.controlOperationV8InstallSql,
      coordination.registeredSessionBorrowV2InstallSql,
    ],
  );
  for (const step of steps) {
    assert.ok(Object.isFrozen(step));
    assert.match(step.digest, /^[a-f0-9]{64}$/u);
  }
  // Every function step records its own version and digest in its installation ledger.
  for (const step of steps.slice(1)) {
    assert.ok(step.installSql.includes(`'${step.version}'`), step.version);
    assert.ok(step.installSql.includes(`'${step.digest}'`), step.version);
  }
});
