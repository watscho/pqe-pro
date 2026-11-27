import assert from "node:assert/strict";
import test from "node:test";
import { quietAuditFailureCode } from "./pro/quiet-audit-session.ts";

void test("quiet failure records retain both orchestration and source-verifier codes", () => {
  for (const code of [
    "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED",
    "QUIET_RESTORE_SETTINGS_CHANGED",
    "QUIET_SOURCE_TLS_UNVERIFIED",
  ]) {
    assert.equal(quietAuditFailureCode(new Error(code)), code);
  }
});

void test("quiet failure records discard assertion diffs after their bounded code", () => {
  const error = new Error(
    "QUIET_RESTORE_SETTINGS_CHANGED\n+ actual: fixture-private-content\n- expected: fixture-original-content",
  );

  assert.equal(quietAuditFailureCode(error), "QUIET_RESTORE_SETTINGS_CHANGED");
  assert.equal(quietAuditFailureCode(error).includes("fixture-private-content"), false);
});

void test("quiet failure records never echo arbitrary errors or untrusted thrown values", () => {
  for (const value of [
    undefined,
    null,
    "QUIET_RESTORE_SETTINGS_CHANGED",
    { message: "QUIET_RESTORE_SETTINGS_CHANGED" },
    new Error("fixture-private-content"),
    new Error("QUIET_bad_code"),
    new Error("QUIET_CODE fixture-private-content"),
    new Error(`QUIET_${"A".repeat(101)}`),
  ]) {
    assert.equal(quietAuditFailureCode(value), "QUIET_AUDIT_UNCONFIRMED");
  }
});
