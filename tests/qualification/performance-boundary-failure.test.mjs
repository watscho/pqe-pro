import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  joinWindowTasks,
  originalAsyncFailure,
  sampleBoundary,
  sanitizedFailure,
} from "../pro/performance/run.ts";
import {
  componentMetrics,
  sanitizedProviderSettlementFailure,
} from "../pro/performance/observer.ts";
import { createDatabaseFailure } from "../../src/shared/infrastructure/database-diagnostic.ts";
import { SourceObservationClockError } from "../pro/performance/source-clock.ts";
import {
  FixtureStartupCleanupError,
  FixtureStoreVerificationError,
  sanitizedFixtureVerificationFailure,
  withFixtureStartup,
} from "../pro/fixture-startup.ts";

const sources = { "tests/pro/provider-fixture.ts": "a".repeat(64) };

test("source clock failures preserve signed server facts through the existing terminal projection", () => {
  const observation = {
    generation: "11111111-1111-4111-8111-111111111111",
    kind: "business",
    pid: 123,
    backendStartedAt: "2026-11-01 09:00:00+00",
    sampledAt: "2026-11-01 10:00:00.100000+00",
    transactionStartedAt: "2026-11-01 10:00:00.100001+00",
    stateChangedAt: "2026-11-01 10:00:00.095000+00",
    transactionAgeMs: -0.001,
    stateAgeMs: 5,
  };
  const error = new SourceObservationClockError(observation);

  assert.deepEqual(sanitizedFailure(error, sources), {
    code: "SOURCE_OBSERVATION_CLOCK",
    observation,
  });
});

function providerMetric(firstContractViolation) {
  return {
    role: "provider",
    process: { memory: { rss: 64000000, heapUsed: 32000000 }, cpu: { user: 100, system: 20 } },
    local: {
      active: 1,
      debt: 1,
      contractViolations: 1,
      firstContractViolation,
      businessCalls: 1,
      mutations: { active: 1, queued: 0 },
    },
    store: {
      pool: {
        total: 2,
        idle: 1,
        queued: 0,
        fenced: false,
        closed: false,
        configuredMaximumUnits: 4,
      },
      unknown: 0,
    },
  };
}

const firstProviderViolation = {
  operationId: "1".repeat(64),
  generation: "22222222-2222-4222-8222-222222222222",
  phase: "settlement",
  elapsedMs: 1005,
  phaseElapsedMs: 105,
  logicalBudgetMs: 1000,
  guardMs: 5,
  overdueMs: 0,
  metadataActive: 1,
  metadataQueued: 0,
};

test("provider contract failure preserves its first bounded phase while keeping the zero-violation gate", () => {
  let retained;
  const observed = providerMetric(firstProviderViolation);

  try {
    componentMetrics(observed, "provider");
  } catch (error) {
    retained = error;
  }

  assert.ok(retained);
  assert.deepEqual(sanitizedFailure(retained, sources), {
    code: "PROVIDER_SETTLEMENT_BOUND",
    observation: {
      violations: 1,
      first: firstProviderViolation,
      component: {
        role: "provider",
        process: observed.process,
        local: observed.local,
        store: { pool: observed.store.pool },
      },
    },
  });
  const first = sanitizedProviderSettlementFailure(retained);
  first.observation.first.phase = "PRIVATE_MUTATION";
  assert.equal(sanitizedProviderSettlementFailure(retained).observation.first.phase, "settlement");
});

test("provider contract diagnostics reject malformed or expanded records without exposing values", () => {
  for (const first of [
    { ...firstProviderViolation, phase: "PRIVATE_PHASE" },
    { ...firstProviderViolation, metadataQueued: 65 },
    { ...firstProviderViolation, elapsedMs: -1 },
    { ...firstProviderViolation, credentials: "PRIVATE_PASSWORD" },
  ]) {
    let retained;

    try {
      componentMetrics(providerMetric(first), "provider");
    } catch (error) {
      retained = error;
    }

    assert.ok(retained);
    const sanitized = sanitizedFailure(retained, sources);
    assert.equal(sanitized.code, "METRIC_VALIDATION_FAILED");
    assert.doesNotMatch(JSON.stringify(sanitized), /PRIVATE/u);
  }
});

test("a legacy provider violation still fails and forged errors cannot supply first-event facts", () => {
  let retained;
  const observed = providerMetric(null);

  try {
    componentMetrics(observed, "provider");
  } catch (error) {
    retained = error;
  }

  assert.ok(retained);
  assert.deepEqual(sanitizedProviderSettlementFailure(retained), {
    code: "PROVIDER_SETTLEMENT_BOUND",
    observation: {
      violations: 1,
      first: null,
      component: {
        role: "provider",
        process: observed.process,
        local: observed.local,
        store: { pool: observed.store.pool },
      },
    },
  });
  const forged = Object.create(Object.getPrototypeOf(retained));
  Object.defineProperty(forged, "observation", {
    get() {
      throw new Error("UNEXPECTED_FORGED_DIAGNOSTIC_ACCESS");
    },
  });
  assert.equal(sanitizedProviderSettlementFailure(forged), null);
  const proxy = new Proxy(retained, {
    getPrototypeOf() {
      throw new Error("UNEXPECTED_PROXY_PROTOTYPE_ACCESS");
    },
    get() {
      throw new Error("UNEXPECTED_PROXY_PROPERTY_ACCESS");
    },
  });

  assert.equal(sanitizedProviderSettlementFailure(proxy), null);
});

test("startup verification preserves the first safe pool fault and original cause after store release", async () => {
  const original = Object.assign(new Error("PRIVATE_SQL_PASSWORD"), {
    code: "08006",
    detail: "PRIVATE_TENANT_TOKEN",
  });
  const databaseFailure = createDatabaseFailure("checkout", original, 250, 1700000000000);
  const failure = new FixtureStoreVerificationError(original, databaseFailure);
  const released = [];
  let caught;

  try {
    await withFixtureStartup(async (startup) => {
      startup.defer("coordination_close", () => {
        released.push("store");
        original.detail = "PRIVATE_CHANGED_DURING_CLOSE";
      });

      throw failure;
    });
  } catch (error) {
    caught = error;
  }

  assert.equal(caught, failure);
  assert.equal(caught.cause, original);
  assert.deepEqual(released, ["store"]);

  const result = sanitizedFailure(caught, sources);

  assert.deepEqual(result, {
    code: "CONTROL_STORE_VERIFICATION_FAILED",
    databaseFailure,
  });
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.databaseFailure), true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|PASSWORD|TOKEN/u);
});

test("startup verification survives both cleanup wrappers without hiding an uncertain release", async () => {
  const original = Object.assign(new Error("PRIVATE_CONNECT_CONTEXT"), { code: "ETIMEDOUT" });
  const databaseFailure = createDatabaseFailure("checkout", original, 249.5, 1700000000000);
  const verification = new FixtureStoreVerificationError(original, databaseFailure);
  const controlFailure = new Error("APPLICATION_CONTROL_STARTUP_CLEANUP_UNCONFIRMED", {
    cause: verification,
  });
  const closeFailure = new Error("PRIVATE_UNCONFIRMED_CLOSE");
  const released = [];
  let caught;

  try {
    await withFixtureStartup(async (startup) => {
      startup.defer("provider_close", () => {
        released.push("provider");
      });
      startup.defer("coordination_close", () => {
        released.push("store");
      });
      startup.defer("admin_close", () => {
        released.push("admin");
        throw closeFailure;
      });

      throw controlFailure;
    });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof FixtureStartupCleanupError);
  assert.equal(caught.cause, controlFailure);
  assert.deepEqual(
    caught.cleanupFailures.map((failure) => failure.error),
    [closeFailure],
  );
  assert.deepEqual(released, ["admin", "store", "provider"]);
  assert.deepEqual(sanitizedFailure(caught, sources), {
    code: "CONTROL_STORE_VERIFICATION_FAILED",
    databaseFailure,
  });
  assert.doesNotMatch(JSON.stringify(sanitizedFailure(caught, sources)), /PRIVATE/u);
});

test("fixture verification projection bounds cause traversal and never invokes hostile observation hooks", () => {
  let reads = 0;
  const verification = new FixtureStoreVerificationError(new Error("PRIVATE"), null);
  verification.snapshot = () => {
    reads++;
    throw new Error("UNEXPECTED_OVERRIDE");
  };

  assert.deepEqual(sanitizedFailure(verification, sources), {
    code: "CONTROL_STORE_VERIFICATION_FAILED",
    databaseFailure: null,
  });

  const hostile = {
    get cause() {
      reads++;
      throw new Error("UNEXPECTED_CAUSE_GETTER");
    },
  };
  const proxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        reads++;
        throw new Error("UNEXPECTED_PROXY_TRAP");
      },
      getOwnPropertyDescriptor() {
        reads++;
        throw new Error("UNEXPECTED_PROXY_TRAP");
      },
    },
  );
  const forged = Object.create(FixtureStoreVerificationError.prototype);
  const inherited = Object.create({ cause: verification });
  const cyclic = new Error("PRIVATE_CYCLE");
  cyclic.cause = cyclic;
  const tooDeep = new Error("PRIVATE", {
    cause: new Error("PRIVATE", { cause: new Error("PRIVATE", { cause: verification }) }),
  });

  for (const value of [hostile, proxy, forged, inherited, cyclic, tooDeep, null, "PRIVATE"]) {
    assert.equal(sanitizedFixtureVerificationFailure(value), undefined);
  }

  assert.equal(reads, 0);
});

test("boundary diagnostics retain only frozen source locations and never raw error values", () => {
  const secret = "PRIVATE_EXAMPLE_TOKEN";
  const error = new Error(secret);
  error.stack = `${secret}\n at fixture (file:///private/project/tests/pro/provider-fixture.ts:98:20)\n at fake (/tests/pro/secret-token.ts:1:1)`;
  const result = sanitizedFailure(error, sources);

  assert.deepEqual(result, {
    code: "QUALIFICATION_BOUNDARY_FAILED",
    sourceFrames: [{ file: "tests/pro/provider-fixture.ts", line: 98 }],
    missingLocalFile: false,
  });
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(result).includes("secret-token"), false);
});

test("boundary diagnostics cap frame counts and identify missing prerequisites without file paths", () => {
  const error = new Error("private-path");
  error.code = "ENOENT";
  error.stack = " at fixture (/tests/pro/provider-fixture.ts:98:20)\n".repeat(12);
  const result = sanitizedFailure(error, sources);

  assert.equal(result.sourceFrames.length, 4);
  assert.equal(result.missingLocalFile, true);
  assert.equal(JSON.stringify(result).includes("private-path"), false);
});

test("boundary schema diagnostics omit expected literals and supplied secret values", () => {
  const secret = "private-schema-value";
  const parsed = z.strictObject({ role: z.literal(secret) }).safeParse({ role: "wrong" });
  assert.equal(parsed.success, false);
  const result = sanitizedFailure(parsed.error, sources);

  assert.equal(result.code, "METRIC_VALIDATION_FAILED");
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(result).includes("wrong"), false);
});

test("boundary schema diagnostics retain bounded issue codes and field names", () => {
  const schema = z.array(z.strictObject({ ready: z.boolean() }));
  const result = schema.safeParse(Array.from({ length: 10 }, () => ({ ready: "private-value" })));

  assert.equal(result.success, false);
  assert.deepEqual(sanitizedFailure(result.error, sources), {
    code: "METRIC_VALIDATION_FAILED",
    issues: Array.from({ length: 8 }, () => ({ code: "invalid_type", path: ["ready"] })),
  });
});

test("unclassified sampling failures keep the original first phase", async () => {
  const failure = { reason: "private-value" };
  const sample = () =>
    sampleBoundary("control_metrics", async () =>
      sampleBoundary("worker_0_metrics", async () => Promise.reject(failure)),
    );

  await assert.rejects(sample, (error) => error === failure);

  const evidence = sanitizedFailure(failure, sources);

  assert.equal(evidence.code, "QUALIFICATION_BOUNDARY_FAILED");
  assert.equal(evidence.samplingPhase, "worker_0_metrics");
  assert.equal(JSON.stringify(evidence).includes("private-value"), false);
});

test("window shutdown joins active attempts before propagating a sampler failure", async () => {
  const sampling = Promise.withResolvers();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const failure = new Error("SAMPLER_FAILED");
  let finished = false;
  const joined = joinWindowTasks(sampling.promise, new Set([first.promise, second.promise]));
  const checked = assert
    .rejects(joined, (error) => error === failure)
    .then(() => {
      finished = true;
    });

  try {
    sampling.reject(failure);
    first.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(finished, false);
  } finally {
    second.resolve();
    await checked;
  }

  assert.equal(finished, true);
});

test("untrusted thrown objects cannot make boundary diagnostics inspect stack getters", () => {
  const hostile = {
    get stack() {
      throw new Error("UNEXPECTED_STACK_ACCESS");
    },
  };

  assert.deepEqual(sanitizedFailure(hostile, sources), {
    code: "QUALIFICATION_BOUNDARY_FAILED",
    sourceFrames: [],
    missingLocalFile: false,
  });
});

test("async failure ownership retains original frozen frames without exposing its message", () => {
  const error = new Error("private-original-body");
  error.stack = "private-original-body\n at original (/tests/pro/provider-fixture.ts:31:7)";
  const retained = originalAsyncFailure(error, "PERFORMANCE_ATTEMPT_OR_WRITER_FAILED");

  assert.equal(retained, error);
  assert.deepEqual(sanitizedFailure(retained, sources), {
    code: "QUALIFICATION_BOUNDARY_FAILED",
    sourceFrames: [{ file: "tests/pro/provider-fixture.ts", line: 31 }],
    missingLocalFile: false,
  });
  assert.equal(JSON.stringify(sanitizedFailure(retained, sources)).includes(error.message), false);
});

test("async schema failures preserve safe issue categories and unknown throws use a fixed fallback", () => {
  const parsed = z.strictObject({ secret: z.literal("private-expected") }).safeParse({});
  assert.equal(parsed.success, false);
  const retained = originalAsyncFailure(parsed.error, "PERFORMANCE_ATTEMPT_OR_WRITER_FAILED");
  assert.equal(sanitizedFailure(retained, sources).code, "METRIC_VALIDATION_FAILED");
  assert.equal(
    JSON.stringify(sanitizedFailure(retained, sources)).includes("private-expected"),
    false,
  );

  const unknown = {
    get message() {
      throw new Error("UNEXPECTED_MESSAGE_ACCESS");
    },
    get stack() {
      throw new Error("UNEXPECTED_STACK_ACCESS");
    },
  };
  assert.equal(
    originalAsyncFailure(unknown, "PERFORMANCE_SAMPLER_FAILED").message,
    "PERFORMANCE_SAMPLER_FAILED",
  );
});
