import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceReservation,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import type { SourceOperationSettlement } from "../src/execution/application/source-operation-settlement.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { optionalSourcePolicy } from "../src/reference/application/optional-policy.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const identity = Object.freeze({
  serverId: "22222222-2222-4222-8222-222222222222",
  database: "owned_source",
  role: "owned_reader",
  pid: 101,
  backendStart: "2026-10-30 00:00:00+00",
  generation: "11111111-1111-4111-8111-111111111111",
});
const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
const response = z.strictObject({ ok: z.literal(true) });

function fixture(
  options: {
    registered?: boolean;
    legacyAuthority?: boolean;
    reserveGate?: Promise<undefined>;
    beginGate?: Promise<undefined>;
    acquiredGate?: Promise<undefined>;
    resultGate?: Promise<undefined>;
    physicalGate?: Promise<SourceOperationSettlement>;
    operationFailure?: TaskFailure;
    sourceKind?: SourceAdapter["kind"];
    settlementGate?: Promise<undefined>;
    beginFailure?: AuthorityError;
    settlementFailure?: AuthorityError;
    acquired?: "match" | "mismatch" | "omitted" | "mismatch_then_match";
    brokenRelease?: boolean;
  } = {},
) {
  const clock = new ManualClock();
  const controller = new AbortController();
  const events: string[] = [];
  const observations: SourceObservation[] = [];
  const reports: SourceSettlement[] = [];
  let releases = 0;
  let businessCalls = 0;
  let cancellations = 0;
  let enabled = true;

  class LocalAdapter implements SourceAdapter {
    readonly id = "data";
    readonly kind: SourceAdapter["kind"] = options.sourceKind ?? "postgres";
    readonly capacityScope: SourceAdapter["capacityScope"] =
      options.sourceKind === "http" ? "local_io" : "local_and_remote";
    readonly capacity = 1;
    readonly rootReserve = 0;
    readonly maxQueuedTasks = 1;
    readonly maxBatchSize = 1;
    readonly maxDurationMs = 1000;
    #reserved = false;

    featureEnabled(): boolean {
      return enabled;
    }

    async reserve(): Promise<SourceReservation> {
      assert.equal(
        this.#reserved,
        false,
        "Prototype reservation methods keep their adapter receiver",
      );
      this.#reserved = true;
      events.push("reserve");
      if (options.reserveGate) {
        await options.reserveGate;
      }

      return {
        ...(options.registered === false ? {} : { registeredIdentity: identity }),
        start: (_input, context) => this.operation(context),
        release() {
          releases++;
          events.push("release");
          if (options.brokenRelease) {
            throw new Error("BROKEN_RESERVATION_RELEASE");
          }
        },
      };
    }

    start(): SourceOperation {
      throw new Error("RESERVATION_MUST_NOT_BE_BYPASSED");
    }

    operation(context: SourceContext): SourceOperation {
      events.push("start");
      const result = (async () => {
        if (options.acquired !== "omitted") {
          events.push("acquired");
          if (options.acquired === "mismatch_then_match") {
            await assert.rejects(context.acquired({ ...identity, pid: 102 }), TaskFailure);
          }

          await context.acquired(
            options.acquired === "mismatch" ? { ...identity, pid: 102 } : identity,
          );
        }

        if (options.operationFailure) {
          throw options.operationFailure;
        }

        events.push("business");
        businessCalls++;
        if (options.resultGate) {
          await options.resultGate;
        }

        return { ok: true };
      })();

      return {
        result,
        settled: options.physicalGate ?? Promise.resolve(settled),
        cancel() {
          cancellations++;
        },
      };
    }
  }

  const begin = async (context: CallContext, sourceId: string, combined: boolean) => {
    events.push(combined ? "begin_registered" : "begin");
    if (options.beginGate) {
      await options.beginGate;
    }
    if (options.beginFailure) {
      throw options.beginFailure;
    }

    return { generation: identity.generation, sourceId, operationId: context.operationId };
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    begin: (context, sourceId) => begin(context, sourceId, false),
    ...(options.legacyAuthority
      ? {}
      : {
          async beginRegistered(
            context: CallContext,
            sourceId: string,
            registeredIdentity: Readonly<Record<string, string | number>>,
          ) {
            assert.deepEqual(registeredIdentity, identity);
            assert.ok(Object.isFrozen(registeredIdentity));
            return await begin(context, sourceId, true);
          },
        }),
    async acquired() {
      events.push("acquired_rpc");
      if (options.acquiredGate) {
        await options.acquiredGate;
      }
    },
    async settle(_receipt, report) {
      reports.push(report);
      events.push("settle");
      if (options.settlementGate) {
        await options.settlementGate;
      }
      if (options.settlementFailure) {
        throw options.settlementFailure;
      }
    },
  };
  const sources = new SourceFacades(
    [optionalSourcePolicy(new LocalAdapter(), () => true)],
    clock,
    authority,
  );
  const context = sources.context(
    callContext({
      clock,
      signal: controller.signal,
      requestId: "registered-request",
      operationId: "registered-request:root",
      tenantId: "tenant-a",
      kind: "root",
      deadlineAtMs: 1000,
    }),
    { tenantId: "tenant-a", principalId: "principal-a", authScopeVersion: "v1", context: null },
    null,
    ["data"],
    2,
    (observation) => observations.push(observation),
  );

  return {
    clock,
    controller,
    events,
    observations,
    reports,
    sources,
    call: () => context.call("data", {}, response),
    releases: () => releases,
    businessCalls: () => businessCalls,
    cancellations: () => cancellations,
    disable() {
      enabled = false;
    },
  };
}

const unstartedReport: SourceOperationSettlement = {
  state: "settled",
  unknownRemoteOutcomes: 0,
  localDispatch: { state: "not_started", resourceIdentity: identity },
};

for (const legacyAuthority of [false, true]) {
  void test(`an exact no-I/O proof releases a rejected ${legacyAuthority ? "legacy" : "registered"} loan after settlement`, async () => {
    const run = fixture({
      legacyAuthority,
      acquired: "omitted",
      operationFailure: new TaskFailure("CANCELLED"),
      physicalGate: Promise.resolve(unstartedReport),
    });

    await assert.rejects(run.call(), /CANCELLED/u);
    assert.equal((await run.observations[0]?.settlement)?.state, "settled");
    assert.equal(run.businessCalls(), 0);
    assert.equal(run.releases(), 1);
    assert.equal(run.sources.snapshot()[0]?.active, 0);
    assert.equal(run.sources.snapshot()[0]?.debt, 0);
    assert.equal(run.sources.healthy, true);
    assert.deepEqual(run.reports, [{ state: "settled", unknownRemoteOutcomes: 0 }]);
    assert.equal(run.events.includes("acquired_rpc"), false);
  });
}

const malformedUnstartedReport: SourceOperationSettlement = {
  ...settled,
  localDispatch: { state: "not_started", resourceIdentity: identity },
};
assert.ok(malformedUnstartedReport.localDispatch);
Object.defineProperty(malformedUnstartedReport.localDispatch, "state", { value: "started" });

const invalidUnstartedClaims: readonly {
  readonly name: string;
  readonly report: SourceOperationSettlement;
  readonly acquired?: "match" | "mismatch";
  readonly successfulResult?: boolean;
  readonly registered?: boolean;
  readonly sourceKind?: SourceAdapter["kind"];
}[] = [
  { name: "missing proof", report: settled },
  { name: "malformed proof", report: malformedUnstartedReport },
  {
    name: "foreign reserved identity",
    report: {
      ...settled,
      localDispatch: { state: "not_started", resourceIdentity: { ...identity, pid: 102 } },
    },
  },
  { name: "debt report", report: { ...unstartedReport, state: "debt" } },
  {
    name: "unknown remote outcome",
    report: { ...unstartedReport, unknownRemoteOutcomes: 1 },
  },
  {
    name: "physical identity contradicting no I/O",
    report: { ...unstartedReport, resourceIdentity: identity },
  },
  { name: "successful original result", report: unstartedReport, successfulResult: true },
  { name: "already acquired binding", report: unstartedReport, acquired: "match" },
  { name: "mismatched binding", report: unstartedReport, acquired: "mismatch" },
  { name: "missing registered ticket", report: unstartedReport, registered: false },
  { name: "HTTP source claim", report: unstartedReport, sourceKind: "http" },
];

for (const scenario of invalidUnstartedClaims) {
  void test(`a no-I/O claim with ${scenario.name} retains debt and cannot publish`, async () => {
    const run = fixture({
      acquired: scenario.acquired ?? "omitted",
      physicalGate: Promise.resolve(scenario.report),
      ...(scenario.successfulResult ? {} : { operationFailure: new TaskFailure("CANCELLED") }),
      ...(scenario.registered === undefined ? {} : { registered: scenario.registered }),
      ...(scenario.sourceKind === undefined ? {} : { sourceKind: scenario.sourceKind }),
    });

    await assert.rejects(run.call(), TaskFailure);
    assert.equal((await run.observations[0]?.settlement)?.state, "debt");
    assert.equal(run.releases(), 0);
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.debt, 1);
    assert.equal(run.sources.healthy, false);
    assert.equal(run.reports[0]?.state, "debt");
  });
}

void test("a broken local release retains debt after a confirmed no-I/O settlement", async () => {
  const run = fixture({
    acquired: "omitted",
    operationFailure: new TaskFailure("CANCELLED"),
    physicalGate: Promise.resolve(unstartedReport),
    brokenRelease: true,
  });

  await assert.rejects(run.call(), /CANCELLED/u);
  assert.equal((await run.observations[0]?.settlement)?.state, "debt");
  assert.equal(run.releases(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(run.sources.snapshot()[0]?.debt, 1);
});

void test("registered borrowing waits for combined acknowledgement and durable settlement before releasing capacity", async () => {
  const begin = deferred<undefined>();
  const settlement = deferred<undefined>();
  const run = fixture({ beginGate: begin.promise, settlementGate: settlement.promise });
  const result = run.call();
  await flush();
  assert.deepEqual(run.events, ["reserve", "begin_registered"]);
  assert.equal(run.businessCalls(), 0);
  begin.resolve(undefined);
  await flush();
  assert.deepEqual(run.events, [
    "reserve",
    "begin_registered",
    "start",
    "acquired",
    "business",
    "settle",
  ]);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(run.releases(), 0);
  settlement.resolve(undefined);
  assert.deepEqual(await result, { ok: true });
  assert.equal(run.businessCalls(), 1);
  assert.equal(run.releases(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.debt, 0);
  assert.equal((await run.observations[0]?.settlement)?.state, "settled");
});

void test("legacy authorities keep separate intent and acquired commands for a reserved session", async () => {
  const run = fixture({ legacyAuthority: true });
  assert.deepEqual(await run.call(), { ok: true });
  assert.deepEqual(run.events, [
    "reserve",
    "begin",
    "start",
    "acquired",
    "acquired_rpc",
    "business",
    "settle",
    "release",
  ]);
  assert.equal(run.businessCalls(), 1);
});

void test("a vacant reservation uses the tracked acquisition path and waits for its acquired acknowledgement", async () => {
  const acquired = deferred<undefined>();
  const run = fixture({ registered: false, acquiredGate: acquired.promise });
  const result = run.call();
  await flush();
  assert.deepEqual(run.events, ["reserve", "begin", "start", "acquired", "acquired_rpc"]);
  assert.equal(run.businessCalls(), 0);
  acquired.resolve(undefined);
  await result;
  assert.equal(run.businessCalls(), 1);
  assert.equal(run.releases(), 1);
});

void test("a reservation granted after its deadline is released without intent or business dispatch", async () => {
  const reservation = deferred<undefined>();
  const run = fixture({ reserveGate: reservation.promise });
  const rejected = assert.rejects(
    run.call(),
    (error: unknown) => error instanceof TaskFailure && error.code === "DEADLINE_EXCEEDED",
  );
  await flush();
  run.clock.advance(1000);
  reservation.resolve(undefined);
  await rejected;
  assert.deepEqual(run.events, ["reserve", "release"]);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
});

void test("confirmed not-started registered commands release positively unstarted local ownership", async () => {
  const failure = new AuthorityError("not_started", "OVERLOADED");
  const run = fixture({ beginFailure: failure });
  await assert.rejects(run.call(), (error: unknown) => error === failure);
  assert.deepEqual(run.events, ["reserve", "begin_registered", "release"]);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.sources.snapshot()[0]?.debt, 0);
});

void test("cancellation before local reservation completion starts no authority or business work", async () => {
  const reservation = deferred<undefined>();
  const run = fixture({ reserveGate: reservation.promise });
  const rejected = assert.rejects(
    run.call(),
    (error: unknown) => error instanceof TaskFailure && error.code === "CANCELLED",
  );
  await flush();
  run.controller.abort(new TaskFailure("CANCELLED"));
  reservation.resolve(undefined);
  await rejected;
  assert.deepEqual(run.events, ["reserve", "release"]);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
});

void test("feature disable during local reservation prevents new durable intent or business work", async () => {
  const reservation = deferred<undefined>();
  const run = fixture({ reserveGate: reservation.promise });
  const rejected = assert.rejects(
    run.call(),
    (error: unknown) => error instanceof TaskFailure && error.code === "FEATURE_DISABLED",
  );
  await flush();
  run.disable();
  reservation.resolve(undefined);
  await rejected;
  assert.deepEqual(run.events, ["reserve", "release"]);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
});

void test("an uncertain combined acknowledgement retains the reservation and fails subsequent admission closed", async () => {
  const failure = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE");
  const run = fixture({ beginFailure: failure });
  await assert.rejects(run.call(), (error: unknown) => error === failure);
  assert.deepEqual(run.events, ["reserve", "begin_registered"]);
  assert.equal(run.businessCalls(), 0);
  assert.equal(run.releases(), 0);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(run.sources.snapshot()[0]?.debt, 1);
  assert.equal((await run.observations[0]?.settlement)?.state, "debt");
  await assert.rejects(
    run.call(),
    (error: unknown) => error instanceof TaskFailure && error.code === "SOURCE_DEBT",
  );
});

for (const failedSettlement of [false, true]) {
  void test(`late combined acknowledgement ${failedSettlement ? "retains debt after failed compensation" : "releases only after confirmed compensation"}`, async () => {
    const begin = deferred<undefined>();
    const settlement = deferred<undefined>();
    const run = fixture({
      beginGate: begin.promise,
      settlementGate: settlement.promise,
      ...(failedSettlement
        ? { settlementFailure: new AuthorityError("uncertain", "CONTROL_UNAVAILABLE") }
        : {}),
    });
    const rejected = assert.rejects(
      run.call(),
      (error: unknown) => error instanceof TaskFailure && error.code === "DEADLINE_EXCEEDED",
    );
    await flush();
    run.clock.advance(1000);
    begin.resolve(undefined);
    await flush();
    assert.deepEqual(run.events, ["reserve", "begin_registered", "settle"]);
    assert.equal(run.releases(), 0);
    settlement.resolve(undefined);
    await rejected;
    assert.equal(run.businessCalls(), 0);
    assert.equal(run.releases(), failedSettlement ? 0 : 1);
    assert.equal(run.sources.snapshot()[0]?.active, failedSettlement ? 1 : 0);
    assert.equal(run.sources.snapshot()[0]?.debt, failedSettlement ? 1 : 0);
  });
}

for (const acquired of ["mismatch", "omitted", "mismatch_then_match"] as const) {
  void test(`registered ${acquired} identity cannot publish or release physical ownership`, async () => {
    const run = fixture({ acquired });
    await assert.rejects(run.call(), TaskFailure);
    assert.equal((await run.observations[0]?.settlement)?.state, "debt");
    assert.equal(run.releases(), 0);
    assert.equal(run.sources.snapshot()[0]?.active, 1);
    assert.equal(run.sources.snapshot()[0]?.debt, 1);
    assert.equal(run.reports[0]?.state, "debt");
    assert.equal(run.events.includes("acquired_rpc"), false);
  });
}

void test("logical cancellation retains the registered ticket through original physical and metadata settlement", async () => {
  const result = deferred<undefined>();
  const physical = deferred<SourceSettlement>();
  const settlement = deferred<undefined>();
  const run = fixture({
    resultGate: result.promise,
    physicalGate: physical.promise,
    settlementGate: settlement.promise,
  });
  const rejected = assert.rejects(
    run.call(),
    (error: unknown) => error instanceof TaskFailure && error.code === "CANCELLED",
  );
  await flush();
  run.controller.abort(new TaskFailure("CANCELLED"));
  await rejected;
  assert.equal(run.cancellations(), 1);
  assert.equal(run.releases(), 0);
  result.resolve(undefined);
  await flush();
  assert.equal(run.events.includes("settle"), false);
  physical.resolve(settled);
  await flush();
  assert.equal(run.events.includes("settle"), true);
  assert.equal(run.releases(), 0);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  settlement.resolve(undefined);
  assert.equal((await run.observations[0]?.settlement)?.state, "settled");
  assert.equal(run.releases(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 0);
  assert.equal(run.businessCalls(), 1);
});

void test("a broken reservation release retains outer capacity as debt", async () => {
  const run = fixture({ brokenRelease: true });
  await assert.rejects(
    run.call(),
    (error: unknown) => error instanceof TaskFailure && error.code === "SOURCE_DEBT",
  );
  assert.equal(run.releases(), 1);
  assert.equal(run.sources.snapshot()[0]?.active, 1);
  assert.equal(run.sources.snapshot()[0]?.debt, 1);
});

for (const legacyAuthority of [true, false]) {
  for (const changed of [{ pid: 102 }, { backendStart: "2026-10-31 00:00:00+00" }]) {
    void test(`a conflicting final ${Object.keys(changed)[0]} cannot release the ${legacyAuthority ? "legacy" : "registered"} loan`, async () => {
      const run = fixture({
        legacyAuthority,
        physicalGate: Promise.resolve({
          ...settled,
          resourceIdentity: { ...identity, ...changed },
        }),
      });
      await assert.rejects(run.call(), /SOURCE_DEBT/u);
      assert.deepEqual(run.reports, [
        { state: "debt", unknownRemoteOutcomes: 0, resourceIdentity: identity },
      ]);
      assert.equal(run.releases(), 0);
      assert.equal(run.sources.snapshot()[0]?.active, 1);
      assert.equal(run.sources.healthy, false);
    });
  }
}
