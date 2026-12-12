import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { z } from "zod";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import type {
  SourceAdapter,
  SourceSettlement,
  Telemetry,
  CallContext,
} from "../src/execution/application/generic-contracts.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { BoundedTelemetry } from "../src/telemetry/bounded.ts";
import { preDispatchDebtSchema } from "../src/telemetry/pre-dispatch-debt.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
const response = z.strictObject({ ok: z.literal(true) });

function fixture(
  telemetry: Telemetry,
  failure?: AuthorityError,
  options: {
    readonly report?: SourceSettlement;
    readonly strict?: boolean;
    readonly accessors?: boolean;
    readonly beginGate?: Promise<undefined>;
    readonly beginFailure?: Error;
    readonly kind?: CallContext["kind"];
    readonly deadlineAtMs?: number;
  } = {},
) {
  const clock = new ManualClock();
  const acknowledgement = deferred<undefined>();
  const observations: SourceObservation[] = [];
  const reports: SourceSettlement[] = [];
  let settlementCalls = 0;
  let starts = 0;
  let intents = 0;
  let cancellations = 0;
  const adapter: SourceAdapter = {
    id: "remote",
    kind: "http",
    capacityScope: options.strict ? "local_and_remote" : "local_io",
    ...(options.strict
      ? { remoteSettlement: { verified: true as const, maxDurationMs: 500, guardMs: 50 } }
      : {}),
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 1,
    maxBatchSize: 1,
    maxDurationMs: 1000,
    start() {
      starts += 1;

      return {
        result: Promise.resolve({ ok: true }),
        settled: Promise.resolve(options.report ?? settled),
        cancel() {
          cancellations++;
          // The fixture performs no external I/O; acknowledgement owns its metadata settlement.
        },
      };
    },
  };
  class AccessorAdapter implements SourceAdapter {
    readonly id = adapter.id;
    readonly kind = adapter.kind;
    readonly capacity = adapter.capacity;
    readonly rootReserve = adapter.rootReserve;
    readonly maxQueuedTasks = adapter.maxQueuedTasks;
    readonly maxBatchSize = adapter.maxBatchSize;
    readonly remoteSettlement = { verified: true as const, maxDurationMs: 500, guardMs: 50 };
    get capacityScope() {
      return adapter.capacityScope;
    }
    get maxDurationMs() {
      return adapter.maxDurationMs;
    }
    start = adapter.start.bind(adapter);
  }
  const sources = new SourceFacades(
    [options.accessors ? new AccessorAdapter() : adapter],
    clock,
    {
      healthy: () => true,
      async begin(context, sourceId) {
        intents += 1;
        if (options.beginGate) {
          await options.beginGate;
        }

        if (options.beginFailure !== undefined) {
          throw options.beginFailure;
        }

        return { generation: "component", sourceId, operationId: context.operationId };
      },
      async acquired() {
        // This metadata-only fixture acquires no external source resource.
      },
      async settle(_receipt, report) {
        reports.push(report);
        settlementCalls++;
        await acknowledgement.promise;
        if (failure) {
          throw failure;
        }
      },
    },
    telemetry,
  );
  const controller = new AbortController();
  const context = sources.context(
    callContext({
      clock,
      signal: controller.signal,
      tenantId: "tenant-a",
      kind: options.kind ?? "group",
      requestId: "settlement-observation",
      operationId: "settlement-observation",
      deadlineAtMs: options.deadlineAtMs ?? 1000,
    }),
    { tenantId: "tenant-a", principalId: "principal-a", authScopeVersion: "v1", context: null },
    null,
    ["remote"],
    1,
    (observation) => observations.push(observation),
  );
  return {
    clock,
    sources,
    context,
    controller,
    acknowledgement,
    observations,
    reports,
    settlementCalls: () => settlementCalls,
    starts: () => starts,
    intents: () => intents,
    cancellations: () => cancellations,
  };
}

void test("settlement acknowledgement telemetry measures the original pending owner before releasing its source lease", async () => {
  const telemetry = new BoundedTelemetry(["query"]);
  const run = fixture(telemetry);
  const result = run.context.call("remote", {}, response);
  await flush();
  assert.equal(run.settlementCalls(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(
    telemetry.snapshot().recentPhases.some((phase) => phase.phase === "source_settle_ack"),
    false,
  );
  run.clock.advance(17);
  run.acknowledgement.resolve(undefined);
  assert.deepEqual(await result, { ok: true });
  assert.deepEqual(await run.observations[0]?.settlement, settled);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.debt, 0);
  assert.equal(telemetry.snapshot().firstPreDispatchDebt, null);
  const records = telemetry
    .snapshot()
    .recentPhases.filter((phase) => phase.phase === "source_settle_ack");
  assert.equal(records.length, 1);
  assert.equal(records[0]?.elapsedMs, 17);
  assert.equal(records[0]?.outcome, "success");
  assert.equal(records[0]?.reason, "none");
  run.sources.close(run.context);
});

for (const kind of ["authorization", "root", "group"] as const) {
  for (const termination of ["deadline", "parent_abort"] as const) {
    for (const acknowledgementFails of [false, true]) {
      void test(`${kind} ${termination} remains effective while a ${acknowledgementFails ? "failed" : "successful"} settlement acknowledgement is pending`, async () => {
        const acknowledgementFailure = acknowledgementFails
          ? new AuthorityError("uncertain", "CONTROL_UNAVAILABLE")
          : undefined;
        const run = fixture(new BoundedTelemetry(["query"]), acknowledgementFailure, { kind });
        let logicalState = "pending";
        let logicalFailure: unknown;
        const result = run.context.call("remote", {}, response);
        const observedResult = result.then(
          () => {
            logicalState = "fulfilled";
          },
          (error: unknown) => {
            logicalState = "rejected";
            logicalFailure = error;
          },
        );
        await flush();
        const observation = run.observations[0];
        assert.ok(observation);
        let physicallyObserved = false;
        const ownedSettlement = observation.settlement.then((report) => {
          physicallyObserved = true;

          return report;
        });

        try {
          assert.equal(run.settlementCalls(), 1);
          assert.equal(logicalState, "pending");
          assert.equal(physicallyObserved, false);
          assert.equal(getEventListeners(run.controller.signal, "abort").length, 1);

          if (termination === "deadline") {
            run.clock.advance(1000);
          } else {
            run.controller.abort(new TaskFailure("CANCELLED"));
          }
          await flush();

          assert.equal(logicalState, "rejected");
          assert.ok(logicalFailure instanceof TaskFailure);
          assert.equal(
            logicalFailure.code,
            termination === "deadline" ? "UPSTREAM_TIMEOUT" : "CANCELLED",
          );
          assert.equal(physicallyObserved, false);
          assert.equal(run.sources.snapshot()[0]?.active, 1);
          assert.equal(run.sources.snapshot()[0]?.debt, 0);
          assert.equal(run.cancellations(), 0);
        } finally {
          run.acknowledgement.resolve(undefined);
          await observedResult;
          await ownedSettlement;
          run.sources.close(run.context);
        }

        assert.equal(logicalState, "rejected");
        assert.equal((await ownedSettlement).state, acknowledgementFails ? "debt" : "settled");
        assert.equal(run.sources.snapshot()[0]?.active, acknowledgementFails ? 1 : 0);
        assert.equal(run.sources.snapshot()[0]?.debt, acknowledgementFails ? 1 : 0);
        assert.equal(run.sources.healthy, !acknowledgementFails);
        assert.equal(getEventListeners(run.controller.signal, "abort").length, 0);
        assert.equal(run.settlementCalls(), 1);
        assert.equal(run.starts(), 1);
        assert.equal(run.intents(), 1);
        assert.equal(run.cancellations(), 0);
      });
    }
  }
}

for (const completionAtMs of [999, 1000, 1001]) {
  void test(`a delayed timer cannot extend the source deadline for an acknowledgement at ${completionAtMs} ms`, async () => {
    const run = fixture(new BoundedTelemetry(["query"]), undefined, { deadlineAtMs: 2000 });
    const result = run.context.call("remote", {}, response);
    const expected =
      completionAtMs < 1000
        ? result.then((value) => {
            assert.deepEqual(value, { ok: true });
          })
        : assert.rejects(
            result,
            (error: unknown) => error instanceof TaskFailure && error.code === "UPSTREAM_TIMEOUT",
          );
    await flush();
    assert.equal(run.settlementCalls(), 1);
    assert.equal(run.sources.snapshot()[0]?.active, 1);

    // Move monotonic time without delivering scheduled callbacks.
    run.clock.value = completionAtMs;
    run.acknowledgement.resolve(undefined);
    await expected;
    assert.deepEqual(await run.observations[0]?.settlement, settled);
    assert.equal(run.sources.snapshot()[0]?.active, 0);
    assert.equal(run.sources.snapshot()[0]?.debt, 0);
    assert.equal(run.cancellations(), 0);
    assert.equal(getEventListeners(run.controller.signal, "abort").length, 0);
    run.sources.close(run.context);
  });
}

void test("failed metadata acknowledgements retain fail-closed ownership and expose only bounded authority reasons", async () => {
  for (const [code, reason] of [
    ["OVERLOADED", "overloaded"],
    ["CONTROL_UNAVAILABLE", "control_unavailable"],
    ["CONTROL_REJECTED", "control_rejected"],
    ["GENERATION_FENCED", "generation_fenced"],
    ["STALE_AUTHORITY_EPOCH", "stale_authority"],
  ] as const) {
    const telemetry = new BoundedTelemetry(["query"]);
    const failure = new AuthorityError("not_started", code, {
      cause: new Error("private-destination-token-and-raw-database-body"),
    });
    const run = fixture(telemetry, failure);
    const rejected = assert.rejects(run.context.call("remote", {}, response), /SOURCE_DEBT/u);
    await flush();
    run.clock.advance(19);
    run.acknowledgement.resolve(undefined);
    await rejected;
    assert.equal((await run.observations[0]?.settlement)?.state, "debt");
    assert.equal(run.settlementCalls(), 1);
    assert.equal(run.sources.healthy, false);
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.debt, 1);
    assert.equal(telemetry.snapshot().firstPreDispatchDebt, null);
    const records = telemetry
      .snapshot()
      .recentPhases.filter((phase) => phase.phase === "source_settle_ack");
    assert.equal(records.length, 1);
    assert.equal(records[0]?.elapsedMs, 19);
    assert.equal(records[0]?.reason, reason);
    assert.equal(records[0]?.outcome, code === "OVERLOADED" ? "rejected" : "failed");
    assert.equal(telemetry.snapshot().rejectedTelemetry, 0);
    assert.doesNotMatch(
      JSON.stringify(telemetry.snapshot()) + telemetry.prometheus(),
      /private|destination-token|raw-database/u,
    );
    run.sources.close(run.context);
  }
});

function debtObserver(throws = false) {
  const candidates: unknown[] = [];
  const telemetry: Telemetry = {
    emit() {
      // This fixture observes only the bounded pre-dispatch candidate.
    },
    preDispatchDebt(raw) {
      candidates.push(raw);
      if (throws) {
        throw new Error("OBSERVER_MUST_NOT_REPLACE_OWNERSHIP_FAILURE");
      }
    },
  };

  return { telemetry, candidates };
}

const commandDiagnostic = {
  rpcOutcome: "timeout",
  rpcElapsedMs: 200,
  lookupOutcome: "missing",
  lookupElapsedMs: 13,
} as const;

for (const origin of ["authority", "other"] as const) {
  void test(`unconfirmed ${origin} begin emits exactly its pre-dispatch operation while preserving original failure and debt`, async () => {
    const observer = debtObserver();
    const failure =
      origin === "authority"
        ? new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", {
            cause: new Error("private-destination-token"),
            diagnostic: commandDiagnostic,
          })
        : new Error("private-unclassified-error-body");
    const run = fixture(observer.telemetry, undefined, {
      beginFailure: failure,
      kind: "authorization",
    });

    await assert.rejects(
      run.context.call("remote", {}, response),
      (error: unknown) => error === failure,
    );

    assert.deepEqual(await run.observations[0]?.settlement, {
      state: "debt",
      unknownRemoteOutcomes: 0,
    });
    assert.equal(run.starts(), 0);
    assert.equal(run.intents(), 1);
    assert.equal(run.settlementCalls(), 0);
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.debt, 1);
    assert.equal(run.sources.healthy, false);
    assert.equal(observer.candidates.length, 1);
    assert.deepEqual(preDispatchDebtSchema.parse(observer.candidates[0]), {
      requestId: "settlement-observation",
      operationId: "settlement-observation:1",
      sourceId: "remote",
      kind: "authorization",
      branch: "begin_unconfirmed",
      receiptKnown: false,
      authority:
        origin === "authority"
          ? {
              disposition: "uncertain",
              code: "CONTROL_UNAVAILABLE",
              diagnostic: commandDiagnostic,
            }
          : null,
    });
    assert.doesNotMatch(JSON.stringify(observer.candidates), /private|token|error-body/u);
    run.sources.close(run.context);
  });
}

void test("throwing pre-dispatch telemetry cannot replace an unconfirmed begin error or release its lease", async () => {
  const observer = debtObserver(true);
  const failure = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE");
  const run = fixture(observer.telemetry, undefined, { beginFailure: failure });

  await assert.rejects(
    run.context.call("remote", {}, response),
    (error: unknown) => error === failure,
  );

  assert.equal(observer.candidates.length, 1);
  assert.equal(preDispatchDebtSchema.parse(observer.candidates[0]).authority?.diagnostic, null);
  assert.equal((await run.observations[0]?.settlement)?.state, "debt");
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(run.sources.snapshot()[0]?.debt, 1);
  assert.equal(run.starts(), 0);
  assert.equal(run.settlementCalls(), 0);
  run.sources.close(run.context);
});

for (const code of [
  "OVERLOADED",
  "CONTROL_UNAVAILABLE",
  "CONTROL_REJECTED",
  "GENERATION_FENCED",
  "STALE_AUTHORITY_EPOCH",
] as const) {
  void test(`known-not-started ${code} begin releases its source lease without a pre-dispatch debt candidate`, async () => {
    const observer = debtObserver();
    const failure = new AuthorityError("not_started", code);
    const run = fixture(observer.telemetry, undefined, { beginFailure: failure });

    await assert.rejects(
      run.context.call("remote", {}, response),
      (error: unknown) => error === failure,
    );

    assert.deepEqual(await run.observations[0]?.settlement, settled);
    assert.equal(observer.candidates.length, 0);
    assert.equal(run.sources.snapshot()[0]?.active, 0);
    assert.equal(run.sources.snapshot()[0]?.debt, 0);
    assert.equal(run.starts(), 0);
    assert.equal(run.intents(), 1);
    assert.equal(run.settlementCalls(), 0);
    assert.equal(run.sources.healthy, true);
    run.sources.close(run.context);
  });
}

for (const throwingObserver of [false, true]) {
  void test(`late begin settlement failure emits its actual authority error with telemetry ${throwingObserver ? "throwing" : "observing"}`, async () => {
    const observer = debtObserver(throwingObserver);
    const intent = deferred<undefined>();
    const original = new TaskFailure("PREPARATION_TIMEOUT");
    const settlementDiagnostic = {
      ...commandDiagnostic,
      rpcOutcome: "server",
      lookupOutcome: "rejected",
    };
    const settlementFailure = new AuthorityError("uncertain", "CONTROL_REJECTED", {
      cause: new Error("private-settlement-body"),
      diagnostic: settlementDiagnostic,
    });
    const run = fixture(observer.telemetry, settlementFailure, {
      beginGate: intent.promise,
      kind: "authorization",
    });
    const rejected = assert.rejects(
      run.context.call("remote", {}, response),
      (error: unknown) => error === original,
    );
    await flush();
    assert.equal(run.intents(), 1);
    assert.equal(run.starts(), 0);
    run.controller.abort(original);
    run.clock.advance(1000);
    intent.resolve(undefined);
    await flush();

    assert.equal(run.context.signal.aborted, true);
    assert.equal(run.settlementCalls(), 1);
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.debt, 0);
    assert.equal(observer.candidates.length, 0);
    run.acknowledgement.resolve(undefined);
    await rejected;

    assert.deepEqual(await run.observations[0]?.settlement, {
      state: "debt",
      unknownRemoteOutcomes: 0,
    });
    assert.equal(observer.candidates.length, 1);
    assert.deepEqual(preDispatchDebtSchema.parse(observer.candidates[0]), {
      requestId: "settlement-observation",
      operationId: "settlement-observation:1",
      sourceId: "remote",
      kind: "authorization",
      branch: "late_begin_settlement_unconfirmed",
      receiptKnown: true,
      authority: {
        disposition: "uncertain",
        code: "CONTROL_REJECTED",
        diagnostic: settlementDiagnostic,
      },
    });
    assert.equal(run.starts(), 0);
    assert.equal(run.intents(), 1);
    assert.equal(run.settlementCalls(), 1);
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.debt, 1);
    assert.doesNotMatch(JSON.stringify(observer.candidates), /private|settlement-body/u);
    run.sources.close(run.context);
  });
}

void test("successful compensating settlement after late begin ACK and request abort releases without a debt hook", async () => {
  const observer = debtObserver();
  const intent = deferred<undefined>();
  const original = new TaskFailure("PREPARATION_TIMEOUT");
  const run = fixture(observer.telemetry, undefined, {
    beginGate: intent.promise,
    kind: "authorization",
  });
  const rejected = assert.rejects(
    run.context.call("remote", {}, response),
    (error: unknown) => error === original,
  );
  await flush();
  run.controller.abort(original);
  run.clock.advance(1000);
  intent.resolve(undefined);
  await flush();

  assert.equal(run.settlementCalls(), 1);
  assert.equal(run.starts(), 0);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(observer.candidates.length, 0);
  run.acknowledgement.resolve(undefined);
  await rejected;

  assert.deepEqual(await run.observations[0]?.settlement, settled);
  assert.equal(observer.candidates.length, 0);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.debt, 0);
  assert.equal(run.sources.healthy, true);
  assert.equal(run.intents(), 1);
  assert.equal(run.settlementCalls(), 1);
  run.sources.close(run.context);
});

void test("a throwing settlement observer cannot repeat metadata work or retain a positively settled lease", async () => {
  const run = fixture({
    emit() {
      // This fixture needs only the phase observer.
    },
    phase(event) {
      if (event.phase === "source_settle_ack") {
        throw new Error("OBSERVER_FAILED");
      }
    },
  });
  const result = run.context.call("remote", {}, response);
  await flush();
  run.acknowledgement.resolve(undefined);
  assert.deepEqual(await result, { ok: true });
  assert.equal((await run.observations[0]?.settlement)?.state, "settled");
  assert.equal(run.settlementCalls(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.debt, 0);
  run.sources.close(run.context);
});

for (const strict of [true, false]) {
  void test(`an unknown remote outcome with local settlement ${strict ? "retains strict debt" : "releases local capacity"}`, async () => {
    const report: SourceSettlement = {
      state: "settled",
      unknownRemoteOutcomes: 1,
      resourceIdentity: { operationId: "held" },
    };
    const run = fixture(new BoundedTelemetry(["query"]), undefined, { strict, report });
    const result = run.context.call("remote", {}, response);
    await flush();
    const expected = { ...report, state: strict ? "debt" : "settled" };
    run.acknowledgement.resolve(undefined);
    if (strict) {
      await assert.rejects(result, /SOURCE_DEBT/u);
    } else {
      assert.deepEqual(await result, { ok: true });
    }
    assert.deepEqual(run.reports, [expected]);
    assert.deepEqual(await run.observations[0]?.settlement, expected);
    const snapshot = run.sources.snapshot()[0];
    assert.equal(snapshot?.active, strict ? 1 : 0);
    assert.equal(snapshot?.debt, strict ? 1 : 0);
    assert.equal(snapshot?.unknownRemoteOutcomes, 1);
    assert.equal(run.sources.healthy, !strict);
    run.sources.close(run.context);
  });
}

void test("class accessors preserve strict capacity scope and the duration cap", async () => {
  const run = fixture(new BoundedTelemetry(["query"]), undefined, {
    strict: true,
    accessors: true,
    report: { state: "settled", unknownRemoteOutcomes: 1 },
  });
  assert.throws(() => run.sources.validate("remote", 1, 1001), /SOURCE_PLAN_EXCEEDS_CAPABILITY/u);
  run.acknowledgement.resolve(undefined);
  await assert.rejects(run.context.call("remote", {}, response), /SOURCE_DEBT/u);
  assert.equal(run.reports[0]?.state, "debt");
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(run.sources.snapshot()[0]?.debt, 1);
  run.sources.close(run.context);
});
void test("a failed timer after intent acknowledgement settles the unstarted operation", async (t) => {
  const run = fixture(new BoundedTelemetry(["query"]));
  t.mock.method(run.clock, "schedule", () => {
    throw new Error("TIMER_CREATION_FAILED");
  });
  run.acknowledgement.resolve(undefined);
  await assert.rejects(run.context.call("remote", {}, response), /TIMER_CREATION_FAILED/u);
  assert.equal(run.intents(), 1);
  assert.equal(run.starts(), 0);
  assert.deepEqual(run.reports, [settled]);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.deepEqual(await run.observations[0]?.settlement, settled);
  run.sources.close(run.context);
});
