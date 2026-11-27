import assert from "node:assert/strict";
import test from "node:test";
import type { OperationAuthority } from "../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import { deferred } from "../src/execution/application/task-boundary.ts";
import { physicalFailureSchema } from "../src/execution/domain/physical-failure.ts";
import { ManualClock } from "./helpers.ts";

const generation = "11111111-1111-4111-8111-111111111111";

for (const disposition of ["not_started", "uncertain"] as const) {
  for (const kind of ["startup", "cancel", "probe"] as const) {
    void test(`physical ${kind} records ${disposition} begin without dispatching adapter work`, async () => {
      const clock = new ManualClock();
      const error = Object.assign(new AuthorityError(disposition, "CONTROL_UNAVAILABLE"), {
        credential: "PRIVATE_CREDENTIAL",
        query: "PRIVATE_SQL",
      });
      let begins = 0;
      const authority: OperationAuthority = {
        healthy: () => true,
        async begin() {
          begins++;
          clock.advance(40);
          throw error;
        },
        async acquired() {
          assert.fail("A rejected intent cannot acquire a source");
        },
        async settle() {
          assert.fail("An unconfirmed begin has no receipt to settle");
        },
      };
      const physical = new PhysicalOperations(authority, clock, generation);
      const result = await physical.run("data", kind, 200, async () => {
        assert.fail("The original begin did not grant adapter work");
      });

      assert.equal(result.state, disposition === "uncertain" ? "debt" : "settled");
      assert.equal(begins, 1);
      assert.deepEqual(physical.snapshot(), {
        active: 0,
        debt: disposition === "uncertain" ? 1 : 0,
      });
      assert.deepEqual(physical.firstFailure, {
        version: 1,
        operationId: `${generation}:${kind}:1`,
        sourceId: `data.${kind}`,
        kind,
        stage: "begin",
        elapsedMs: 40,
        remainingMs: 160,
        workStarted: false,
        identityKnown: false,
        cause: "authority",
        authorityDisposition: disposition,
        authorityCode: "CONTROL_UNAVAILABLE",
      });
      const first = physical.firstFailure;
      assert.equal(Object.isFrozen(first), true);
      assert.doesNotMatch(JSON.stringify(first), /PRIVATE|credential|query|stack/u);

      await physical.run("data", kind, 200, async () => {
        assert.fail("No subsequent begin granted adapter work");
      });
      assert.equal(physical.firstFailure, first);
      assert.equal(begins, disposition === "uncertain" ? 1 : 2);
    });
  }
}

void test("a committed begin with a late lost acknowledgement remains owned until original rejection", async () => {
  const clock = new ManualClock();
  const entered = deferred<undefined>();
  const resume = deferred<undefined>();
  let intentCommitted = false;
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin() {
      intentCommitted = true;
      entered.resolve(undefined);
      await resume.promise;
      throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE");
    },
    async acquired() {
      assert.fail("No receipt was acknowledged");
    },
    async settle() {
      assert.fail("No receipt was acknowledged");
    },
  };
  const physical = new PhysicalOperations(authority, clock, generation);
  const pending = physical.run("data", "startup", 200, async () => {
    assert.fail("A persisted intent without acknowledgement does not dispatch work");
  });
  await entered.promise;
  clock.advance(250);
  assert.equal(intentCommitted, true);
  assert.deepEqual(physical.snapshot(), { active: 1, debt: 0 });
  assert.equal(physical.firstFailure, null);

  resume.resolve(undefined);
  assert.equal((await pending).state, "debt");
  assert.deepEqual(physical.snapshot(), { active: 0, debt: 1 });
  const witness = physicalFailureSchema.parse(physical.firstFailure);
  assert.equal(witness.stage, "begin");
  assert.equal(witness.elapsedMs, 250);
  assert.equal(witness.remainingMs, -50);
  assert.equal(witness.workStarted, false);
});

void test("physical failure records reject impossible ownership and authority states", async () => {
  const clock = new ManualClock();
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin() {
      throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE");
    },
    async acquired() {
      assert.fail("No acknowledged intent exists");
    },
    async settle() {
      assert.fail("No acknowledged intent exists");
    },
  };
  const physical = new PhysicalOperations(authority, clock, generation);
  await physical.run("data", "startup", 200, async () => {
    assert.fail("No acknowledged intent exists");
  });
  const record = physical.firstFailure;
  assert.ok(record);

  for (const change of [
    { workStarted: true },
    { identityKnown: true },
    { authorityCode: null },
    { authorityDisposition: null },
    { cause: "other" },
    { elapsedMs: Infinity },
    { remainingMs: NaN },
    { rawError: "PRIVATE" },
  ]) {
    assert.equal(physicalFailureSchema.safeParse({ ...record, ...change }).success, false);
  }
});
