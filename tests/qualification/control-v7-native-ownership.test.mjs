import { activeQualification } from "../pro/active-qualification.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runOwnedControlV7MetadataCase } from "../pro/control-v6-native-v7-barriers.ts";
import { controlV6AncestorGuardSchema } from "../pro/control-v6-native-guards.ts";
import { runGuardedControlV6Native } from "../pro/control-v6-native-fixture.ts";

const generation = "11111111-1111-4111-8111-111111111111";

function fixture({ rollbackError, settlementError } = {}) {
  const events = [];
  const failures = [];
  const phases = new Map();
  let originalSettled = true;
  const boundary = {
    binding: { generation },
    token: { owner: generation, epoch: "1" },
    async renewAtBoundary() {
      events.push("renew");
    },
    async assertOwnershipCheckpoint() {
      assert.fail("The cohesive module owns ownership checkpoints; individual cases own cleanup");
    },
    noteCleanupFailure(stage) {
      failures.push(stage);
    },
    lockOwner: {
      async query(command) {
        events.push(command);

        if (command === "ROLLBACK" && rollbackError) {
          throw rollbackError;
        }

        return { rows: [] };
      },
    },
    observer: {
      async query(request) {
        assert.match(request.text, /^SELECT phase,resource_identity,/u);
        assert.equal(request.values[0], generation);

        return {
          rows: [
            {
              phase: phases.get(request.values[1]),
              resource_identity: null,
              row_hash: "owned-metadata-row",
              xmin: "1",
            },
          ],
        };
      },
    },
    store: {
      healthy: true,
      async begin(token, command, receipt) {
        assert.equal(token, boundary.token);
        assert.match(command, /^[a-f0-9-]{36}$/u);
        phases.set(receipt.operationId, "acquiring");
        events.push("begin");

        return receipt;
      },
      async settle(token, command, receipt, report) {
        assert.equal(token, boundary.token);
        assert.match(command, /^[a-f0-9-]{36}$/u);
        assert.equal(originalSettled, true, "Original work must settle before intent cleanup");
        assert.deepEqual(report, { state: "settled", unknownRemoteOutcomes: 0 });
        events.push("settle");

        if (settlementError) {
          throw settlementError;
        }

        phases.set(receipt.operationId, "settled");
      },
    },
  };

  return {
    boundary,
    events,
    failures,
    phases,
    pendingOriginal() {
      originalSettled = false;
      const deferred = Promise.withResolvers();
      const promise = deferred.promise.then(() => {
        originalSettled = true;
        events.push("original-settled");
      });

      return { promise, resolve: deferred.resolve };
    },
  };
}

test("metadata cleanup rolls back and observes the original before settling its owned intent", async () => {
  const value = fixture();
  const original = value.pendingOriginal();
  const entered = Promise.withResolvers();
  const result = runOwnedControlV7MetadataCase(value.boundary, async (owner) => {
    await owner.begin("v7.native.owned-cleanup");
    await owner.transaction();
    owner.own(original.promise);
    entered.resolve();

    return "completed";
  });
  await entered.promise;
  original.resolve();

  assert.equal(await result, "completed");
  assert.equal(value.phases.size, 1);
  assert.deepEqual([...value.phases.values()], ["settled"]);
  assert.ok(value.events.indexOf("ROLLBACK") < value.events.indexOf("settle"));
  assert.ok(value.events.indexOf("original-settled") < value.events.indexOf("settle"));
  assert.deepEqual(value.failures, []);
});

test("a scenario failure survives successful cleanup of its owned intent", async () => {
  const value = fixture();
  const original = new Error("original scenario failure");

  await assert.rejects(
    runOwnedControlV7MetadataCase(value.boundary, async (owner) => {
      await owner.begin("v7.native.failed-scenario");
      throw original;
    }),
    (error) => error === original,
  );

  assert.deepEqual([...value.phases.values()], ["settled"]);
  assert.deepEqual(value.failures, []);
});

test("rollback failure retains the scenario cause and still observes owned intent cleanup", async () => {
  const rollback = new Error("rollback unconfirmed");
  const original = new Error("original scenario failure");
  const value = fixture({ rollbackError: rollback });

  await assert.rejects(
    runOwnedControlV7MetadataCase(value.boundary, async (owner) => {
      await owner.begin("v7.native.failed-rollback");
      await owner.transaction();
      throw original;
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, original);
      assert.deepEqual(error.errors, [original, rollback]);

      return true;
    },
  );

  assert.deepEqual(value.failures, ["barrier_owner_rollback"]);
  assert.deepEqual([...value.phases.values()], ["settled"]);
});

test("a failed settlement propagates and stops the next metadata scenario", async () => {
  const failure = new Error("settlement unconfirmed");
  const value = fixture({ settlementError: failure });
  let nextStarted = false;

  await assert.rejects(
    (async () => {
      await runOwnedControlV7MetadataCase(value.boundary, async (owner) => {
        await owner.begin("v7.native.failed-settlement");
      });
      nextStarted = true;
    })(),
    (error) => error === failure,
  );

  assert.equal(nextStarted, false);
  assert.deepEqual([...value.phases.values()], ["acquiring"]);
  assert.deepEqual(value.failures, ["barrier_fixture_restore"]);
});

test("combined scenario and settlement failures retain both exact errors", async () => {
  const failure = new Error("settlement unconfirmed");
  const original = new Error("original scenario failure");
  const value = fixture({ settlementError: failure });

  await assert.rejects(
    runOwnedControlV7MetadataCase(value.boundary, async (owner) => {
      await owner.begin("v7.native.combined-failure");
      throw original;
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, original);
      assert.deepEqual(error.errors, [original, failure]);

      return true;
    },
  );
});

test("ancestor guard accepts the current explicit namespace and legacy namespace omission", () => {
  const record = { pid: 42, runId: generation, target: "verification-release" };
  assert.deepEqual(controlV6AncestorGuardSchema.parse(record), record);
  const qualified = { ...record, qualificationSet: activeQualification.qualificationSet };
  assert.deepEqual(controlV6AncestorGuardSchema.parse(qualified), qualified);

  for (const changes of [
    { qualificationSet: "candidate-20261029-rc6" },
    { qualificationSet: "candidate-20261029-rc8" },
    { qualificationSet: null },
    { pid: "42" },
    { runId: "foreign" },
    { unexpected: true },
  ]) {
    assert.equal(
      controlV6AncestorGuardSchema.safeParse({ ...qualified, ...changes }).success,
      false,
    );
  }
});

test("native architecture retains complete history proof before actors and after all clients close", () => {
  const source = runGuardedControlV6Native.toString();
  const preparation = 'await inventory("preparation");';
  const cleanup = 'await inventory("cleanup");';
  const firstInventory = source.indexOf(preparation);
  const finalInventory = source.indexOf(cleanup);
  assert.equal(source.split("await inventory(").length - 1, 2);
  assert.equal(source.split(preparation).length - 1, 1);
  assert.equal(source.split(cleanup).length - 1, 1);
  assert.ok(firstInventory > source.indexOf("async function inventory("));
  assert.ok(firstInventory < source.indexOf("ownedGeneration = generation;"));
  assert.ok(finalInventory > source.indexOf("await store?.close();"));
  assert.ok(finalInventory > source.indexOf("await probe?.close();"));
  assert.ok(finalInventory > source.indexOf("await observer?.end();"));
  assert.ok(finalInventory > source.indexOf("await owner?.end();"));
  assert.ok(finalInventory < source.indexOf("const safeToRelease ="));
  assert.ok(source.indexOf("const safeToRelease =") < source.indexOf("await guards.release();"));

  const inventory = source.slice(source.indexOf("async function inventory("), firstInventory);
  assert.match(inventory, /await history\(\s*temporary,/u);
  assert.ok(inventory.includes("fingerprintQuiescenceGuard(temporary, name, assertReadCustody)"));
  assert.ok(inventory.includes("await withNativeInventoryClient({"));
  assert.ok(inventory.includes("close: () => temporary.end()"));
  assert.ok(inventory.includes("await validatePg18RetiredState("));
  assert.ok(inventory.includes("await controlV6RetiredLedgerFingerprint("));

  const checkpoint = source.slice(
    source.indexOf("async function checkpoint()"),
    source.indexOf("const fixture", source.indexOf("async function checkpoint()")),
  );
  assert.ok(checkpoint.includes("await locksIntact()"));
  assert.ok(checkpoint.includes("budgetExpected"));
  assert.ok(checkpoint.includes("inStageGlobalSqlSample: false"));
  assert.ok(checkpoint.includes("exactBudgetRowsAndXminChecked: true"));

  for (const expensive of [
    "await history(",
    "validatePg18RetiredState(",
    "controlV6RetiredLedgerFingerprint(",
  ]) {
    assert.equal(checkpoint.includes(expensive), false);
  }
});
