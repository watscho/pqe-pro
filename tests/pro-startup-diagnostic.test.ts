import assert from "node:assert/strict";
import test from "node:test";
import {
  controlStartupDiagnostic,
  providerStartupDiagnostic,
} from "../src/shared/infrastructure/startup-diagnostic.ts";
import { classifyDatabaseError } from "../src/shared/infrastructure/database-diagnostic.ts";
import { ProviderStoreError } from "../src/reference-provider/application/store-error.ts";
import { providerStartupLogEvidence } from "./pro/provider-startup-evidence.ts";

void test("unsafe durability is a fixed sanitized startup category and retained evidence", () => {
  for (const message of ["CONTROL_STORE_DURABILITY_GUARD", "PROVIDER_STORE_DURABILITY_GUARD"]) {
    const failure = Object.assign(new Error(message), { configuration: "private-settings" });
    const record = providerStartupDiagnostic("store_verify", failure);
    assert.equal(record.cause, "durability_guard");
    assert.equal(Object.isFrozen(record), true);
    assert.equal(JSON.stringify(record).includes("private-settings"), false);
    const evidence = providerStartupLogEvidence(JSON.stringify(record));
    assert.deepEqual(evidence.records, [record]);
    assert.equal(evidence.ignoredLines, 0);
  }
});

void test("startup diagnostics expose fixed categories without private messages, stacks or fields", () => {
  const privateValue = "private-destination-and-database-password";
  const error = Object.assign(new Error(privateValue), {
    code: privateValue,
    detail: privateValue,
    query: privateValue,
    configuration: { password: privateValue },
  });
  const record = providerStartupDiagnostic("store_verify", error);
  assert.deepEqual(record, {
    event: "provider_startup_failed",
    stage: "store_verify",
    cause: "other",
    transactionDisposition: null,
  });
  assert.equal(Object.isFrozen(record), true);
  assert.equal(JSON.stringify(record).includes(privateValue), false);
  assert.deepEqual(providerStartupDiagnostic("store_verify", { message: privateValue }), record);
});

void test("startup diagnostics distinguish pinned driver timeouts and verified TLS failures", () => {
  for (const message of [
    "timeout expired",
    "timeout exceeded when trying to connect",
    "Connection terminated due to connection timeout",
  ]) {
    assert.equal(
      providerStartupDiagnostic("store_verify", new Error(message)).cause,
      "connection_timeout",
    );
  }
  assert.equal(
    providerStartupDiagnostic(
      "store_verify",
      Object.assign(new Error("private certificate details"), {
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      }),
    ).cause,
    "tls_verification",
  );
  assert.equal(
    providerStartupDiagnostic(
      "store_claim",
      Object.assign(new Error("private SQL details"), { code: "57014" }),
    ).cause,
    "sql_timeout",
  );
});

void test("startup diagnostics preserve transaction disposition and classify bounded nested causes", () => {
  assert.equal(
    providerStartupDiagnostic("store_claim", new ProviderStoreError("uncertain")).cause,
    "transaction_uncertain",
  );
  assert.equal(
    providerStartupDiagnostic("store_claim", new ProviderStoreError("not_started")).cause,
    "transaction_not_started",
  );
  assert.equal(
    providerStartupDiagnostic(
      "store_claim",
      new ProviderStoreError("not_started", { cause: new Error("STALE_PROVIDER_OWNER") }),
    ).cause,
    "stale_owner",
  );
  assert.equal(
    providerStartupDiagnostic(
      "store_verify",
      new Error("private outer error", { cause: new Error("PROVIDER_STORE_IDENTITY_GUARD") }),
    ).cause,
    "identity_guard",
  );
});

void test("startup timeout classification never hides an uncertain transaction outcome", () => {
  const sqlError = Object.assign(new Error("private SQL body"), { code: "57014" });
  const record = providerStartupDiagnostic(
    "store_claim",
    new ProviderStoreError("uncertain", {
      cause: new ProviderStoreError("not_started", { cause: sqlError }),
    }),
  );
  assert.equal(record.cause, "sql_timeout");
  assert.equal(record.transactionDisposition, "uncertain");
});

void test("startup diagnostics stop at cyclic and excessively deep cause chains", () => {
  const cycle = new Error("private cyclic error");
  Object.defineProperty(cycle, "cause", { value: cycle });
  assert.equal(providerStartupDiagnostic("provider_construct", cycle).cause, "other");
  let deep = new Error("STALE_PROVIDER_OWNER");
  for (let index = 0; index < 6; index++) {
    deep = new Error("private wrapper", { cause: deep });
  }
  assert.equal(providerStartupDiagnostic("provider_construct", deep).cause, "other");
});

void test("startup diagnostics do not invoke getters on errors or causes", () => {
  const error = new Error("private error");
  for (const key of ["message", "code", "cause"]) {
    Object.defineProperty(error, key, {
      get() {
        throw new Error("ERROR_GETTER_MUST_NOT_RUN");
      },
    });
  }
  assert.equal(providerStartupDiagnostic("store_verify", error).cause, "other");
});

void test("provider startup evidence accepts only bounded exact diagnostic records", () => {
  const record = providerStartupDiagnostic("store_verify", new Error("timeout expired"));
  const privateValue = "private provider response and database credentials";
  const evidence = providerStartupLogEvidence(
    [
      JSON.stringify(record),
      "REFERENCE_PROVIDER_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY",
      "PROVIDER_STARTUP_STORE_CLEANUP_UNCONFIRMED",
      privateValue,
      JSON.stringify({ ...record, secret: privateValue }),
      JSON.stringify({ ...record, cause: privateValue }),
    ].join("\n"),
  );
  assert.deepEqual(evidence, {
    records: [record],
    genericStartupFailure: true,
    cleanupUnconfirmed: true,
    ignoredLines: 3,
    overLimit: false,
  });
  assert.equal(JSON.stringify(evidence).includes(privateValue), false);
  assert.equal(providerStartupLogEvidence(privateValue.repeat(1000)).overLimit, true);
  assert.equal(
    providerStartupLogEvidence(Array.from({ length: 16 }, () => JSON.stringify(record)).join("\n"))
      .records.length,
    8,
  );
});

void test("startup causes derive from the one database failure table", () => {
  for (const code of ["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND"]) {
    const error = Object.assign(new Error("private host"), { code });
    assert.equal(classifyDatabaseError(error).category, "connection");
    assert.equal(providerStartupDiagnostic("store_verify", error).cause, "connection_failure");
  }
  for (const code of ["57014", "55P03"]) {
    const error = Object.assign(new Error("private SQL"), { code });
    assert.deepEqual(classifyDatabaseError(error), { category: "postgres", sqlState: code });
    assert.equal(providerStartupDiagnostic("store_verify", error).cause, "sql_timeout");
  }
  const reset = Object.assign(new Error("private"), { code: "57P01" });
  assert.equal(providerStartupDiagnostic("store_verify", reset).cause, "other");
});

void test("control startup failures are recorded with a stage and a fixed cause", () => {
  assert.deepEqual(
    controlStartupDiagnostic("authority_election", new Error("AUTHORITY_ALREADY_OWNED")),
    {
      event: "control_startup_failed",
      stage: "authority_election",
      cause: "authority_already_owned",
      transactionDisposition: null,
    },
  );
  const verify = Object.assign(new Error("CONTROL_STORE_IDENTITY_GUARD"), { detail: "private" });
  const record = controlStartupDiagnostic("store_verify", verify);
  assert.equal(record.cause, "identity_guard");
  assert.equal(Object.isFrozen(record), true);
  assert.doesNotMatch(JSON.stringify(record), /private/u);
  assert.equal(
    controlStartupDiagnostic("store_verify", new Error("CONTROL_STORE_DURABILITY_GUARD")).cause,
    "durability_guard",
  );
});
