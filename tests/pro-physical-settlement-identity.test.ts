import assert from "node:assert/strict";
import test from "node:test";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import type {
  OperationAuthority,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import type { Clock } from "../src/execution/application/ports.ts";
import { deferred } from "../src/execution/application/task-boundary.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const clock: Clock = {
  now: () => 0,
  schedule() {
    throw new Error("PHYSICAL_IDENTITY_RETENTION_MUST_NOT_CREATE_TIMERS");
  },
};
const identity = {
  serverId: "22222222-2222-4222-8222-222222222222",
  database: "owned_test",
  role: "owned_reader",
  pid: 102,
  backendStart: "2026-10-27 00:00:00+00",
  generation,
};

for (const kind of ["startup", "probe", "cancel"] as const) {
  void test(`physical ${kind} retains known identity after acquisition acknowledgement rejection`, async () => {
    const calls: string[] = [];
    const reports: SourceSettlement[] = [];
    const authority: OperationAuthority = {
      healthy: () => true,
      async begin(context, sourceId) {
        calls.push("begin");
        assert.equal(sourceId, `data.${kind}`);
        return { generation, operationId: context.operationId, sourceId };
      },
      acquired() {
        calls.push("acquired");
        return Promise.reject(new AuthorityError("not_started", "OVERLOADED"));
      },
      async settle(_receipt, report) {
        calls.push("settle");
        reports.push(report);
      },
    };
    const physical = new PhysicalOperations(authority, clock, generation);
    let businessStarted = false;
    const result = await physical.run("data", kind, 200, async (context) => {
      await context.acquired(identity);
      businessStarted = true;
      return { state: "settled", value: "unexpected" };
    });
    assert.equal(businessStarted, false);
    assert.deepEqual(calls, ["begin", "acquired", "settle"]);
    assert.equal(result.state, "debt");
    assert.deepEqual(reports, [
      { state: "debt", unknownRemoteOutcomes: 0, resourceIdentity: identity },
    ]);
    assert.equal(Object.isFrozen(reports[0]?.resourceIdentity), true);
    assert.deepEqual(physical.snapshot(), { active: 0, debt: 1 });
    assert.equal(physical.healthy, false);
    const witness = physical.firstFailure;
    assert.ok(witness);
    assert.equal(witness.stage, "acquired_ack");
    assert.equal(witness.workStarted, true);
    assert.equal(witness.identityKnown, true);
    assert.equal(witness.authorityDisposition, "not_started");
    assert.equal(witness.authorityCode, "OVERLOADED");
  });
}

void test("physical identity snapshot survives caller mutation while its acknowledgement is pending", async () => {
  const entered = deferred<undefined>();
  const resume = deferred<undefined>();
  const reports: SourceSettlement[] = [];
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      return { generation, operationId: context.operationId, sourceId };
    },
    async acquired(_receipt, value) {
      assert.notEqual(value, identity);
      assert.equal(Object.isFrozen(value), true);
      entered.resolve(undefined);
      await resume.promise;
    },
    async settle(_receipt, report) {
      reports.push(report);
    },
  };
  const physical = new PhysicalOperations(authority, clock, generation);
  const mutable = { ...identity };
  const pending = physical.run("data", "probe", 200, async (context) => {
    await context.acquired(mutable);
    return { state: "settled", value: "observed" };
  });
  await entered.promise;
  mutable.pid = 999;
  resume.resolve(undefined);
  assert.deepEqual(await pending, { state: "settled", value: "observed" });
  assert.deepEqual(reports, [
    { state: "settled", unknownRemoteOutcomes: 0, resourceIdentity: identity },
  ]);
  assert.deepEqual(physical.snapshot(), { active: 0, debt: 0 });
  assert.equal(physical.firstFailure, null);
});

void test("physical settlement without acquisition keeps the legacy report and acknowledgement uncertainty charged", async () => {
  const reports: SourceSettlement[] = [];
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      return { generation, operationId: context.operationId, sourceId };
    },
    acquired() {
      throw new Error("NO_ACQUISITION_EXPECTED");
    },
    settle(_receipt, report) {
      reports.push(report);
      return Promise.reject(new AuthorityError("uncertain", "CONTROL_UNAVAILABLE"));
    },
  };
  const physical = new PhysicalOperations(authority, clock, generation);
  const result = await physical.run("data", "cancel", 200, () =>
    Promise.resolve({ state: "settled", value: undefined }),
  );
  assert.deepEqual(reports, [{ state: "settled", unknownRemoteOutcomes: 0 }]);
  assert.equal(result.state, "debt");
  assert.deepEqual(physical.snapshot(), { active: 0, debt: 1 });
  const witness = physical.firstFailure;
  assert.ok(witness);
  assert.equal(witness.stage, "settle");
  assert.equal(witness.workStarted, true);
  assert.equal(witness.identityKnown, false);
  assert.equal(witness.authorityDisposition, "uncertain");
});
