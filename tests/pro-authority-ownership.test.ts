import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  AuthorityError,
  authorityCommandDiagnosticSchema,
} from "../src/execution/application/authority-error.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import type { OperationReceipt } from "../src/execution/application/generic-contracts.ts";
import { commandHash } from "../src/execution/infrastructure/coordination/command-hash.ts";
import { providerOperationId } from "../src/execution/infrastructure/http/operation-identity.ts";
import { fixture, generation, serverId } from "./authority-transport-fixture.ts";

function httpIntent(operationId: string) {
  return {
    capacityScope: "local_and_remote",
    providerId: serverId,
    generation,
    operationId: providerOperationId(generation, operationId),
  };
}

for (const kind of ["cancel", "probe"] as const) {
  void test(
    "canonical " + kind + " cleanup admission precedes an earlier queued business intent",
    async (t) => {
      const value = await fixture(t);
      value.holdBegins();
      const holding = value.authority.begin(
        { ...value.context, operationId: "priority:holding" },
        "data",
      );
      await setImmediate();
      const newer = value.authority.begin(
        { ...value.context, operationId: "priority:new" },
        "data",
      );
      const cleanupId = generation + ":" + kind + ":1";
      const cleanup = value.authority.begin(
        { ...value.context, operationId: cleanupId, kind },
        "data." + kind,
      );
      const completed = Promise.all([holding, newer, cleanup]);
      await setImmediate();

      assert.deepEqual(
        value.beginInputs.map((command) => command.body.operationId),
        ["priority:holding", cleanupId],
      );

      value.acknowledgeBegin();
      await setImmediate();
      value.acknowledgeBegin();
      await setImmediate();
      value.acknowledgeBegin();
      const receipts = await completed;

      for (const receipt of receipts) {
        await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
      }

      value.authority.close();
      assert.equal(value.openRequests(), 0);
      assert.equal(value.timers.size, 0);
    },
  );
}

for (const registered of [false, true]) {
  const label = registered ? "registered" : "ordinary";

  void test(
    "a missing-first lookup preserves a late " + label + " begin receipt for cleanup",
    async (t) => {
      const value = await fixture(t, { registeredBorrow: registered });
      value.holdBegins();
      let settled = false;
      let attempt: Promise<OperationReceipt>;

      if (registered) {
        assert.ok(value.authority.beginRegistered);
        attempt = value.authority.beginRegistered(value.context, "data", value.identity);
      } else {
        attempt = value.authority.begin(value.context, "data");
      }

      const observed = attempt.then((receipt) => {
        settled = true;
        return receipt;
      });
      await setImmediate();
      value.advance(200);
      await setImmediate();

      assert.equal(settled, false);
      assert.equal(value.lookupInputs.length, 1);
      assert.equal(value.openRequests(), 1);

      value.advance(40);
      value.acknowledgeBegin();
      const receipt = await observed;

      assert.throws(() => value.context.throwIfExpired(), TaskFailure);
      assert.equal(value.authority.healthy(), true);
      assert.equal(value.requests.filter((request) => request.kind === "lookup").length, 1);
      assert.equal(
        value.requests.filter(
          (request) => request.kind === (registered ? "begin_registered" : "begin"),
        ).length,
        1,
      );
      assert.equal(value.requests.find((request) => request.kind === "lookup")?.budget, "250");

      await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
      value.authority.close();

      assert.equal(value.openRequests(), 0);
      assert.equal(value.timers.size, 0);
    },
  );
}

for (const registered of [false, true]) {
  const label = registered ? "registered" : "ordinary";

  for (const replyKind of ["committed original", "not-started original", "committed lookup"]) {
    for (const recoveredAt of [449, 450, 451]) {
      void test(
        "absolute recovery cutoff for " +
          label +
          " begin, " +
          replyKind +
          ", at " +
          String(recoveredAt) +
          " ms with delayed timer callbacks",
        async (t) => {
          const value = await fixture(t, { registeredBorrow: registered });
          const lookupReply = replyKind === "committed lookup";
          value.holdBegins();

          if (lookupReply) {
            value.lookupMode("pending");
          }

          let attempt: Promise<OperationReceipt>;

          if (registered) {
            assert.ok(value.authority.beginRegistered);
            attempt = value.authority.beginRegistered(value.context, "data", value.identity);
          } else {
            attempt = value.authority.begin(value.context, "data");
          }

          const observation = attempt.then(
            (receipt) => ({ state: "committed" as const, receipt }),
            (error: unknown) => ({ state: "rejected" as const, error }),
          );
          await setImmediate();
          value.advance(200);
          await setImmediate();

          assert.equal(value.lookupInputs.length, 1);
          assert.ok([...value.timers.values()].includes(450));
          value.elapseWithoutTimers(recoveredAt - 200);
          assert.ok([...value.timers.values()].includes(450));

          if (lookupReply) {
            value.acknowledgeLookup({
              generation,
              operationId: value.context.operationId,
              sourceId: "data",
            });
          } else if (replyKind === "not-started original") {
            value.acknowledgeBegin("not_started");
          } else {
            value.acknowledgeBegin();
          }

          const result = await observation;
          const commandKind = registered ? "begin_registered" : "begin";

          assert.throws(() => value.context.throwIfExpired(), TaskFailure);
          assert.equal(value.requests.filter((request) => request.kind === "lookup").length, 1);
          assert.equal(value.requests.filter((request) => request.kind === commandKind).length, 1);

          if (recoveredAt >= 450) {
            const lookupOutcome = lookupReply ? "timeout" : "missing";

            assert.ok(result.state === "rejected");
            assert.ok(result.error instanceof AuthorityError);
            assert.equal(result.error.disposition, "uncertain");
            assert.equal(result.error.diagnostic?.rpcOutcome, "timeout");
            assert.equal(result.error.diagnostic?.lookupOutcome, lookupOutcome);
            assert.equal(value.authority.healthy(), false);
            assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
            assert.equal(value.requests.filter((request) => request.kind === "settle").length, 0);
          } else if (replyKind === "not-started original") {
            assert.ok(result.state === "rejected");
            assert.ok(result.error instanceof AuthorityError);
            assert.equal(result.error.disposition, "not_started");
            assert.equal(result.error.code, "OVERLOADED");
            assert.equal(value.authority.healthy(), true);
            value.authority.close();
          } else {
            assert.ok(result.state === "committed");
            assert.equal(result.receipt.operationId, value.context.operationId);
            assert.equal(value.authority.healthy(), true);
            await value.authority.settle(result.receipt, {
              state: "settled",
              unknownRemoteOutcomes: 0,
            });
            value.authority.close();
          }

          assert.equal(value.requests.filter((request) => request.kind === "acquired").length, 0);
          assert.equal(value.openRequests(), 0);
          assert.equal(value.timers.size, 0);
        },
      );
    }
  }
}

void test("a late explicit not-started reply resolves missing-first lookup without inventing debt", async (t) => {
  const value = await fixture(t);
  value.holdBegins();
  const rejected = assert.rejects(
    value.authority.begin(value.context, "data"),
    (error: unknown) =>
      error instanceof AuthorityError &&
      error.disposition === "not_started" &&
      error.code === "OVERLOADED",
  );
  await setImmediate();
  value.advance(200);
  await setImmediate();

  assert.equal(value.lookupInputs.length, 1);
  assert.equal(value.openRequests(), 1);

  value.advance(40);
  value.acknowledgeBegin("not_started");
  await rejected;
  value.authority.close();

  assert.equal(value.openRequests(), 0);
  assert.equal(value.timers.size, 0);
  assert.equal(value.requests.filter((request) => request.kind === "settle").length, 0);
});

void test("an unconfirmed original response exhausts the prior 200 plus 250 ms envelope and retains debt", async (t) => {
  const value = await fixture(t);
  value.holdBegins();
  let settled = false;
  const rejected = assert.rejects(
    value.authority.begin(value.context, "data"),
    (error: unknown) => {
      assert.ok(error instanceof AuthorityError);
      assert.equal(error.disposition, "uncertain");
      assert.equal(error.diagnostic?.rpcOutcome, "timeout");
      assert.equal(error.diagnostic?.lookupOutcome, "missing");
      assert.equal(error.diagnostic?.lookupElapsedMs, 0);
      settled = true;
      return true;
    },
  );
  await setImmediate();
  value.advance(200);
  await setImmediate();
  value.advance(249);
  await setImmediate();

  assert.equal(settled, false);
  assert.equal(value.openRequests(), 1);

  value.advance(1);
  await rejected;

  assert.equal(value.authority.healthy(), false);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  assert.equal(value.lookupInputs.length, 1);
  assert.equal(value.openRequests(), 0);
  assert.equal(value.timers.size, 0);
});

void test("a mismatched late original reply cannot recover a missing committed outcome", async (t) => {
  const value = await fixture(t);
  value.holdBegins();
  const rejected = assert.rejects(
    value.authority.begin(value.context, "data"),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  await setImmediate();
  value.advance(200);
  await setImmediate();
  value.advance(40);
  value.acknowledgeBegin("mismatched_reply");
  await rejected;

  assert.equal(value.authority.healthy(), false);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  assert.equal(value.lookupInputs.length, 1);
  assert.equal(value.openRequests(), 0);
  assert.equal(value.timers.size, 0);
});

void test("strict HTTP acquisition reuses the committed intent and still requires settlement", async (t) => {
  const value = await fixture(t);
  const intent = httpIntent(value.context.operationId);
  const receipt = await value.authority.begin(value.context, "delivery", intent);
  assert.equal(Object.isFrozen(receipt), true);
  intent.providerId = "44444444-4444-4444-8444-444444444444";
  await value.authority.acquired(receipt, httpIntent(value.context.operationId));
  await value.authority.acquired(receipt, httpIntent(value.context.operationId));
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin"],
  );
  assert.deepEqual(value.beginInputs[0]?.body.intent, httpIntent(value.context.operationId));
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);

  await value.authority.settle(receipt, {
    state: "settled",
    unknownRemoteOutcomes: 0,
    resourceIdentity: httpIntent(value.context.operationId),
  });
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "settle"],
  );
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("lost HTTP intent acknowledgement resolves once through the committed outcome", async (t) => {
  const value = await fixture(t, { beginMode: "lost" });
  value.lookupMode("found");
  const receipt = await value.authority.begin(
    value.context,
    "delivery",
    httpIntent(value.context.operationId),
  );
  await value.authority.acquired(receipt, httpIntent(value.context.operationId));
  const command = value.beginInputs[0];
  assert.ok(command);
  assert.equal(value.beginInputs.length, 1);
  assert.deepEqual(
    value.requests.map((request) => request.budget),
    ["500", "200", "250"],
  );
  assert.equal(value.lookupInputs[0]?.commandId, command.commandId);
  assert.equal(value.lookupInputs[0]?.hash, commandHash(command.kind, command.body));
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "lookup"],
  );
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  value.authority.close();
});

for (const change of [
  { generation: "44444444-4444-4444-8444-444444444444" },
  { providerId: "44444444-4444-4444-8444-444444444444" },
  { operationId: "a".repeat(64) },
  { extra: "unknown" },
]) {
  void test(`HTTP intent scope corruption is rejected before a control RPC: ${JSON.stringify(change)}`, async (t) => {
    const value = await fixture(t);
    await assert.rejects(
      value.authority.begin(value.context, "delivery", {
        ...httpIntent(value.context.operationId),
        ...change,
      }),
      (error: unknown) => error instanceof AuthorityError && error.disposition === "not_started",
    );
    assert.deepEqual(
      value.requests.map((request) => request.kind),
      ["boot"],
    );
    assert.equal(value.authority.healthy(), true);
    value.authority.close();
  });
}

void test("mutating an exposed grant cannot expand prebound provider admission", async (t) => {
  const value = await fixture(t);
  const allocation = value.authority.grant.allocations[0];
  assert.ok(allocation);
  const foreign = "44444444-4444-4444-8444-444444444444";
  allocation.serverId = foreign;
  await assert.rejects(
    value.authority.begin(value.context, "delivery", {
      ...httpIntent(value.context.operationId),
      providerId: foreign,
    }),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "not_started",
  );
  assert.equal(value.beginInputs.length, 0);
  value.authority.close();
});

for (const change of [
  { generation: "44444444-4444-4444-8444-444444444444" },
  { providerId: "44444444-4444-4444-8444-444444444444" },
  { operationId: "a".repeat(64) },
  { capacityScope: "local_io" },
  { extra: "unknown" },
]) {
  void test(`HTTP acquisition mismatch retains ownership and fences authority: ${JSON.stringify(change)}`, async (t) => {
    const value = await fixture(t);
    const intent = httpIntent(value.context.operationId);
    const receipt = await value.authority.begin(value.context, "delivery", intent);
    await assert.rejects(
      value.authority.acquired(receipt, { ...intent, ...change }),
      (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
    );
    assert.deepEqual(
      value.requests.map((request) => request.kind),
      ["boot", "begin"],
    );
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    assert.equal(value.timers.size, 0);
  });
}

void test("a prebound acquisition cannot use another source's receipt", async (t) => {
  const value = await fixture(t);
  const intent = httpIntent(value.context.operationId);
  const receipt = await value.authority.begin(value.context, "delivery", intent);
  await assert.rejects(
    value.authority.acquired({ ...receipt, sourceId: "foreign" }, intent),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.equal(value.authority.healthy(), false);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
});

void test("local-only intent continues to issue the ordinary acquired command", async (t) => {
  const value = await fixture(t);
  const intent = { capacityScope: "local_io", operationId: "local", generation };
  const receipt = await value.authority.begin(value.context, "local", intent);
  await value.authority.acquired(receipt, intent);
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "acquired", "settle"],
  );
  value.authority.close();
});

void test("uncertain prebound HTTP settlement cannot release tracked ownership", async (t) => {
  const value = await fixture(t);
  const intent = httpIntent(value.context.operationId);
  const receipt = await value.authority.begin(value.context, "delivery", intent);
  await value.authority.acquired(receipt, intent);
  value.settlementMode("lost");
  value.lookupMode("lost");
  await assert.rejects(
    value.authority.settle(receipt, {
      state: "settled",
      unknownRemoteOutcomes: 0,
      resourceIdentity: intent,
    }),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.equal(value.authority.healthy(), false);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "settle", "lookup"],
  );
});

void test("pending and acknowledged operation IDs cannot be overwritten", async (t) => {
  const value = await fixture(t, { registeredBorrow: true });
  value.holdBegins();
  const first = value.authority.begin(value.context, "data");
  await setImmediate();
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  await assert.rejects(value.authority.begin(value.context, "other"), AuthorityError);
  assert.ok(value.authority.beginRegistered);
  await assert.rejects(
    value.authority.beginRegistered(value.context, "data", value.identity),
    AuthorityError,
  );
  value.acknowledgeBegin();
  const receipt = await first;
  await assert.rejects(value.authority.begin(value.context, "other"), AuthorityError);
  assert.equal(value.beginInputs.length, 1);
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  value.authority.close();
});

void test("authority admission settles existing ownership before an earlier queued new intent", async (t) => {
  const value = await fixture(t);
  const acquiredReceipt = await value.authority.begin(
    { ...value.context, operationId: "priority:acquired" },
    "data",
  );
  const settlingReceipt = await value.authority.begin(
    { ...value.context, operationId: "priority:settling" },
    "data",
  );
  value.mode("pending");
  const acquired = value.authority.acquired(acquiredReceipt, value.identity);
  await setImmediate();
  value.holdBegins();
  const holding = value.authority.begin(
    { ...value.context, operationId: "priority:holding" },
    "data",
  );
  await setImmediate();
  const requestsBeforeRelease = value.requests.length;
  const newer = value.authority.begin({ ...value.context, operationId: "priority:new" }, "data");
  const settling = value.authority.settle(settlingReceipt, {
    state: "settled",
    unknownRemoteOutcomes: 0,
  });
  const completed = Promise.allSettled([acquired, holding, newer, settling]);
  await setImmediate();
  assert.equal(value.requests.length, requestsBeforeRelease);

  value.acknowledgeBegin();
  const holdingReceipt = await holding;
  await setImmediate();
  value.acknowledge();
  await acquired;
  await settling;
  await setImmediate();
  const dispatched = value.requests.slice(requestsBeforeRelease).map((request) => request.kind);
  value.acknowledgeBegin();
  const receipts = [acquiredReceipt, holdingReceipt, await newer];
  await completed;
  await Promise.all(
    receipts.map((receipt) =>
      value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 }),
    ),
  );
  assert.deepEqual(dispatched, ["settle", "begin"]);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("pending plus acknowledged authority ownership stays within 32 slots", async (t) => {
  const value = await fixture(t);
  value.holdBegins();
  const starts = Array.from({ length: 32 }, (_, index) =>
    value.authority.begin({ ...value.context, operationId: `capacity:${index}` }, "data"),
  );
  await setImmediate();
  await assert.rejects(
    value.authority.begin({ ...value.context, operationId: "capacity:overflow" }, "data"),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "not_started",
  );
  for (let index = 0; index < 32; index++) {
    value.acknowledgeBegin();
    await setImmediate();
  }

  const receipts = await Promise.all(starts);
  await assert.rejects(
    value.authority.begin({ ...value.context, operationId: "capacity:overflow" }, "data"),
    AuthorityError,
  );
  await Promise.all(
    receipts.map((receipt) =>
      value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 }),
    ),
  );
  assert.equal(value.beginInputs.length, 32);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

for (const [field, other] of [
  ["generation", "44444444-4444-4444-8444-444444444444"],
  ["operationId", "another-operation"],
  ["sourceId", "another-source"],
] as const) {
  void test(`ordinary begin rejects a foreign ${field} receipt as uncertain`, async (t) => {
    const value = await fixture(t, {
      beginReceiptReply: {
        generation,
        operationId: "owned-request:authorization",
        sourceId: "data",
        [field]: other,
      },
    });
    await assert.rejects(
      value.authority.begin(value.context, "data"),
      (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
    );
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  });
}

void test("unconfirmed HTTP begin acknowledgement retains authority ownership", async (t) => {
  const value = await fixture(t, { beginMode: "lost" });
  value.lookupMode("lost");
  await assert.rejects(
    value.authority.begin(value.context, "delivery", httpIntent(value.context.operationId)),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "lookup"],
  );
  assert.equal(value.authority.healthy(), false);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
});

void test("a prebound HTTP identity remains recorded after logical expiry without a new resource grant", async (t) => {
  const value = await fixture(t);
  const intent = httpIntent(value.context.operationId);
  const receipt = await value.authority.begin(value.context, "delivery", intent);
  value.advance(201);
  await value.authority.acquired(receipt, intent);
  assert.throws(() => value.context.throwIfExpired(), TaskFailure);
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin"],
  );
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  value.authority.close();
});

void test("control task budget is encoded after local admission, not before it queues", async (t) => {
  const value = await fixture(t);
  value.holdBegins();
  const first = value.authority.begin(value.context, "data");
  await setImmediate();
  const second = value.authority.begin({ ...value.context, operationId: "queued-root" }, "data");
  value.advance(60);
  value.acknowledgeBegin();
  const firstReceipt = await first;
  await setImmediate();
  const latest = value.requests.at(-1);
  assert.equal(latest?.kind, "begin");
  assert.equal(latest?.budget, "140");
  value.acknowledgeBegin();
  const secondReceipt = await second;
  await value.authority.settle(firstReceipt, { state: "settled", unknownRemoteOutcomes: 0 });
  await value.authority.settle(secondReceipt, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.equal(value.requests.at(-1)?.budget, "500");
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("legacy authority clients expose no registered-borrow capability", async (t) => {
  const value = await fixture(t);
  assert.equal(value.authority.beginRegistered, undefined);
  value.authority.close();
});

void test("enabled authority clients bind one combined command and retain its context until settlement", async (t) => {
  const value = await fixture(t, { registeredBorrow: true });
  assert.ok(value.authority.beginRegistered);
  const receipt = await value.authority.beginRegistered(value.context, "data", value.identity);
  assert.deepEqual(receipt, {
    generation,
    sourceId: "data",
    operationId: value.context.operationId,
  });
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin_registered"],
  );
  assert.deepEqual(value.registeredInputs[0]?.body.identity, value.identity);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin_registered", "settle"],
  );
  value.authority.close();
});

void test("lost registered acknowledgement resolves by committed lookup without replaying dispatch", async (t) => {
  const value = await fixture(t, { registeredBorrow: true, registeredMode: "lost" });
  value.lookupMode("found");
  assert.ok(value.authority.beginRegistered);
  const receipt = await value.authority.beginRegistered(value.context, "data", value.identity);
  const command = value.registeredInputs[0];
  assert.ok(command);
  assert.equal(value.registeredInputs.length, 1);
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin_registered", "lookup"],
  );
  assert.equal(value.lookupInputs[0]?.commandId, command.commandId);
  assert.equal(value.lookupInputs[0]?.hash, commandHash(command.kind, command.body));
  assert.equal(receipt.operationId, value.context.operationId);
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  value.authority.close();
});

void test("unconfirmed registered acknowledgement fences client ownership without replay", async (t) => {
  const value = await fixture(t, { registeredBorrow: true, registeredMode: "lost" });
  assert.ok(value.authority.beginRegistered);
  await assert.rejects(
    value.authority.beginRegistered(value.context, "data", value.identity),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.equal(value.registeredInputs.length, 1);
  assert.equal(value.lookupInputs.length, 1);
  assert.equal(value.authority.healthy(), false);
  assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
});

void test("confirmed registered rejection creates no client ownership or outcome lookup", async (t) => {
  const value = await fixture(t, { registeredBorrow: true, registeredMode: "not_started" });
  assert.ok(value.authority.beginRegistered);
  await assert.rejects(
    value.authority.beginRegistered(value.context, "data", value.identity),
    (error: unknown) =>
      error instanceof AuthorityError &&
      error.disposition === "not_started" &&
      error.code === "OVERLOADED",
  );
  assert.equal(value.lookupInputs.length, 0);
  assert.equal(value.authority.healthy(), true);
  value.authority.close();
});

for (const [label, invalidReceipt] of [
  [
    "foreign generation",
    {
      generation: "44444444-4444-4444-8444-444444444444",
      sourceId: "data",
      operationId: "owned-request:authorization",
    },
  ],
  [
    "foreign source",
    { generation, sourceId: "foreign-source", operationId: "owned-request:authorization" },
  ],
  ["foreign operation", { generation, sourceId: "data", operationId: "foreign-operation" }],
  [
    "unknown fields",
    {
      generation,
      sourceId: "data",
      operationId: "owned-request:authorization",
      privateContext: "forbidden",
    },
  ],
] as const) {
  void test(`registered receipt with ${label} retains uncertain client ownership`, async (t) => {
    const value = await fixture(t, {
      registeredBorrow: true,
      registeredReceiptReply: invalidReceipt,
    });
    assert.ok(value.authority.beginRegistered);
    await assert.rejects(
      value.authority.beginRegistered(value.context, "data", value.identity),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "uncertain" &&
        error.code === "CONTROL_UNAVAILABLE",
    );
    assert.equal(value.authority.healthy(), false);
    assert.equal(value.registeredInputs.length, 1);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
  });
}

void test("expired registered intents receive no control resource grant", async (t) => {
  const value = await fixture(t, { registeredBorrow: true });
  value.advance(200);
  assert.ok(value.authority.beginRegistered);
  await assert.rejects(
    value.authority.beginRegistered(value.context, "data", value.identity),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "not_started",
  );
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot"],
  );
  assert.equal(value.lookupInputs.length, 0);
  value.authority.close();
});

void test("owned acquisition and settlement retain a client RPC lane while new intents queue", async (t) => {
  const value = await fixture(t);
  const owned = await value.authority.begin(value.context, "data");
  value.holdBegins();

  const first = value.authority.begin({ ...value.context, operationId: "new-first" }, "data");
  const second = value.authority.begin({ ...value.context, operationId: "new-second" }, "data");
  await setImmediate();
  assert.equal(value.requests.filter((request) => request.kind === "begin").length, 2);

  await value.authority.acquired(owned, value.identity);
  await value.authority.settle(owned, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "begin", "acquired", "settle"],
  );

  value.acknowledgeBegin();
  const firstReceipt = await first;
  await setImmediate();
  value.acknowledgeBegin();
  const secondReceipt = await second;
  await value.authority.settle(firstReceipt, { state: "settled", unknownRemoteOutcomes: 0 });
  await value.authority.settle(secondReceipt, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.equal(
    value.requests.some((request) => request.kind === "lookup"),
    false,
  );
  assert.equal(value.timers.size, 0);
  assert.doesNotThrow(() => value.authority.close());
});

void test("an expired logical task cannot begin a new durable acquisition intent", async (t) => {
  const value = await fixture(t);
  value.advance(200);
  await assert.rejects(
    value.authority.begin(value.context, "data"),
    (error: unknown) =>
      error instanceof AuthorityError &&
      error.disposition === "not_started" &&
      error.code === "OVERLOADED" &&
      error.diagnostic === undefined,
  );
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot"],
  );
  assert.equal(value.authority.healthy(), true);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("an owned resource identity can finish registration after logical expiry without granting business work", async (t) => {
  const value = await fixture(t);
  const receipt = await value.authority.begin(value.context, "data");
  value.advance(250);
  value.mode("pending");
  const registration = value.authority.acquired(receipt, value.identity);
  await setImmediate();
  assert.equal(value.requests.filter((request) => request.kind === "acquired").length, 1);
  value.advance(499);
  value.acknowledge();
  await registration;
  assert.throws(
    () => value.context.throwIfExpired(),
    (error: unknown) => error instanceof TaskFailure && error.code === "DEADLINE_EXCEEDED",
  );
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "acquired", "settle"],
  );
  assert.equal(value.authority.healthy(), true);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

for (const mode of ["pending", "lost"] as const) {
  void test(`owned identity ${mode === "pending" ? "bookkeeping timeout" : "lost acknowledgement"} retains uncertain ownership without mutation replay`, async (t) => {
    const value = await fixture(t);
    const receipt = await value.authority.begin(value.context, "data");
    value.advance(250);
    value.mode(mode);
    const registration = value.authority.acquired(receipt, value.identity);
    const rejected = assert.rejects(
      registration,
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "uncertain" &&
        error.code === "CONTROL_UNAVAILABLE",
    );
    await setImmediate();
    if (mode === "pending") {
      value.advance(500);
    }
    await rejected;
    assert.deepEqual(
      value.requests.map((request) => request.kind),
      ["boot", "begin", "acquired", "lookup"],
    );
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    assert.equal(value.timers.size, 0);
  });
}

for (const code of ["STALE_AUTHORITY_EPOCH", "GENERATION_FENCED"] as const) {
  void test(`expired-task identity registration still respects ${code}`, async (t) => {
    const value = await fixture(t);
    const receipt = await value.authority.begin(value.context, "data");
    value.advance(250);
    value.mode(code);
    await assert.rejects(
      value.authority.acquired(receipt, value.identity),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === code &&
        error.diagnostic === undefined,
    );
    assert.deepEqual(
      value.requests.map((request) => request.kind),
      ["boot", "begin", "acquired"],
    );
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    assert.equal(value.timers.size, 0);
  });
}

for (const [mode, expected] of [
  ["pending", "timeout"],
  ["lost", "transport"],
  ["server", "server"],
  ["rejected", "rejected"],
  ["malformed", "malformed"],
  ["invalid_json", "malformed"],
  ["mismatched_reply", "mismatched_reply"],
  ["uncertain_reply", "uncertain_reply"],
] as const) {
  void test(`authority client preserves ${mode}/${expected} RPC facts separately from a missing lookup`, async (t) => {
    const value = await fixture(t);
    const receipt = await value.authority.begin(value.context, "data");
    value.mode(mode);
    const original = value.authority.acquired(receipt, value.identity);
    const rejected = assert.rejects(original, (error: unknown) => {
      assert.ok(error instanceof AuthorityError);
      assert.equal(error.disposition, "uncertain");
      assert.equal(error.code, "CONTROL_UNAVAILABLE");
      assert.deepEqual(authorityCommandDiagnosticSchema.parse(error.diagnostic), {
        rpcOutcome: expected,
        rpcElapsedMs: mode === "pending" ? 500 : 0,
        lookupOutcome: "missing",
        lookupElapsedMs: 0,
      });
      assert.equal(Object.isFrozen(error.diagnostic), true);
      assert.doesNotMatch(JSON.stringify(error.diagnostic), /private|token|rpc-body|https/u);

      return true;
    });
    if (mode === "pending") {
      await setImmediate();
      value.advance(500);
    }
    await rejected;

    const acquired = value.requests.find((request) => request.kind === "acquired");
    assert.ok(acquired);
    assert.deepEqual(value.lookupInputs, [
      {
        generation,
        commandId: acquired.commandId,
        hash: commandHash("acquired", { receipt, identity: value.identity }),
        requiresActive: true,
      },
    ]);
    assert.deepEqual(
      value.requests.map((request) => request.kind),
      ["boot", "begin", "acquired", "lookup"],
    );
    assert.equal(value.requests.at(-1)?.commandId, acquired.commandId);
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    assert.equal(value.timers.size, 0);
  });
}

for (const [mode, expected] of [
  ["pending", "timeout"],
  ["lost", "transport"],
  ["server", "server"],
  ["rejected", "rejected"],
  ["malformed", "malformed"],
  ["invalid_json", "malformed"],
  ["mismatched_reply", "mismatched_reply"],
] as const) {
  void test(`authority client retains transport RPC failure plus ${mode}/${expected} lookup facts`, async (t) => {
    const value = await fixture(t);
    const receipt = await value.authority.begin(value.context, "data");
    value.mode("lost");
    value.lookupMode(mode);
    const rejected = assert.rejects(
      value.authority.acquired(receipt, value.identity),
      (error: unknown) => {
        assert.ok(error instanceof AuthorityError);
        assert.deepEqual(authorityCommandDiagnosticSchema.parse(error.diagnostic), {
          rpcOutcome: "transport",
          rpcElapsedMs: 0,
          lookupOutcome: expected,
          lookupElapsedMs: mode === "pending" ? 250 : 0,
        });
        assert.doesNotMatch(JSON.stringify(error.diagnostic), /private|token|lookup-body|https/u);

        return true;
      },
    );
    if (mode === "pending") {
      await setImmediate();
      value.advance(250);
    }
    await rejected;

    assert.deepEqual(
      value.requests.map((request) => request.kind),
      ["boot", "begin", "acquired", "lookup"],
    );
    assert.equal(value.lookupInputs.length, 1);
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    assert.equal(value.timers.size, 0);
  });
}

for (const kind of ["acquired", "settle"] as const) {
  void test(`successful lookup recovers the original ${kind} command after logical abort without mutation replay`, async (t) => {
    const value = await fixture(t);
    const receipt = await value.authority.begin(value.context, "data");
    if (kind === "settle") {
      await value.authority.acquired(receipt, value.identity);
      value.settlementMode("lost");
    } else {
      value.mode("lost");
    }
    value.lookupMode("found");
    value.controller.abort(new TaskFailure("CANCELLED"));
    value.advance(250);

    if (kind === "acquired") {
      await value.authority.acquired(receipt, value.identity);
      await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
    } else {
      await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
    }

    assert.equal(value.context.signal.aborted, true);
    assert.equal(value.lookupInputs[0]?.requiresActive, kind !== "settle");
    assert.equal(value.lookupInputs.length, 1);
    assert.deepEqual(
      value.requests.map((request) => request.kind),
      kind === "acquired"
        ? ["boot", "begin", "acquired", "lookup", "settle"]
        : ["boot", "begin", "acquired", "settle", "lookup"],
    );
    const mutation = value.requests.find((request) => request.kind === kind);
    assert.ok(mutation);
    assert.equal(value.lookupInputs[0]?.commandId, mutation.commandId);
    assert.equal(value.authority.healthy(), true);
    assert.equal(value.timers.size, 0);
    assert.doesNotThrow(() => value.authority.close());
  });
}

void test("authority bookkeeping keeps the independent 500ms RPC and fresh 250ms lookup deadlines after request abort", async (t) => {
  const value = await fixture(t);
  const receipt = await value.authority.begin(value.context, "data");
  value.controller.abort(new TaskFailure("CANCELLED"));
  value.advance(250);
  value.mode("pending");
  value.lookupMode("pending");
  let observed = false;
  const rejected = assert.rejects(
    value.authority.acquired(receipt, value.identity),
    (error: unknown) => {
      observed = true;
      assert.ok(error instanceof AuthorityError);
      assert.deepEqual(error.diagnostic, {
        rpcOutcome: "timeout",
        rpcElapsedMs: 500,
        lookupOutcome: "timeout",
        lookupElapsedMs: 250,
      });

      return true;
    },
  );
  await setImmediate();
  assert.deepEqual([...value.timers.values()], [750]);
  value.advance(499);
  await setImmediate();
  assert.equal(observed, false);
  assert.equal(value.lookupInputs.length, 0);
  value.advance(1);
  await setImmediate();
  assert.deepEqual([...value.timers.values()], [1000]);
  assert.equal(value.lookupInputs.length, 1);
  value.advance(249);
  await setImmediate();
  assert.equal(observed, false);
  value.advance(1);
  await rejected;

  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "acquired", "lookup"],
  );
  assert.equal(value.requests.at(-1)?.atMs, 750);
  assert.equal(value.timers.size, 0);
});

void test("a lookup acknowledgement at 249ms can settle ownership despite an already aborted request", async (t) => {
  const value = await fixture(t);
  const receipt = await value.authority.begin(value.context, "data");
  value.controller.abort(new TaskFailure("CANCELLED"));
  value.advance(250);
  value.mode("lost");
  value.lookupMode("pending");
  const registration = value.authority.acquired(receipt, value.identity);
  await setImmediate();
  assert.deepEqual([...value.timers.values()], [500]);
  value.advance(249);
  value.acknowledgeLookup();
  await registration;
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });

  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot", "begin", "acquired", "lookup", "settle"],
  );
  assert.equal(value.authority.healthy(), true);
  assert.equal(value.timers.size, 0);
  assert.doesNotThrow(() => value.authority.close());
});

for (const registered of [false, true]) {
  const label = registered ? "registered" : "ordinary";

  for (const readyAt of [200, 201, 451]) {
    void test(`${label} TLS readiness at ${readyAt}ms proves no HTTP dispatch without lookup or debt`, async (t) => {
      const value = await fixture(t, { registeredBorrow: registered });
      value.holdTls();
      let operation: Promise<OperationReceipt>;
      if (registered) {
        assert.ok(value.authority.beginRegistered);
        operation = value.authority.beginRegistered(value.context, "data", value.identity);
      } else {
        operation = value.authority.begin(value.context, "data");
      }
      const rejected = assert.rejects(
        operation,
        (error: unknown) =>
          error instanceof AuthorityError &&
          error.disposition === "not_started" &&
          error.code === "OVERLOADED" &&
          error.diagnostic === undefined,
      );
      await setImmediate();
      value.elapseWithoutTimers(readyAt);
      value.releaseTls();
      await rejected;

      assert.deepEqual(
        value.requests.map((request) => request.kind),
        ["boot"],
      );
      assert.equal(value.lookupInputs.length, 0);
      assert.equal(value.openRequests(), 0);
      assert.equal(value.timers.size, 0);
      assert.equal(value.authority.healthy(), true);
      value.authority.close();
    });
  }

  void test(`${label} metadata budget is encoded after TLS wait rather than at request construction`, async (t) => {
    const value = await fixture(t, { registeredBorrow: registered });
    value.holdTls();
    let operation: Promise<OperationReceipt>;
    if (registered) {
      assert.ok(value.authority.beginRegistered);
      operation = value.authority.beginRegistered(value.context, "data", value.identity);
    } else {
      operation = value.authority.begin(value.context, "data");
    }
    await setImmediate();
    value.elapseWithoutTimers(199);
    value.releaseTls();
    const receipt = await operation;
    const request = value.requests.at(-1);
    assert.ok(request);
    assert.equal(request.budget, "1");
    assert.equal(request.atMs, 199);
    assert.equal(value.lookupInputs.length, 0);
    await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
    assert.equal(value.openRequests(), 0);
    assert.equal(value.timers.size, 0);
    value.authority.close();
  });

  for (const reply of ["success", "not_started"] as const) {
    void test(
      `${label} ${reply} original closes an unused pending lookup without waiting for its cutoff`,
      { timeout: 1000 },
      async (t) => {
        const value = await fixture(t, { registeredBorrow: registered });
        value.holdBegins();
        value.lookupMode("pending");
        let operation: Promise<OperationReceipt>;
        if (registered) {
          assert.ok(value.authority.beginRegistered);
          operation = value.authority.beginRegistered(value.context, "data", value.identity);
        } else {
          operation = value.authority.begin(value.context, "data");
        }
        const observed = operation.then(
          (receipt) => ({ receipt, error: undefined }),
          (error: unknown) => ({ receipt: undefined, error }),
        );
        await setImmediate();
        value.advance(200);
        await setImmediate();
        assert.equal(value.lookupInputs.length, 1);
        value.elapseWithoutTimers(1);
        value.acknowledgeBegin(reply);
        const result = await observed;
        if (reply === "success") {
          assert.ok(result.receipt);
          await value.authority.settle(result.receipt, {
            state: "settled",
            unknownRemoteOutcomes: 0,
          });
        } else {
          assert.ok(result.error instanceof AuthorityError);
          assert.equal(result.error.disposition, "not_started");
          assert.equal(result.error.code, "OVERLOADED");
        }
        assert.equal(value.clock.now(), 201);
        assert.equal(value.openRequests(), 0);
        assert.equal(value.timers.size, 0);
        assert.equal(value.authority.healthy(), true);
        value.authority.close();
      },
    );
  }
}
