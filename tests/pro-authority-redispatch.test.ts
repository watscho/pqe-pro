import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { fixture, binding, type FakeRequest } from "./authority-transport-fixture.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import { SourceFacades } from "../src/execution/application/source-facade.ts";
import type {
  OperationReceipt,
  SourceAdapter,
} from "../src/execution/application/generic-contracts.ts";
import type { ControlCommand } from "../src/execution/domain/control-contracts.ts";
import {
  MetadataRedispatch,
  metadataDispatchSnapshotSchema,
  metadataRedispatchPolicySchema,
} from "../src/execution/infrastructure/coordination/metadata-redispatch.ts";
import { commandHash } from "../src/execution/infrastructure/coordination/command-hash.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
type MetadataKind = Exclude<ControlCommand["kind"], "boot">;

function reject(command: ControlCommand, request: FakeRequest): void {
  request.respond({
    commandId: command.commandId,
    ok: false,
    disposition: "not_started",
    code: "OVERLOADED",
  });
}

async function invoke(value: Fixture, kind: MetadataKind, receipt?: OperationReceipt) {
  if (kind === "begin") {
    return await value.authority.begin(value.context, "data");
  }

  if (kind === "begin_registered") {
    assert.ok(value.authority.beginRegistered);

    return await value.authority.beginRegistered(value.context, "data", value.identity);
  }

  assert.ok(receipt);

  if (kind === "acquired") {
    await value.authority.acquired(receipt, value.identity);
  } else {
    await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  }

  return receipt;
}

for (const kind of ["begin", "begin_registered", "acquired", "settle"] as const) {
  void test(`${kind} redispatch owns the same command after the first response closes`, async (t) => {
    const commands: ControlCommand[] = [];
    let first: FakeRequest | undefined;

    const value: Fixture = await fixture(t, {
      metadataRedispatch: true,
      registeredBorrow: kind === "begin_registered",
      onControl(command, request) {
        if (command.kind !== kind) {
          return false;
        }

        commands.push(command);
        assert.ok(value);

        if (commands.length === 1) {
          first = request;
          value.elapseWithoutTimers(20);
          reject(command, request);

          return true;
        }

        assert.ok(first?.destroyed);
        assert.deepEqual(command, commands[0]);
        assert.equal(commandHash(command.kind, command.body), commandHash(kind, commands[0]?.body));

        return false;
      },
    });
    const receipt =
      kind === "acquired" || kind === "settle"
        ? await value.authority.begin(value.context, "data")
        : undefined;
    const before = value.authority.metadataDispatches();
    const result = await invoke(value, kind, receipt);
    const after = value.authority.metadataDispatches();
    const requests = value.requests.filter((request) => request.kind === kind);

    assert.equal(commands.length, 2);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.commandId, requests[1]?.commandId);
    assert.equal(
      requests[0]?.budget,
      kind === "begin" || kind === "begin_registered" ? "200" : "500",
    );
    assert.equal(
      requests[1]?.budget,
      kind === "begin" || kind === "begin_registered" ? "180" : "480",
    );
    assert.equal(after.controlAttempts - before.controlAttempts, 2);
    assert.equal(after.redispatchAttempts - before.redispatchAttempts, 1);
    assert.equal(after.lookupAttempts, 0);

    if (kind !== "settle") {
      await value.authority.settle(result, { state: "settled", unknownRemoteOutcomes: 0 });
    }

    assert.equal(value.openRequests(), 0);
    assert.equal(value.timers.size, 0);
    value.authority.close();
  });

  void test(`${kind} stops after two definite overloads and preserves existing ownership`, async (t) => {
    let rejectEnabled = true;
    const commands: ControlCommand[] = [];
    const value: Fixture = await fixture(t, {
      metadataRedispatch: true,
      registeredBorrow: kind === "begin_registered",
      onControl(command, request) {
        if (command.kind !== kind || !rejectEnabled) {
          return false;
        }

        commands.push(command);
        reject(command, request);

        return true;
      },
    });
    const receipt =
      kind === "acquired" || kind === "settle"
        ? await value.authority.begin(value.context, "data")
        : undefined;

    await assert.rejects(
      invoke(value, kind, receipt),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "OVERLOADED",
    );
    assert.equal(commands.length, 2);
    assert.deepEqual(commands[1], commands[0]);
    assert.equal(value.authority.metadataDispatches().redispatchAttempts, 1);
    assert.equal(value.lookupInputs.length, 0);
    assert.equal(value.authority.healthy(), true);

    if (receipt) {
      assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
      rejectEnabled = false;
      await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
      assert.notEqual(value.requests.at(-1)?.commandId, commands[0]?.commandId);
    }

    assert.equal(value.openRequests(), 0);
    assert.equal(value.timers.size, 0);
    value.authority.close();
  });
}

void test("default policy and a normal enabled success each dispatch once", async (t) => {
  for (const enabled of [false, true]) {
    await t.test(String(enabled), async (t) => {
      const value: Fixture = await fixture(t, { metadataRedispatch: enabled });
      const receipt = await value.authority.begin(value.context, "data");

      assert.equal(value.authority.metadataDispatches().controlAttempts, 2);
      assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
      await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
      value.authority.close();
    });
  }
});

void test("default policy retains a single authenticated overload rejection", async (t) => {
  const value: Fixture = await fixture(t, {
    registeredBorrow: true,
    registeredMode: "not_started",
  });
  assert.ok(value.authority.beginRegistered);

  await assert.rejects(value.authority.beginRegistered(value.context, "data", value.identity));
  assert.equal(value.requests.filter((request) => request.kind === "begin_registered").length, 1);
  assert.equal(value.authority.metadataDispatches().policy, "disabled");
  assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
  value.authority.close();
});

void test("an overloaded boot remains excluded when metadata redispatch is enabled", async (t) => {
  let boots = 0;

  await assert.rejects(
    fixture(t, {
      metadataRedispatch: true,
      onControl(command, request) {
        if (command.kind === "boot") {
          boots++;
          reject(command, request);

          return true;
        }

        return false;
      },
    }),
  );
  assert.equal(boots, 1);
});

void test("caller mutation cannot alter the second acquired command", async (t) => {
  const identities: unknown[] = [];

  const value: Fixture = await fixture(t, {
    metadataRedispatch: true,
    onControl(command, request) {
      if (command.kind !== "acquired") {
        return false;
      }

      identities.push(command.body.identity);

      if (identities.length === 1) {
        assert.ok(value);
        value.identity.pid = 999;
        reject(command, request);

        return true;
      }

      return false;
    },
  });
  const receipt = await value.authority.begin(value.context, "data");
  await value.authority.acquired(receipt, value.identity);
  assert.deepEqual(identities[1], identities[0]);
  assert.equal(z.object({ pid: z.number() }).parse(identities[1]).pid, 101);
  assert.equal(value.identity.pid, 999);
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  value.authority.close();
});

for (const registered of [false, true]) {
  for (const stop of ["abort", "expiry"] as const) {
    void test(`${registered ? "registered" : "ordinary"} ${stop} prevents a new begin after rejection`, async (t) => {
      const value: Fixture = await fixture(t, {
        registeredBorrow: registered,
        metadataRedispatch: true,
        onControl(command, request) {
          if (command.kind !== "begin" && command.kind !== "begin_registered") {
            return false;
          }

          assert.ok(value);

          if (stop === "abort") {
            value.controller.abort();
          } else {
            value.elapseWithoutTimers(200);
          }

          reject(command, request);

          return true;
        },
      });

      await assert.rejects(invoke(value, registered ? "begin_registered" : "begin"));
      assert.equal(
        value.requests.filter((request) => request.kind !== "boot" && request.kind !== "lookup")
          .length,
        1,
      );
      assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
      assert.equal(value.openRequests(), 0);
      assert.equal(value.timers.size, 0);
      value.authority.close();
    });
  }
}

void test("bookkeeping redispatch uses the last original millisecond after request abort", async (t) => {
  let settlements = 0;

  const value: Fixture = await fixture(t, {
    metadataRedispatch: true,
    onControl(command, request) {
      if (command.kind !== "settle") {
        return false;
      }

      settlements++;

      if (settlements === 1) {
        assert.ok(value);
        value.elapseWithoutTimers(499);
        reject(command, request);

        return true;
      }

      return false;
    },
  });
  const receipt = await value.authority.begin(value.context, "data");
  value.controller.abort();
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.deepEqual(
    value.requests.filter((request) => request.kind === "settle").map((request) => request.budget),
    ["500", "1"],
  );
  assert.equal(value.clock.now(), 499);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

for (const mode of [
  "lost",
  "server",
  "rejected",
  "malformed",
  "invalid_json",
  "mismatched_reply",
  "uncertain_reply",
] as const) {
  void test(`${mode} acquisition never obtains redispatch proof from a missing lookup`, async (t) => {
    const value: Fixture = await fixture(t, { metadataRedispatch: true });
    const receipt = await value.authority.begin(value.context, "data");
    value.mode(mode);

    await assert.rejects(value.authority.acquired(receipt, value.identity));
    assert.equal(value.requests.filter((request) => request.kind === "acquired").length, 1);
    assert.equal(value.lookupInputs.length, 1);
    assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
    assert.equal(value.authority.healthy(), false);
    assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    assert.equal(value.openRequests(), 0);
    assert.equal(value.timers.size, 0);
  });
}

for (const lookup of ["found", "missing"] as const) {
  void test(`an uncertain second attempt with ${lookup} lookup cannot reuse the first rejection`, async (t) => {
    const commands: ControlCommand[] = [];
    const value: Fixture = await fixture(t, {
      metadataRedispatch: true,
      onControl(command, request) {
        if (command.kind !== "acquired") {
          return false;
        }

        commands.push(command);

        if (commands.length === 1) {
          reject(command, request);
        } else {
          request.destroy();
        }

        return true;
      },
    });
    const receipt = await value.authority.begin(value.context, "data");
    value.lookupMode(lookup);
    const operation = value.authority.acquired(receipt, value.identity);

    if (lookup === "found") {
      await operation;
      await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
      value.authority.close();
    } else {
      await assert.rejects(
        operation,
        (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
      );
      assert.equal(value.authority.healthy(), false);
      assert.throws(() => value.authority.close(), /AUTHORITY_OWNERSHIP_NOT_SETTLED/u);
    }

    assert.equal(commands.length, 2);
    assert.deepEqual(commands[1], commands[0]);
    const command = commands[0];
    assert.ok(command);
    assert.equal(value.lookupInputs[0]?.commandId, command.commandId);
    assert.equal(value.lookupInputs[0]?.hash, commandHash(command.kind, command.body));
    assert.equal(value.authority.metadataDispatches().redispatchAttempts, 1);
    assert.equal(value.authority.metadataDispatches().lookupAttempts, 1);
  });
}

void test("a locally undispatched TLS timeout is not an authenticated overload reply", async (t) => {
  const value: Fixture = await fixture(t, { metadataRedispatch: true });
  const receipt = await value.authority.begin(value.context, "data");
  value.holdTls();
  const operation = value.authority.acquired(receipt, value.identity);
  const observed = assert.rejects(operation);
  await setImmediate();
  value.advance(500);
  await observed;
  assert.equal(value.requests.filter((request) => request.kind === "acquired").length, 0);
  assert.equal(value.lookupInputs.length, 0);
  assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
  value.releaseTls();
  await value.authority.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
  value.authority.close();
});

void test("enabled redispatch cannot turn expired local admission into an RPC", async (t) => {
  const value: Fixture = await fixture(t, { metadataRedispatch: true });
  value.advance(200);

  await assert.rejects(value.authority.begin(value.context, "data"));
  assert.deepEqual(
    value.requests.map((request) => request.kind),
    ["boot"],
  );
  assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
  assert.equal(value.authority.metadataDispatches().lookupAttempts, 0);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("a client drained after definite rejection cannot dispatch another attempt", async (t) => {
  let settlements = 0;

  const value: Fixture = await fixture(t, {
    metadataRedispatch: true,
    onControl(command, request) {
      if (command.kind !== "settle") {
        return false;
      }

      settlements++;
      assert.ok(value);
      value.authority.close();
      reject(command, request);

      return true;
    },
  });

  await assert.rejects(
    value.authority.settle(
      { generation: binding.generation, operationId: "unowned", sourceId: "data" },
      { state: "settled", unknownRemoteOutcomes: 0 },
    ),
  );
  assert.equal(settlements, 1);
  assert.equal(value.authority.metadataDispatches().redispatchAttempts, 0);
  assert.equal(value.authority.healthy(), false);
  assert.equal(value.openRequests(), 0);
  assert.equal(value.timers.size, 0);
});

void test("metadata redispatch never invokes a source business operation twice", async (t) => {
  const rejected = new Set<string>();
  const value: Fixture = await fixture(t, {
    metadataRedispatch: true,
    onControl(command, request) {
      if (command.kind === "boot" || rejected.has(command.kind)) {
        return false;
      }

      rejected.add(command.kind);
      reject(command, request);

      return true;
    },
  });
  let businessCalls = 0;
  let cancellations = 0;
  const source: SourceAdapter = {
    id: "data",
    kind: "http",
    capacityScope: "local_io",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 1,
    maxBatchSize: 1,
    maxDurationMs: 200,
    start(_input, context) {
      businessCalls++;

      return {
        result: context
          .acquired({ operation: "one-owned-business-call" })
          .then(() => ({ ready: true })),
        settled: Promise.resolve({ state: "settled", unknownRemoteOutcomes: 0 }),
        cancel() {
          cancellations++;
        },
      };
    },
  };
  const sources = new SourceFacades([source], value.clock, value.authority);
  const context = sources.context(
    value.context,
    { tenantId: "tenant-1", principalId: "principal-1", authScopeVersion: "1", context: null },
    null,
    ["data"],
    1,
    () => undefined,
  );
  const result = await context.call("data", {}, z.strictObject({ ready: z.literal(true) }));

  assert.deepEqual(result, { ready: true });
  assert.equal(businessCalls, 1);
  assert.equal(cancellations, 0);
  assert.equal(value.authority.metadataDispatches().redispatchAttempts, 3);
  assert.equal(value.authority.metadataDispatches().controlAttempts, 7);
  assert.equal(value.authority.metadataDispatches().lookupAttempts, 0);
  assert.equal(sources.healthy, true);
  assert.equal(sources.snapshot()[0]?.active, 0);
  assert.equal(sources.snapshot()[0]?.debt, 0);
  sources.close(context);
  value.authority.close();
});

void test("metadata policy and counters reject unbounded values and private extras", () => {
  assert.equal(metadataRedispatchPolicySchema.safeParse("always").success, false);
  const policy = new MetadataRedispatch("once_after_not_started");
  assert.equal(
    policy.permits(
      { kind: "boot", commandId: binding.bootId, body: binding },
      { state: "not_started", code: "OVERLOADED" },
    ),
    false,
  );
  const snapshot = policy.snapshot();
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(
    metadataDispatchSnapshotSchema.safeParse({
      ...snapshot,
      controlAttempts: Number.MAX_SAFE_INTEGER + 1,
    }).success,
    false,
  );
  assert.equal(
    metadataDispatchSnapshotSchema.safeParse({ ...snapshot, token: "private" }).success,
    false,
  );
});
