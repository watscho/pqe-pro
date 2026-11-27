import assert from "node:assert/strict";
import test from "node:test";
import { captureControllerFailure } from "../pro/performance/controller-failure.ts";
import { campaign } from "../pro/performance/model.ts";
import { verificationPlan } from "../../scripts/qualification/plan.mjs";
import {
  BrowserObservationError,
  sanitizedBrowserObservationFailure,
} from "../pro/performance/browser-errors.ts";

function cachedDiagnostic() {
  return {
    role: "control",
    ready: true,
    store: {
      ready: true,
      ledger: "not_sampled",
      firstFailure: null,
      pool: {
        total: 2,
        idle: 2,
        queued: 0,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
        firstFailure: null,
      },
    },
  };
}

test("control witness preserves exactly the existing 120-second nominal warmup without release selection", () => {
  const diagnostic = campaign("control-witness");
  assert.deepEqual(diagnostic, [campaign("comparison")[0]]);
  assert.equal(diagnostic[0].durationSeconds, 120);
  assert.equal(diagnostic[0].rate, 30);
  assert.equal(diagnostic[0].measured, false);
  const plan = verificationPlan("release", "pinned-base", "private-package");
  assert.equal(
    plan.some((step) => step.args.includes("performance-pg17-control-witness")),
    false,
  );
});

test("controller failure capture reads one validated cached snapshot and owns a copied result", async () => {
  const raw = cachedDiagnostic();
  let reads = 0;
  const result = await captureControllerFailure("sampler_failure", () => {
    reads++;
    return Promise.resolve(raw);
  });
  assert.equal(reads, 1);
  assert.equal(result.status, "captured");
  assert.deepEqual(result.control, raw);
  raw.store.pool.total = 0;
  assert.equal(result.control.store.pool.total, 2);
});

test("controller capture never enumerates or serializes an arbitrary read error", async () => {
  let inspected = false;
  const failure = Object.defineProperty({}, "message", {
    get() {
      inspected = true;
      throw new Error("SECRET_ERROR");
    },
  });
  const result = await captureControllerFailure("first_attempt", () => Promise.reject(failure));
  assert.equal(result.status, "capture_failed");
  assert.equal(result.control, null);
  assert.equal(inspected, false);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("controller capture rejects credentials, unbounded counts and malformed cached diagnostic bodies", async () => {
  for (const mutate of [
    (value) => {
      value.credential = "SECRET_CREDENTIAL";
    },
    (value) => {
      value.store.pool.queued = 65;
    },
    (value) => {
      value.store.firstFailure = { raw: "SECRET_SQL" };
    },
    (value) => {
      value.store.pool.firstFailure = { raw: "SECRET_DSN" };
    },
  ]) {
    const raw = cachedDiagnostic();
    mutate(raw);
    const result = await captureControllerFailure("sampler_failure", () => Promise.resolve(raw));
    assert.equal(result.status, "validation_failed");
    assert.equal(result.control, null);
    assert.equal(JSON.stringify(result).includes("SECRET"), false);
  }
});

function activity() {
  return {
    pid: 123,
    application: "pqe.pro.control",
    role: "pqe_control_writer_1",
    state: "active",
    waitType: "Lock",
    waitEvent: "transactionid",
    queryAgeMs: 75,
    transactionAgeMs: 76,
    blockers: [],
    operation: "begin",
  };
}

test("failure-only control activity captures each original read once without serializing SQL", async () => {
  let cachedReads = 0;
  let activityReads = 0;
  const rows = [activity()];
  const result = await captureControllerFailure(
    "first_attempt",
    () => {
      cachedReads++;
      return Promise.resolve(cachedDiagnostic());
    },
    () => {
      activityReads++;
      return Promise.resolve(rows);
    },
  );
  assert.equal(cachedReads, 1);
  assert.equal(activityReads, 1);
  assert.equal(result.status, "captured");
  assert.equal(result.activityStatus, "captured");
  assert.deepEqual(result.activity, rows);
  rows[0].waitEvent = "changed";
  assert.equal(result.activity[0].waitEvent, "transactionid");
});

test("control activity rejects an over-budget sentinel and private query or credential fields", async () => {
  const invalid = [
    Array.from({ length: 13 }, () => activity()),
    [{ ...activity(), query: "SECRET_SQL" }],
    [{ ...activity(), credential: "SECRET_TOKEN" }],
    [{ ...activity(), role: "foreign_role" }],
    [{ ...activity(), queryAgeMs: Number.NaN }],
  ];
  for (const rows of invalid) {
    const result = await captureControllerFailure(
      "first_attempt",
      () => Promise.resolve(cachedDiagnostic()),
      () => Promise.resolve(rows),
    );
    assert.equal(result.status, "captured");
    assert.equal(result.activityStatus, "validation_failed");
    assert.equal(result.activity, null);
    assert.equal(JSON.stringify(result).includes("SECRET"), false);
  }
});

test("failed activity read preserves the cached controller result without inspecting its error", async () => {
  const error = Object.defineProperty({}, "message", {
    get() {
      throw new Error("SECRET_ERROR");
    },
  });
  const result = await captureControllerFailure(
    "sampler_failure",
    () => Promise.resolve(cachedDiagnostic()),
    () => Promise.reject(error),
  );
  assert.equal(result.status, "captured");
  assert.equal(result.activityStatus, "capture_failed");
  assert.equal(result.activity, null);
});

test("multiple browser failures retain bounded exact categories through error sanitization", () => {
  const error = new BrowserObservationError([
    "BROWSER_CONSOLE_ERROR",
    "BROWSER_PAGE_ERROR",
    "BROWSER_CONSOLE_ERROR",
  ]);
  assert.equal(error.message, "BROWSER_RUNTIME_ERRORS");
  error.message = "SECRET_MUTATION";
  assert.deepEqual(sanitizedBrowserObservationFailure(error), {
    code: "BROWSER_RUNTIME_ERRORS",
    browser: { first: "BROWSER_CONSOLE_ERROR", pageErrors: 1, consoleErrors: 2 },
  });
  assert.equal(sanitizedBrowserObservationFailure(new Error("BROWSER_RUNTIME_ERRORS")), null);
  assert.equal(JSON.stringify(sanitizedBrowserObservationFailure(error)).includes("SECRET"), false);
});

test("browser diagnostics reject empty, unbounded or foreign categories", () => {
  for (const invalid of [
    [],
    Array.from({ length: 33 }, () => "BROWSER_PAGE_ERROR"),
    ["SECRET_PAGE_BODY"],
  ]) {
    assert.throws(() => new BrowserObservationError(invalid));
  }
});
