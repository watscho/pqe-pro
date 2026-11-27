import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { offerWindow } from "./pro/performance/offering.ts";
import { Journal } from "./pro/performance/journal.ts";
import {
  unexpected,
  comparisonCheckpoint,
  type Attempt,
  type AttemptResult,
  type WindowPlan,
  type Variant,
  type WindowComparison,
} from "./pro/performance/model.ts";
import { deferred, flush } from "./helpers.ts";

const plan: WindowPlan = {
  id: "warmup",
  durationSeconds: 1,
  rate: 3,
  mix: "balanced",
  variant: "mixed",
  domain: "mixed",
  cancellation: false,
  measured: false,
};

function clock() {
  let now = 0;
  let stopped = false;
  const offered: { index: number; at: number }[] = [];
  const owner = {
    now: () => now,
    async pause(milliseconds: number) {
      now += milliseconds;
    },
    stopped: () => stopped,
    offer(attempt: Attempt): Promise<void> {
      offered.push({ index: attempt.index, at: now });
      return Promise.resolve();
    },
  };

  return {
    owner,
    offered,
    stop: () => {
      stopped = true;
    },
  };
}

function comparison(variant: Variant): WindowComparison {
  const percentile = (milliseconds: number) => ({
    lowerMs: milliseconds,
    upperMs: milliseconds,
    count: 10,
  });
  return {
    scope: "fixed-variant-balanced-domains",
    variant,
    attempts: 20,
    cpuMicrosecondsPerAttempt: 10,
    rssPeakBytes: 100,
    domains: (["catalog", "work"] as const).map((domain) => ({
      variant,
      domain,
      first: percentile(variant === "B" ? 500 : 100),
      full: percentile(600),
      root: percentile(100),
      failures: 0,
      attempts: 10,
      rootCalls: 10,
      groupCalls: domain === "catalog" ? 10 : 40,
      authorizationCalls: variant === "D" ? 20 : 10,
      deliveryCalls: domain === "catalog" ? 10 : 0,
      httpBoundaries: variant === "D" ? 20 : 10,
    })),
  };
}

void test("comparison checkpoint waits for a complete valid B/C/D set without accepting a partial verdict", () => {
  const baseline = comparison("B");
  const progressive = comparison("C");
  const control = comparison("D");
  assert.deepEqual(comparisonCheckpoint([]), []);
  assert.deepEqual(comparisonCheckpoint([baseline, progressive]), []);
  assert.deepEqual(comparisonCheckpoint([baseline, progressive, control]), []);
});

void test("the first completed comparison set exposes its irreversible CPU failure before later repeats", () => {
  const progressive = { ...comparison("C"), cpuMicrosecondsPerAttempt: 100 };
  assert.deepEqual(comparisonCheckpoint([comparison("B"), progressive, comparison("D")]), [
    "window-set-1:C_CPU_VS_B",
    "window-set-1:C_CPU_VS_D",
  ]);
});

void test("rotated comparison order keeps exact later-set numbering and RSS limits", () => {
  const first = [comparison("D"), comparison("B"), comparison("C")];
  assert.deepEqual(comparisonCheckpoint(first), []);
  const oversized = { ...comparison("C"), rssPeakBytes: 121 };
  assert.deepEqual(comparisonCheckpoint([...first, comparison("D"), comparison("B"), oversized]), [
    "window-set-2:C_RSS_VS_D",
  ]);
});

void test("a completed comparison set with duplicate or missing variants fails closed", () => {
  assert.throws(
    () => comparisonCheckpoint([comparison("B"), comparison("B"), comparison("C")]),
    /MISSING_ISOLATED_COMPARISON_WINDOWS/u,
  );
});

void test("healthy load retains pacing, offered order and the full final inter-arrival interval", async () => {
  const source = clock();
  await offerWindow(plan, 0, source.owner);
  assert.deepEqual(
    source.offered.map((attempt) => attempt.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    source.offered.map((attempt) => attempt.at),
    [0, 1000 / 3, 2000 / 3],
  );
  assert.equal(source.owner.now(), 1000);
});

void test("an already failed window starts no offered work or wait", async () => {
  const source = clock();
  source.stop();
  await offerWindow(plan, 0, source.owner);
  assert.deepEqual(source.offered, []);
  assert.equal(source.owner.now(), 0);
});

void test("a failure delivered during pacing prevents the next dispatch", async () => {
  const source = clock();
  const paused = deferred<undefined>();
  source.owner.pause = () => paused.promise;
  const offering = offerWindow(plan, 0, source.owner);
  await flush();
  source.stop();
  paused.resolve(undefined);
  await offering;
  assert.deepEqual(source.offered, []);
});

void test("first failure stops later offers while the caller retains and joins accepted work", async () => {
  const source = clock();
  const accepted = deferred<undefined>();
  let settled = false;
  source.owner.offer = (attempt) => {
    source.offered.push({ index: attempt.index, at: source.owner.now() });
    source.stop();
    return Promise.resolve();
  };
  const original = accepted.promise.then(() => {
    settled = true;
  });
  await offerWindow(plan, 0, source.owner);
  assert.deepEqual(
    source.offered.map((attempt) => attempt.index),
    [0],
  );
  assert.equal(settled, false);

  accepted.resolve(undefined);
  await original;
  assert.equal(settled, true);
});

void test("a failure in the last offer does not wait out the remaining successful-window gap", async () => {
  const source = clock();
  const record = source.owner.offer.bind(source.owner);
  source.owner.offer = async (attempt) => {
    await record(attempt);
    if (attempt.index === 2) {
      source.stop();
    }
  };
  await offerWindow(plan, 0, source.owner);
  assert.equal(source.offered.length, 3);
  assert.equal(source.owner.now(), 2000 / 3);
});

void test("offering propagates the exact writer failure without dispatching remaining work", async () => {
  const source = clock();
  const failure = new Error("WRITER_FAILED");
  source.owner.offer = () => Promise.reject(failure);
  await assert.rejects(offerWindow(plan, 0, source.owner), (error: unknown) => error === failure);
  assert.deepEqual(source.offered, []);
});

void test("expected cancellation and declared stress rejection keep the original workload active", async () => {
  const source = clock();
  const cancelled: AttemptResult = {
    evidenceVersion: 2,
    rootRequestId: null,
    requestIds: [],
    outcome: "cancelled",
    firstMs: null,
    fullMs: null,
    elapsedMs: 40,
    cancellationFired: true,
    transportClose: "aborted",
    httpBoundaries: 1,
    rows: 0,
    errorCells: 0,
    skippedCells: 0,
    overloadSkippedCells: 0,
  };
  source.owner.offer = (attempt) => {
    source.offered.push({ index: attempt.index, at: source.owner.now() });
    const expected =
      attempt.index === 0
        ? unexpected(cancelled, true, false)
        : unexpected({ ...cancelled, outcome: "rejected", cancellationFired: false }, false, true);
    if (expected) {
      source.stop();
    }
    return Promise.resolve();
  };
  await offerWindow(plan, 0, source.owner);
  assert.equal(source.offered.length, 3);
  assert.equal(source.owner.now(), 1000);
});

void test("failed-window checkpoint retains the complete accepted prefix before close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-window-checkpoint-"));
  const path = join(directory, "journal.jsonl");
  const journal = await Journal.create(path);
  try {
    const first = journal.append({ type: "attempt", index: 0 });
    const second = journal.append({ type: "attempt", index: 1 });
    await journal.checkpoint({ type: "window_checkpoint", status: "failed", attempted: 2 });
    await Promise.all([first, second]);
    const rows = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((row): unknown => JSON.parse(row));
    assert.deepEqual(rows, [
      { type: "attempt", index: 0 },
      { type: "attempt", index: 1 },
      { type: "window_checkpoint", status: "failed", attempted: 2 },
    ]);
  } finally {
    await journal.close();
    await rm(directory, { recursive: true });
  }
});

void test("oversized checkpoint fails closed while preserving previously written evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-window-checkpoint-"));
  const path = join(directory, "journal.jsonl");
  const journal = await Journal.create(path);
  try {
    await journal.append({ type: "attempt", index: 0 });
    await assert.rejects(journal.checkpoint({ value: "x".repeat(65536) }), /BOUNDED_EVIDENCE/u);
    assert.equal(
      await readFile(path, "utf8"),
      JSON.stringify({ type: "attempt", index: 0 }) + "\n",
    );
    await assert.rejects(journal.close(), /EVIDENCE_WRITER_FAILED/u);
  } finally {
    await rm(directory, { recursive: true });
  }
});

void test("checkpointed evidence survives an owned writer process exiting without journal close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-window-checkpoint-"));
  const path = join(directory, "journal.jsonl");
  const module = new URL("./pro/performance/journal.ts", import.meta.url).href;
  const execute = promisify(execFile);
  try {
    await execute(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { Journal } from ${JSON.stringify(module)};
      const journal = await Journal.create(process.argv[1]);
      await journal.append({ type: "attempt", index: 0 });
      await journal.checkpoint({ type: "window_checkpoint", status: "failed" });
      process.exit(0);
    `,
      path,
    ]);
    const rows = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((row): unknown => JSON.parse(row));
    assert.deepEqual(rows, [
      { type: "attempt", index: 0 },
      { type: "window_checkpoint", status: "failed" },
    ]);
  } finally {
    await rm(directory, { recursive: true });
  }
});
