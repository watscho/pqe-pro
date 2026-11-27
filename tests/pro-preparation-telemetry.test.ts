import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import type {
  SourceAdapter,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { BoundedTelemetry, type SanitizedSourceTrace } from "../src/telemetry/bounded.ts";
import { type PhaseRecord } from "../src/telemetry/phase.ts";
import {
  preparationTelemetrySnapshotMaxBytes,
  preparationTelemetrySnapshotSchema,
} from "../src/telemetry/preparation-diagnostic.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

function phase(
  telemetry: BoundedTelemetry,
  operationId: string,
  name: PhaseRecord["phase"],
  changes: Partial<PhaseRecord> = {},
): void {
  telemetry.phase({
    requestId: `request-${operationId}`,
    operationId,
    kind: "authorization",
    phase: name,
    outcome: name === "source_dispatch" ? "observed" : "success",
    reason: "none",
    elapsedMs: 1,
    amount: name === "source_dispatch" ? 1 : 0,
    ...changes,
  });
}

function span(
  telemetry: BoundedTelemetry,
  operationId: string,
  name: SanitizedSourceTrace["phase"],
  outcome: SanitizedSourceTrace["outcome"],
  changes: Partial<SanitizedSourceTrace> = {},
): void {
  telemetry.span({
    requestId: `request-${operationId}`,
    operationId,
    sourceId: "postgres",
    kind: "authorization",
    phase: name,
    outcome,
    elapsedMs: 190,
    ...changes,
  });
}

function started(telemetry: BoundedTelemetry, operationId: string): void {
  phase(telemetry, operationId, "source_queue");
  phase(telemetry, operationId, "source_intent_ack");
  phase(telemetry, operationId, "source_dispatch");
}

function terminal(telemetry: BoundedTelemetry, operationId: string): void {
  telemetry.terminal({
    requestId: `request-${operationId}`,
    route: "json",
    transport: "finished",
    logical: "preinitial_failed",
    cleanup: "quarantined",
    elapsedMs: 200,
    rootElapsedMs: null,
    requestedGroups: 0,
  });
}

function retained(telemetry: BoundedTelemetry, index = 0) {
  const record = telemetry.snapshot().preparationDiagnostics.records[index];
  assert.ok(record);
  return record;
}

await test("the first failed preparation survives both rings and receives late original settlement immutably", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  started(telemetry, "first");
  span(telemetry, "first", "logical", "failed");
  const earlier = telemetry.snapshot();
  terminal(telemetry, "first");
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);

  for (let index = 0; index < 40; index++) {
    phase(telemetry, `other-${index}`, "source_queue", { kind: "root" });
    span(telemetry, `other-${index}`, "logical", "success", { kind: "group" });
  }
  phase(telemetry, "first", "source_acquired_ack", { elapsedMs: 205 });
  phase(telemetry, "first", "source_settle_ack", { elapsedMs: 3 });
  span(telemetry, "first", "physical", "settled", { elapsedMs: 240 });

  const snapshot = telemetry.snapshot();
  const record = retained(telemetry);
  assert.equal(snapshot.recentPhases.length, 32);
  assert.equal(snapshot.recentSourceSpans.length, 32);
  assert.equal(
    snapshot.recentPhases.some((point) => point.phase === "source_intent_ack"),
    false,
  );
  assert.equal(
    snapshot.recentSourceSpans.some((point) => point.outcome === "failed"),
    false,
  );
  assert.deepEqual(
    record.phases.map((point) => point.phase),
    [
      "source_queue",
      "source_intent_ack",
      "source_dispatch",
      "source_acquired_ack",
      "source_settle_ack",
    ],
  );
  assert.deepEqual(record.logical, { outcome: "failed", elapsedMs: 190 });
  assert.deepEqual(record.physical, { outcome: "settled", elapsedMs: 240 });
  assert.equal(snapshot.preparationDiagnostics.pending, 0);
  assert.equal(snapshot.preparationDiagnostics.omitted, 0);
  assert.equal(
    preparationTelemetrySnapshotSchema.safeParse(snapshot.preparationDiagnostics).success,
    true,
  );
  assert.equal(earlier.preparationDiagnostics.records[0]?.physical, null);
  assert.equal(earlier.preparationDiagnostics.records[0]?.phases.length, 3);
  for (const value of [
    earlier.preparationDiagnostics,
    earlier.preparationDiagnostics.records,
    record,
    record.phases,
    record.phases[0],
    record.logical,
    record.physical,
  ]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.equal(Reflect.set(record.phases, "0", {}), false);
  assert.equal(snapshot.rejectedTelemetry, 0);
  assert.match(
    telemetry.prometheus(),
    /pqe_source_phase_outcomes_total\{task="authorization",phase="logical",outcome="failed"\} 1/u,
  );
  assert.doesNotMatch(telemetry.prometheus(), /request-first|operationId|postgres/u);
});

await test("the first six failed preparations are never evicted and omitted failures remain bounded", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  for (let index = 0; index < 50; index++) {
    const operationId = `failure-${index}`;
    started(telemetry, operationId);
    span(telemetry, operationId, "logical", "failed");
    span(telemetry, operationId, "physical", "settled");
  }
  const snapshot = telemetry.snapshot().preparationDiagnostics;
  assert.deepEqual(
    snapshot.records.map((record) => record.operationId),
    Array.from({ length: 6 }, (_, index) => `failure-${index}`),
  );
  assert.equal(snapshot.pending, 0);
  assert.equal(snapshot.omitted, 44);
  phase(telemetry, "failure-0", "source_acquired_ack", { elapsedMs: 300 });
  assert.equal(retained(telemetry).phases.at(-1)?.phase, "source_acquired_ack");
  assert.equal(snapshot.records[0]?.phases.length, 3);
});

await test("transient retention caps at 128 and terminals or both original outcomes dispose it", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  for (let index = 0; index < 128; index++) {
    phase(telemetry, `pending-${index}`, "source_queue");
  }
  phase(telemetry, "overflow", "source_queue");
  assert.deepEqual(telemetry.snapshot().preparationDiagnostics, {
    records: [],
    pending: 128,
    omitted: 1,
  });
  terminal(telemetry, "pending-0");
  phase(telemetry, "replacement", "source_queue");
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 128);
  span(telemetry, "replacement", "physical", "settled");
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 128);
  span(telemetry, "replacement", "logical", "success");
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 127);
  for (let index = 1; index < 128; index++) {
    terminal(telemetry, `pending-${index}`);
  }
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);
  assert.equal(telemetry.snapshot().preparationDiagnostics.records.length, 6);
  assert.equal(
    preparationTelemetrySnapshotSchema.safeParse(telemetry.snapshot().preparationDiagnostics)
      .success,
    true,
  );
});

await test("queue and intent rejection retain facts without leaking a transient or fabricating source ACKs", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  phase(telemetry, "queue", "source_queue", { outcome: "rejected", reason: "overloaded" });
  phase(telemetry, "intent", "source_queue");
  phase(telemetry, "intent", "source_intent_ack", { outcome: "failed", reason: "deadline" });
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);
  assert.equal(retained(telemetry).sourceId, null);
  assert.equal(retained(telemetry).logical, null);
  assert.equal(retained(telemetry).physical, null);
  assert.deepEqual(
    retained(telemetry).phases.map((point) => point.phase),
    ["source_queue"],
  );
  assert.deepEqual(
    retained(telemetry, 1).phases.map((point) => point.phase),
    ["source_queue", "source_intent_ack"],
  );
  phase(telemetry, "intent", "source_dispatch");
  span(telemetry, "queue", "physical", "settled");
  assert.equal(retained(telemetry, 1).phases.length, 2);
  assert.equal(retained(telemetry).physical, null);
  assert.equal(telemetry.snapshot().preparationDiagnostics.omitted, 2);
  assert.equal(
    preparationTelemetrySnapshotSchema.safeParse(telemetry.snapshot().preparationDiagnostics)
      .success,
    true,
  );
});

await test("request preparation failure retains a pre-dispatch bundle and late settlement ACK without invented spans", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  phase(telemetry, "before-dispatch", "source_queue", { kind: "identity" });
  phase(telemetry, "before-dispatch", "source_intent_ack", { kind: "identity" });
  phase(telemetry, "before-dispatch", "preparation", {
    kind: "request",
    operationId: null,
    outcome: "failed",
    reason: "deadline",
  });
  terminal(telemetry, "before-dispatch");
  phase(telemetry, "before-dispatch", "source_settle_ack", { kind: "identity" });
  const record = retained(telemetry);
  assert.equal(record.kind, "identity");
  assert.deepEqual(
    record.phases.map((point) => point.phase),
    ["source_queue", "source_intent_ack", "source_settle_ack"],
  );
  assert.equal(record.logical, null);
  assert.equal(record.physical, null);
  assert.equal(record.sourceId, null);
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);
});

await test("retained operation correlation and first observations reject conflicting late evidence", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  started(telemetry, "correlated");
  span(telemetry, "correlated", "logical", "failed");
  const before = JSON.stringify(retained(telemetry));
  phase(telemetry, "correlated", "source_settle_ack", { requestId: "foreign" });
  phase(telemetry, "correlated", "source_settle_ack", { kind: "identity" });
  phase(telemetry, "correlated", "source_queue", { elapsedMs: 2 });
  span(telemetry, "correlated", "physical", "settled", { sourceId: "foreign" });
  span(telemetry, "correlated", "logical", "success");
  assert.equal(JSON.stringify(retained(telemetry)), before);
  assert.equal(telemetry.snapshot().preparationDiagnostics.omitted, 5);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 0);
  span(telemetry, "correlated", "physical", "settled");
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);
});

await test("logical success remains independent of a later failed settlement ACK and physical debt", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  started(telemetry, "late-debt");
  phase(telemetry, "late-debt", "source_acquired_ack");
  span(telemetry, "late-debt", "logical", "success");
  assert.equal(telemetry.snapshot().preparationDiagnostics.records.length, 0);
  phase(telemetry, "late-debt", "source_settle_ack", {
    outcome: "failed",
    reason: "control_unavailable",
    elapsedMs: 20,
  });
  const beforePhysical = telemetry.snapshot().preparationDiagnostics;
  assert.deepEqual(beforePhysical.records[0]?.logical, { outcome: "success", elapsedMs: 190 });
  assert.equal(beforePhysical.records[0]?.physical, null);
  span(telemetry, "late-debt", "physical", "debt", { elapsedMs: 210 });
  const afterPhysical = telemetry.snapshot().preparationDiagnostics;
  assert.deepEqual(afterPhysical.records[0]?.logical, { outcome: "success", elapsedMs: 190 });
  assert.deepEqual(afterPhysical.records[0]?.physical, { outcome: "debt", elapsedMs: 210 });
  assert.equal(afterPhysical.records[0]?.phases.at(-1)?.outcome, "failed");
  assert.equal(afterPhysical.pending, 0);
  assert.equal(afterPhysical.omitted, 0);
  assert.equal(beforePhysical.records[0]?.physical, null);
  assert.equal(preparationTelemetrySnapshotSchema.safeParse(afterPhysical).success, true);
});

await test("actual preparation facade retains the original deferred authority settlement failure and debt", async () => {
  const telemetry = new BoundedTelemetry(["query"]);
  const clock = new ManualClock();
  const acknowledgement = deferred<undefined>();
  const entered = deferred<undefined>();
  const observations: SourceObservation[] = [];
  const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
  const adapter: SourceAdapter = {
    id: "remote",
    kind: "http",
    capacityScope: "local_io",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 1,
    maxBatchSize: 1,
    maxDurationMs: 1000,
    start() {
      return {
        result: Promise.resolve({ ok: true }),
        settled: Promise.resolve(settled),
        cancel() {
          // The metadata-only fixture performs no external work.
        },
      };
    },
  };
  let settlementCalls = 0;
  const sources = new SourceFacades(
    [adapter],
    clock,
    {
      healthy: () => true,
      async begin(context, sourceId) {
        return { generation: "component", sourceId, operationId: context.operationId };
      },
      async acquired() {
        // This metadata-only source acquires no external resource identity.
      },
      async settle() {
        settlementCalls++;
        entered.resolve(undefined);
        await acknowledgement.promise;
        throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", {
          cause: new Error("private-upstream-body"),
        });
      },
    },
    telemetry,
  );
  const context = sources.context(
    callContext({
      clock,
      signal: new AbortController().signal,
      tenantId: "tenant-a",
      kind: "authorization",
      requestId: "actual-preparation",
      operationId: "actual-preparation",
      deadlineAtMs: 1000,
    }),
    { tenantId: "tenant-a", principalId: "principal-a", authScopeVersion: "v1", context: null },
    null,
    ["remote"],
    1,
    (observation) => observations.push(observation),
  );
  const rejected = assert.rejects(
    context.call("remote", {}, z.strictObject({ ok: z.literal(true) })),
    /SOURCE_DEBT/u,
  );
  try {
    await entered.promise;
    await flush();
    assert.equal(telemetry.snapshot().preparationDiagnostics.records.length, 0);
    assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 1);
    assert.equal(sources.snapshot()[0]?.active, 1);
    clock.advance(19);
    acknowledgement.resolve(undefined);
    await rejected;
    const observation = observations[0];
    assert.ok(observation);
    assert.equal((await observation.settlement).state, "debt");
    const record = retained(telemetry);
    assert.equal(record.kind, "authorization");
    assert.equal(record.logical?.outcome, "failed");
    assert.equal(record.physical?.outcome, "debt");
    assert.equal(record.phases.at(-1)?.phase, "source_settle_ack");
    assert.equal(record.phases.at(-1)?.reason, "control_unavailable");
    assert.equal(record.phases.at(-1)?.elapsedMs, 19);
    assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);
    assert.equal(telemetry.snapshot().preparationDiagnostics.omitted, 0);
    assert.equal(settlementCalls, 1);
    assert.equal(sources.snapshot()[0]?.debt, 1);
    assert.equal(
      preparationTelemetrySnapshotSchema.safeParse(telemetry.snapshot().preparationDiagnostics)
        .success,
      true,
    );
    assert.doesNotMatch(JSON.stringify(telemetry.snapshot()), /private-upstream/u);
  } finally {
    acknowledgement.resolve(undefined);
    await Promise.allSettled([rejected]);
    sources.close(context);
  }
});

await test("unknown earlier phases stay absent and non-preparation source operations do not allocate retention", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  phase(telemetry, "partial", "source_acquired_ack", { outcome: "failed", reason: "deadline" });
  span(telemetry, "partial", "logical", "failed");
  const record = retained(telemetry);
  assert.deepEqual(
    record.phases.map((point) => point.phase),
    ["source_acquired_ack"],
  );
  assert.equal(record.physical, null);
  for (const kind of ["root", "group", "startup", "cancel", "probe"] as const) {
    phase(telemetry, kind, "source_queue", { kind });
    span(telemetry, kind, "logical", "failed", { kind });
  }
  assert.equal(telemetry.snapshot().preparationDiagnostics.records.length, 1);
  assert.equal(telemetry.snapshot().preparationDiagnostics.pending, 0);
});

await test("the strict compact schema rejects inconsistent correlation, enum pairs and secret-bearing shapes", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  started(telemetry, "schema");
  span(telemetry, "schema", "logical", "failed");
  const record = retained(telemetry);
  const snapshot = telemetry.snapshot().preparationDiagnostics;
  const point = record.phases[0];
  assert.ok(point);
  const invalid = [
    { ...snapshot, records: [record, record] },
    { ...snapshot, records: [{ ...record, phases: [point, point] }] },
    { ...snapshot, records: [{ ...record, sourceId: null }] },
    { ...snapshot, records: [{ ...record, logical: { outcome: "settled", elapsedMs: 1 } }] },
    {
      ...snapshot,
      records: [
        {
          ...record,
          logical: { outcome: "success", elapsedMs: 1 },
          physical: { outcome: "debt", elapsedMs: 2 },
          phases: [
            { ...point, phase: "source_acquired_ack", outcome: "failed", reason: "deadline" },
          ],
        },
      ],
    },
    {
      ...snapshot,
      records: [{ ...record, phases: [{ ...point, outcome: "success", reason: "deadline" }] }],
    },
    {
      ...snapshot,
      records: [{ ...record, phases: [{ ...point, phase: "source_dispatch", amount: 0 }] }],
    },
    {
      ...snapshot,
      records: [{ ...record, logical: { outcome: "failed", elapsedMs: Number.NaN } }],
    },
    { ...snapshot, records: [{ ...record, credential: "private" }] },
    {
      ...snapshot,
      records: [{ ...record, logical: { outcome: "failed", elapsedMs: 1, rawError: "private" } }],
    },
    { ...snapshot, pending: 129 },
    { ...snapshot, omitted: Number.MAX_SAFE_INTEGER + 1 },
    { ...snapshot, omitted: -1 },
    { ...snapshot, rawBody: "private" },
  ];
  for (const value of invalid) {
    assert.equal(preparationTelemetrySnapshotSchema.safeParse(value).success, false);
  }
  const parsed = preparationTelemetrySnapshotSchema.parse(snapshot);
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.records[0]?.phases[0]));
  assert.ok(Object.isFrozen(parsed.records[0]?.logical));
});

await test("accessor input is rejected before observation and compact schema traversal", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  let getterCalls = 0;
  const rawPhase = {
    requestId: "request",
    operationId: "operation",
    kind: "authorization",
    phase: "source_queue",
    outcome: "success",
    reason: "none",
    elapsedMs: 1,
    amount: 0,
  };
  Object.defineProperty(rawPhase, "outcome", {
    get() {
      getterCalls++;
      return "failed";
    },
  });
  telemetry.phase(rawPhase);
  const rawSpan = {
    requestId: "request",
    operationId: "operation",
    sourceId: "postgres",
    kind: "authorization",
    phase: "logical",
    outcome: "failed",
    elapsedMs: 1,
  };
  Object.defineProperty(rawSpan, "sourceId", {
    get() {
      getterCalls++;
      return "private";
    },
  });
  telemetry.span(rawSpan);
  const nested = { outcome: "failed", elapsedMs: 1 };
  Object.defineProperty(nested, "elapsedMs", {
    get() {
      getterCalls++;
      return 1;
    },
  });
  const rawSnapshot = {
    records: [
      {
        requestId: "request",
        operationId: "operation",
        kind: "authorization",
        sourceId: "postgres",
        phases: [],
        logical: nested,
        physical: null,
      },
    ],
    pending: 0,
    omitted: 0,
  };
  assert.equal(preparationTelemetrySnapshotSchema.safeParse(rawSnapshot).success, false);
  assert.equal(getterCalls, 0);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 2);
  assert.deepEqual(telemetry.snapshot().preparationDiagnostics, {
    records: [],
    pending: 0,
    omitted: 0,
  });
});

await test("maximum compact retention fits its byte bound with saturated omission and bounded phase facts", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  for (let index = 0; index < 6; index++) {
    const operationId = `${index}${"x".repeat(255)}`;
    const requestId = `${index}${"r".repeat(63)}`;
    for (const name of [
      "source_queue",
      "source_intent_ack",
      "source_dispatch",
      "source_acquired_ack",
      "source_settle_ack",
    ] as const) {
      phase(telemetry, operationId, name, { requestId, elapsedMs: 86400000 });
    }
    span(telemetry, operationId, "logical", "failed", {
      requestId,
      sourceId: "s".repeat(128),
      elapsedMs: 86400000,
    });
    span(telemetry, operationId, "physical", "debt", {
      requestId,
      sourceId: "s".repeat(128),
      elapsedMs: 86400000,
    });
  }
  const snapshot = {
    ...telemetry.snapshot().preparationDiagnostics,
    pending: 128,
    omitted: Number.MAX_SAFE_INTEGER,
  };
  assert.equal(snapshot.records.length, 6);
  assert.ok(
    new TextEncoder().encode(JSON.stringify(snapshot)).byteLength <=
      preparationTelemetrySnapshotMaxBytes,
  );
  assert.equal(preparationTelemetrySnapshotSchema.safeParse(snapshot).success, true);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 0);
});

await test("all six preparation source phases retain reservation timing within the existing byte cap", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  const names = [
    "source_queue",
    "source_reservation",
    "source_intent_ack",
    "source_dispatch",
    "source_acquired_ack",
    "source_settle_ack",
  ] as const;

  for (const name of names) {
    phase(telemetry, "reservation", name, { elapsedMs: name === "source_reservation" ? 137 : 1 });
  }
  span(telemetry, "reservation", "logical", "failed");
  span(telemetry, "reservation", "physical", "settled");

  const record = retained(telemetry);
  assert.deepEqual(
    record.phases.map((value) => value.phase),
    names,
  );
  assert.equal(record.phases[1]?.elapsedMs, 137);
  const snapshot = telemetry.snapshot().preparationDiagnostics;
  assert.equal(preparationTelemetrySnapshotSchema.safeParse(snapshot).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= preparationTelemetrySnapshotMaxBytes);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 0);
});

await test("actual source reservation failure records elapsed time before any intent or business dispatch", async () => {
  const clock = new ManualClock();
  const telemetry = new BoundedTelemetry(["query"]);
  let begins = 0;
  let starts = 0;
  const adapter: SourceAdapter = {
    id: "reserved",
    kind: "postgres",
    capacityScope: "local_and_remote",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxBatchSize: 1,
    maxDurationMs: 1000,
    async reserve() {
      clock.value += 137;
      throw new Error("OWNED_RESERVATION_FAILURE");
    },
    start() {
      starts++;
      throw new Error("UNEXPECTED_BUSINESS_DISPATCH");
    },
  };
  const sources = new SourceFacades(
    [adapter],
    clock,
    {
      healthy: () => true,
      async begin() {
        begins++;
        throw new Error("UNEXPECTED_INTENT");
      },
      async acquired() {
        throw new Error("UNEXPECTED_ACQUISITION");
      },
      async settle() {
        throw new Error("UNEXPECTED_SETTLEMENT");
      },
    },
    telemetry,
  );
  const context = sources.context(
    callContext({
      clock,
      signal: new AbortController().signal,
      tenantId: "tenant-a",
      kind: "authorization",
      requestId: "reserve",
      operationId: "reserve",
      deadlineAtMs: 1000,
    }),
    { tenantId: "tenant-a", principalId: "actor", authScopeVersion: "v1", context: null },
    null,
    [adapter.id],
    1,
    () => undefined,
  );

  await assert.rejects(context.call(adapter.id, {}, z.unknown()), /OWNED_RESERVATION_FAILURE/u);
  sources.close(context);

  const record = telemetry
    .snapshot()
    .recentPhases.find((value) => value.phase === "source_reservation");
  assert.equal(record?.elapsedMs, 137);
  assert.equal(record?.outcome, "failed");
  assert.equal(begins, 0);
  assert.equal(starts, 0);
  assert.equal(sources.snapshot()[0]?.active, 0);
  assert.equal(sources.snapshot()[0]?.debt, 0);
});
