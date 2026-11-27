import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeWindowObservation } from "../pro/performance/run.ts";
import { Journal } from "../pro/performance/journal.ts";

await test("late intent evidence is retained before quarantine rejection without replacing the first attempt failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-window-finalization-"));
  const path = join(directory, "journal.jsonl");
  const journal = await Journal.create(path);
  const first = new Error("PERFORMANCE_UNEXPECTED_ATTEMPT");
  const debt = new Error("MEMORY_OR_SOURCE_OWNERSHIP_GATE");
  const events = [];
  const late = {
    type: "attempt_failure_diagnostics",
    stage: "after_original_attempts",
    authority: { outcome: "uncertain", originalResponseEnded: true },
  };

  async function* diagnostics() {
    try {
      yield late;
    } finally {
      events.push("diagnostics_joined");
    }
  }

  try {
    await assert.rejects(
      finalizeWindowObservation({
        primaryFailure: first,
        diagnostics: diagnostics(),
        async publish(record) {
          await journal.checkpoint(record);
          events.push("late_fsynced");
        },
        async quiescent() {
          const retained = (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
          assert.deepEqual(retained, [late]);
          events.push("quiescent");
          throw debt;
        },
        async recordFailure(error, stage) {
          assert.equal(error, debt);
          assert.equal(stage, "quiescent");
          await journal.checkpoint({
            type: "window_finalization_failure",
            stage,
            code: error.message,
          });
          events.push("secondary_fsynced");
        },
      }),
      (error) => error === first,
    );

    assert.deepEqual(events, [
      "late_fsynced",
      "diagnostics_joined",
      "quiescent",
      "secondary_fsynced",
    ]);
    const retained = (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(retained, [
      late,
      { type: "window_finalization_failure", stage: "quiescent", code: debt.message },
    ]);
  } finally {
    await journal.close();
    await rm(directory, { recursive: true });
  }
});

await test("a healthy window returns the original quiescent result without failure records", async () => {
  const value = { resources: "settled" };
  const events = [];
  const result = await finalizeWindowObservation({
    primaryFailure: undefined,
    diagnostics: (async function* () {
      events.push("diagnostics");
      yield* [];
    })(),
    async publish() {
      assert.fail("No healthy-window failure diagnostic expected");
    },
    async quiescent() {
      events.push("quiescent");
      return value;
    },
    async recordFailure() {
      assert.fail("No failure record expected");
    },
  });
  assert.equal(result, value);
  assert.deepEqual(events, ["diagnostics", "quiescent"]);
});

for (const withPrimary of [false, true]) {
  await test(`diagnostic failure still attempts quiescence and preserves ${withPrimary ? "the original attempt" : "the first diagnostic"} error`, async () => {
    const first = new Error("original-attempt");
    const diagnostic = new Error("diagnostic-read");
    const debt = new Error("quarantine");
    const events = [];

    await assert.rejects(
      finalizeWindowObservation({
        primaryFailure: withPrimary ? first : undefined,
        diagnostics: (async function* () {
          yield { retained: true };
          throw diagnostic;
        })(),
        async publish(record) {
          assert.deepEqual(record, { retained: true });
          events.push("published");
        },
        async quiescent() {
          events.push("quiescent");
          throw debt;
        },
        async recordFailure(error, stage) {
          events.push([stage, error]);
        },
      }),
      (error) => error === (withPrimary ? first : diagnostic),
    );

    assert.deepEqual(events, [
      "published",
      ["diagnostics", diagnostic],
      "quiescent",
      ["quiescent", debt],
    ]);
  });
}

await test("a failed diagnostic publisher closes its iterator and still checks physical ownership", async () => {
  const writer = new Error("writer-failed");
  const events = [];

  await assert.rejects(
    finalizeWindowObservation({
      primaryFailure: undefined,
      diagnostics: (async function* () {
        try {
          yield { first: true };
          assert.fail("A failed publisher must close the diagnostic iterator");
        } finally {
          events.push("iterator_closed");
        }
      })(),
      async publish() {
        throw writer;
      },
      async quiescent() {
        events.push("ownership_observed");
        return "settled";
      },
      async recordFailure(error, stage) {
        assert.equal(error, writer);
        assert.equal(stage, "diagnostics");
        events.push("writer_failure_recorded");
      },
    }),
    (error) => error === writer,
  );

  assert.deepEqual(events, ["iterator_closed", "writer_failure_recorded", "ownership_observed"]);
});

await test("secondary reporting failure cannot erase the attempt failure or skip quiescence", async () => {
  const first = new Error("original-attempt");
  let observed = 0;

  await assert.rejects(
    finalizeWindowObservation({
      primaryFailure: first,
      diagnostics: (async function* () {
        yield* [];
        throw new Error("diagnostics-failed");
      })(),
      async publish() {
        assert.fail("No record expected");
      },
      async quiescent() {
        observed++;
        throw new Error("ownership-failed");
      },
      async recordFailure() {
        throw new Error("writer-failed");
      },
    }),
    (error) => error === first,
  );

  assert.equal(observed, 1);
});

await test("without an earlier error quiescence rejection remains the failed outcome", async () => {
  const debt = new Error("MEMORY_OR_SOURCE_OWNERSHIP_GATE");
  const records = [];

  await assert.rejects(
    finalizeWindowObservation({
      primaryFailure: undefined,
      diagnostics: (async function* () {})(),
      async publish() {
        assert.fail("No record expected");
      },
      async quiescent() {
        throw debt;
      },
      async recordFailure(error, stage) {
        records.push([stage, error]);
      },
    }),
    (error) => error === debt,
  );

  assert.deepEqual(records, [["quiescent", debt]]);
});
