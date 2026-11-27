import assert from "node:assert/strict";
import test from "node:test";
import { decodeSourceActivity } from "./pro/performance/source-activity.ts";
import {
  SourceObservationClockError,
  sanitizedSourceObservationClockFailure,
} from "./pro/performance/source-clock.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const row = {
  application_name: "pqe.pro." + generation,
  pid: 123,
  backend_start: "2026-11-01 09:00:00.000001+00",
  state: "active",
  in_transaction: true,
  sampled_at: "2026-11-01 10:00:00.100000+00",
  xact_start: "2026-11-01 10:00:00.090000+00",
  state_change: "2026-11-01 10:00:00.095000+00",
  transaction_age_ms: 10,
  state_age_ms: 5,
};

void test("source clock decoding preserves the existing public activity DTO and age gates", () => {
  const decoded = decodeSourceActivity([row], [generation]);

  assert.deepEqual(decoded, [
    {
      application_name: row.application_name,
      pid: row.pid,
      backend_start: row.backend_start,
      state: row.state,
      in_transaction: row.in_transaction,
      transaction_age_ms: 10,
      state_age_ms: 5,
    },
  ]);
  assert.throws(() => decodeSourceActivity([{ ...row, transaction_age_ms: 2500 }], [generation]));
  assert.throws(() =>
    decodeSourceActivity(
      [{ ...row, state: "idle in transaction", transaction_age_ms: 2000, state_age_ms: 1500 }],
      [generation],
    ),
  );
  assert.throws(() => decodeSourceActivity([row], [generation], true));
});

for (const kind of ["business", "probe"] as const) {
  void test(
    kind + " negative clock age remains a failure with exact bounded server timestamps",
    () => {
      const input = {
        ...row,
        application_name: (kind === "probe" ? "pqe.probe." : "pqe.pro.") + generation,
        xact_start: "2026-11-01 10:00:00.100001+00",
        transaction_age_ms: -0.001,
      };
      let retained: unknown;

      try {
        decodeSourceActivity([input], [generation]);
      } catch (error) {
        retained = error;
      }

      assert.ok(retained instanceof SourceObservationClockError);
      const result = sanitizedSourceObservationClockFailure(retained);
      assert.ok(result);
      assert.equal(result.observation.kind, kind);
      assert.equal(result.observation.transactionAgeMs, -0.001);
      assert.equal(result.observation.sampledAt, input.sampled_at);
      assert.equal(result.observation.transactionStartedAt, input.xact_start);

      result.observation.transactionAgeMs = 0;
      assert.equal(
        sanitizedSourceObservationClockFailure(retained)?.observation.transactionAgeMs,
        -0.001,
      );
      const proxy = new Proxy(retained, {
        getPrototypeOf() {
          throw new Error("UNEXPECTED_PROXY_ACCESS");
        },
      });

      assert.equal(sanitizedSourceObservationClockFailure(proxy), null);
      assert.equal(
        sanitizedSourceObservationClockFailure(
          Object.create(SourceObservationClockError.prototype),
        ),
        null,
      );
    },
  );
}

void test("source clock facts reject foreign identities, expanded rows and invalid values", () => {
  for (const input of [
    { ...row, application_name: "PRIVATE_FOREIGN_NAME", transaction_age_ms: -0.001 },
    { ...row, credentials: "PRIVATE_PASSWORD" },
    { ...row, sampled_at: "PRIVATE_TIMESTAMP" },
    { ...row, state_age_ms: Number.NEGATIVE_INFINITY },
  ]) {
    let retained: unknown;

    try {
      decodeSourceActivity([input], [generation]);
    } catch (error) {
      retained = error;
    }

    assert.ok(retained);
    assert.equal(sanitizedSourceObservationClockFailure(retained), null);
  }

  assert.throws(() =>
    decodeSourceActivity(
      Array.from({ length: 30 }, () => row),
      [generation],
    ),
  );
  assert.throws(() => decodeSourceActivity([row, row], [generation]));
});

void test("negative state age also retains a clock failure and cannot become cleanup proof", () => {
  assert.throws(
    () => decodeSourceActivity([{ ...row, state_age_ms: -0.002 }], [generation], true),
    (error: unknown) =>
      sanitizedSourceObservationClockFailure(error)?.observation.stateAgeMs === -0.002,
  );
});
