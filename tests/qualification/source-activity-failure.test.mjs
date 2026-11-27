import assert from "node:assert/strict";
import test from "node:test";
import {
  SourceActivityGateError,
  sourceActivity,
  sourceActivityFailureMaxBytes,
  sourceActivityGateFactsSchema,
  sanitizedSourceActivityGateFailure,
  validateSourceActivity,
} from "../pro/performance/source-activity.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const foreignGeneration = "00000000-0000-4000-8000-000000000002";

function row(changes = {}) {
  return {
    application_name: `pqe.pro.${generation}`,
    pid: 123,
    backend_start: "2026-10-29 07:00:00.123456+00",
    state: "idle in transaction",
    in_transaction: true,
    transaction_age_ms: 20,
    state_age_ms: 10,
    ...changes,
  };
}

function rejected(rows, generations, mode) {
  let captured;
  assert.throws(
    () => validateSourceActivity(rows, generations, mode),
    (error) => {
      assert.ok(error instanceof SourceActivityGateError);
      assert.equal(error.message, "INDEPENDENT_POSTGRES_CLEANUP_GATE");
      captured = error;
      return true;
    },
  );
  assert.ok(captured);
  return captured;
}

for (const [mode, observed] of [
  ["active", row({ state_age_ms: 1500, transaction_age_ms: 2000 })],
  ["quiescent", row()],
  ["absent", row({ state: "idle", in_transaction: false, transaction_age_ms: null })],
]) {
  test(`source activity failure retains the complete original metadata in ${mode} mode`, () => {
    const neighbor = row({
      application_name: `pqe.probe.${generation}`,
      pid: 124,
      state: "idle",
      in_transaction: false,
      transaction_age_ms: null,
    });
    const rows = [neighbor, observed];
    const generations = [generation];
    const error = rejected(rows, generations, mode);
    const result = sanitizedSourceActivityGateFailure(error);
    assert.deepEqual(result, {
      code: "INDEPENDENT_POSTGRES_CLEANUP_GATE",
      sourceActivity: { mode, generations, rows },
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(result.sourceActivity)) <= sourceActivityFailureMaxBytes,
    );
  });
}

test("source activity snapshots resist original input and returned-object mutation", () => {
  const rows = [row({ state_age_ms: 1500, transaction_age_ms: 2000 })];
  const generations = [generation];
  const expected = structuredClone({ mode: "active", rows, generations });
  const error = rejected(rows, generations, "active");
  rows[0].pid = 999;
  rows[0].state_age_ms = 0;
  rows.push(row({ pid: 124 }));
  generations[0] = foreignGeneration;
  const first = sanitizedSourceActivityGateFailure(error);
  assert.deepEqual(first.sourceActivity, expected);
  first.sourceActivity.rows[0].pid = 456;
  first.sourceActivity.generations[0] = foreignGeneration;
  assert.deepEqual(sanitizedSourceActivityGateFailure(error).sourceActivity, expected);
});

test("source failure sanitization reads only its private validated facts", () => {
  const error = rejected(
    [row({ state_age_ms: 1500, transaction_age_ms: 2000 })],
    [generation],
    "active",
  );
  for (const property of ["sourceActivity", "rows", "credentials", "cause"]) {
    Object.defineProperty(error, property, {
      get() {
        throw new Error("ARBITRARY_ERROR_PROPERTY_READ");
      },
    });
  }
  assert.equal(sanitizedSourceActivityGateFailure(error).sourceActivity.rows.length, 1);
  assert.deepEqual(Object.keys(sanitizedSourceActivityGateFailure(error)).sort(), [
    "code",
    "sourceActivity",
  ]);
  assert.equal(
    JSON.stringify(sanitizedSourceActivityGateFailure(error)).includes("credentials"),
    false,
  );
});

test("unbranded and prototype-spoofed errors cannot supply source facts", () => {
  const spoof = Object.create(SourceActivityGateError.prototype);
  spoof.sourceActivity = { mode: "absent", generations: [generation], rows: [] };
  for (const value of [
    null,
    undefined,
    "INDEPENDENT_POSTGRES_CLEANUP_GATE",
    new Error("INDEPENDENT_POSTGRES_CLEANUP_GATE"),
    spoof,
  ]) {
    assert.equal(sanitizedSourceActivityGateFailure(value), null);
  }
});

test("failure metadata strictly rejects extra fields, corrupt identities and oversized batches", () => {
  const facts = { mode: "active", generations: [generation], rows: [row()] };
  for (const value of [
    { ...facts, credential: "private-fixture" },
    { ...facts, rows: [{ ...row(), sql: "private-fixture" }] },
    { ...facts, generations: [generation, generation] },
    { ...facts, generations: ["foreign"] },
    { ...facts, rows: [row({ pid: 0 })] },
    { ...facts, rows: [row({ transaction_age_ms: Number.POSITIVE_INFINITY })] },
    { ...facts, rows: Array.from({ length: 29 }, (_, index) => row({ pid: index + 1 })) },
  ]) {
    assert.equal(sourceActivityGateFactsSchema.safeParse(value).success, false);
    assert.throws(() => new SourceActivityGateError(value));
  }
});

test("the maximum source metadata batch fits the explicit failure frame bound", () => {
  const generations = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  const rows = Array.from({ length: 28 }, (_, index) =>
    row({
      application_name: "x".repeat(64),
      pid: index + 1,
      transaction_age_ms: Number.MAX_SAFE_INTEGER,
      state_age_ms: Number.MAX_SAFE_INTEGER,
    }),
  );
  const error = new SourceActivityGateError({ mode: "active", generations, rows });
  const facts = sanitizedSourceActivityGateFailure(error).sourceActivity;
  assert.equal(facts.rows.length, 28);
  assert.ok(Buffer.byteLength(JSON.stringify(facts)) <= sourceActivityFailureMaxBytes);
});

test("the observer query propagates the exact failed batch without rereading or changing SQL", async () => {
  const observed = row({
    state: "active",
    in_transaction: false,
    transaction_age_ms: null,
    state_age_ms: 1500,
  });
  const requests = [];
  const client = {
    async query(request) {
      requests.push(request);
      return {
        rows: [
          {
            ...observed,
            sampled_at: "2026-10-29 07:00:02.000000+00",
            xact_start: null,
            state_change: "2026-10-29 07:00:00.500000+00",
          },
        ],
      };
    },
  };
  await assert.rejects(sourceActivity(client, [generation]), (error) => {
    assert.ok(error instanceof SourceActivityGateError);
    assert.deepEqual(sanitizedSourceActivityGateFailure(error).sourceActivity, {
      mode: "active",
      generations: [generation],
      rows: [observed],
    });
    return true;
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0].text, /^WITH activity AS MATERIALIZED/u);
  assert.match(requests[0].text, /collected AS MATERIALIZED/u);
  assert.match(requests[0].text, /observed AS MATERIALIZED/u);
  assert.match(requests[0].text, /SELECT batch,clock_timestamp\(\) AS sampled_at FROM collected/u);
  assert.match(requests[0].text, /LIMIT 29/u);
  assert.deepEqual(requests[0].values, [[`pqe.pro.${generation}`, `pqe.probe.${generation}`]]);
});

test("the native-observed active transactionless transition is bounded active evidence only", () => {
  for (const age of [0, 0.023, 1, 1499.999]) {
    const transition = row({
      state: "active",
      in_transaction: false,
      transaction_age_ms: null,
      state_age_ms: age,
    });
    assert.deepEqual(validateSourceActivity([transition], [generation], "active"), [transition]);
    for (const mode of ["quiescent", "absent"]) {
      const error = rejected([transition], [generation], mode);
      assert.deepEqual(sanitizedSourceActivityGateFailure(error).sourceActivity.rows, [transition]);
    }
  }
});

test("transactionless activity retains the exact existing cleanup bound and consistency guards", () => {
  const transition = row({
    state: "active",
    in_transaction: false,
    transaction_age_ms: null,
  });
  for (const change of [
    { state_age_ms: 1500 },
    { state_age_ms: 1500.001 },
    { state_age_ms: 2500 },
    { in_transaction: true },
    { transaction_age_ms: 1 },
    { state: "idle in transaction" },
  ]) {
    rejected([{ ...transition, ...change }], [generation], "active");
  }
});
