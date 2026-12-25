import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresAcquisitionFailure } from "../src/execution/infrastructure/postgres/source.ts";
import { workerPostgresStartupFailureSchema } from "../src/reference/infrastructure/startup-diagnostic.ts";
import {
  workerStartupLogEvidence,
  workerControllerStartupDiagnosticSchema,
} from "./pro/worker-startup-evidence.ts";

function startupRecord() {
  return workerPostgresStartupFailureSchema.parse({
    event: "worker_postgres_startup_failed",
    acquisition: createPostgresAcquisitionFailure({
      requestId: "control-11111111-1111-4111-8111-111111111111",
      operationId: "11111111-1111-4111-8111-111111111111:startup:5",
      stage: "pool_checkout",
      error: new Error("timeout exceeded when trying to connect"),
      elapsedMs: 250,
      remainingMs: 1250,
      clientKnown: false,
      identityKnown: false,
      cancelled: false,
      cleanupForced: false,
    }),
    physical: null,
  });
}

void test("worker startup evidence retains the exact bounded acquisition witness without process secrets", () => {
  const record = startupRecord();
  const secret = "PRIVATE_CONFIGURATION_CREDENTIAL_AND_SQL";
  const output = [
    JSON.stringify(record),
    "REFERENCE_WORKER_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY",
    secret,
    JSON.stringify({ ...record, rawError: secret }),
    JSON.stringify({ ...record, acquisition: { ...record.acquisition, password: secret } }),
  ].join("\n");
  const evidence = workerStartupLogEvidence(output);

  assert.deepEqual(evidence, {
    records: [record],
    genericStartupFailure: true,
    ignoredLines: 3,
    overLimit: false,
  });
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|password|rawError|stack/u);
});

void test("worker startup evidence preserves a pre-adapter begin witness without inventing a PostgreSQL acquisition", () => {
  const record = workerPostgresStartupFailureSchema.parse({
    event: "worker_postgres_startup_failed",
    acquisition: null,
    physical: {
      version: 1,
      operationId: "11111111-1111-4111-8111-111111111111:startup:5",
      sourceId: "data.startup",
      kind: "startup",
      stage: "begin",
      elapsedMs: 750,
      remainingMs: 750,
      workStarted: false,
      identityKnown: false,
      cause: "authority",
      authorityDisposition: "uncertain",
      authorityCode: "CONTROL_UNAVAILABLE",
    },
  });

  assert.deepEqual(workerStartupLogEvidence(JSON.stringify(record)).records, [record]);
  assert.equal(
    workerPostgresStartupFailureSchema.safeParse({
      event: "worker_postgres_startup_failed",
      acquisition: null,
      physical: null,
    }).success,
    false,
  );
});

void test("worker startup evidence rejects malformed or unbounded diagnostics and retains one witness", () => {
  const record = startupRecord();
  const evidence = workerStartupLogEvidence(
    [
      JSON.stringify({ ...record, event: "PRIVATE_EVENT" }),
      JSON.stringify({ ...record, acquisition: { ...record.acquisition, category: "PRIVATE" } }),
      JSON.stringify({ ...record, acquisition: { ...record.acquisition, elapsedMs: -1 } }),
      JSON.stringify(record),
      JSON.stringify(record),
    ].join("\n"),
  );

  assert.deepEqual(evidence.records, [record]);
  assert.equal(evidence.ignoredLines, 4);
  assert.equal(evidence.genericStartupFailure, false);
  assert.equal(workerStartupLogEvidence("x".repeat(16385)).overLimit, true);
  assert.deepEqual(workerStartupLogEvidence("x".repeat(16385)).records, []);
  assert.equal(
    workerStartupLogEvidence(
      [...Array<string>(64).fill("unknown"), JSON.stringify(record)].join("\n"),
    ).records.length,
    0,
  );
});

void test("startup controller evidence validates its complete cached diagnostic envelope and rejects private extras", () => {
  const control = {
    role: "control",
    ready: false,
    store: {
      ready: false,
      ledger: "not_sampled",
      firstFailure: null,
      pool: {
        total: 0,
        idle: 0,
        queued: 0,
        fenced: true,
        closed: false,
        configuredMaximumUnits: 4,
        firstFailure: null,
      },
    },
  };

  assert.deepEqual(workerControllerStartupDiagnosticSchema.parse(control), control);
  for (const raw of [
    { ...control, credential: "PRIVATE" },
    { ...control, role: "provider" },
    { ...control, store: { ...control.store, password: "PRIVATE" } },
    { ...control, store: { ...control.store, pool: { ...control.store.pool, queued: 65 } } },
  ]) {
    assert.equal(workerControllerStartupDiagnosticSchema.safeParse(raw).success, false);
  }
});
