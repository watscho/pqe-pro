import assert from "node:assert/strict";
import test from "node:test";
import { isOwnershipBookkeeping } from "../src/execution/application/control-admission.ts";
import {
  controlCommandSchema,
  type ControlCommand,
} from "../src/execution/domain/control-contracts.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const commandId = "22222222-2222-4222-8222-222222222222";

function cleanupIntent(kind: "cancel" | "probe", sequence = "1") {
  const command: Extract<ControlCommand, { kind: "begin" }> = {
    kind: "begin",
    commandId,
    body: {
      generation,
      operationId: generation + ":" + kind + ":" + sequence,
      sourceId: "data." + kind,
    },
  };

  return command;
}

for (const kind of ["cancel", "probe"] as const) {
  void test("canonical " + kind + " intents use the existing ownership lane", () => {
    for (const sequence of ["1", String(Number.MAX_SAFE_INTEGER)]) {
      const command = cleanupIntent(kind, sequence);

      controlCommandSchema.parse(command);
      assert.equal(isOwnershipBookkeeping(command), true);
    }
  });

  void test(
    kind + " priority requires a complete runtime namespace and safe canonical sequence",
    () => {
      const base = cleanupIntent(kind);
      const rejected = [
        ...["", "0", "01", "-1", "1.0", "1e3", " 1", "9007199254740992"].map((sequence) =>
          cleanupIntent(kind, sequence),
        ),
        { ...base, body: { ...base.body, operationId: "ordinary-query:" + kind + ":1" } },
        {
          ...base,
          body: {
            ...base.body,
            operationId: "33333333-3333-4333-8333-333333333333:" + kind + ":1",
          },
        },
        { ...base, body: { ...base.body, sourceId: "." + kind } },
        { ...base, body: { ...base.body, sourceId: "data.startup" } },
        { ...base, body: { ...base.body, intent: { channel: "business" } } },
      ];

      for (const command of rejected) {
        controlCommandSchema.parse(command);
        assert.equal(isOwnershipBookkeeping(command), false);
      }
    },
  );
}

void test("ordinary business sources and startup intents cannot obtain cleanup priority by name", () => {
  for (const kind of ["cancel", "probe"]) {
    const command: ControlCommand = {
      kind: "begin",
      commandId,
      body: { generation, operationId: "business-call", sourceId: "inventory." + kind },
    };

    assert.equal(isOwnershipBookkeeping(controlCommandSchema.parse(command)), false);
  }

  assert.equal(
    isOwnershipBookkeeping({
      kind: "begin",
      commandId,
      body: { generation, operationId: generation + ":startup:1", sourceId: "data.startup" },
    }),
    false,
  );
  const base = cleanupIntent("probe");

  assert.equal(
    isOwnershipBookkeeping({
      ...base,
      body: { ...base.body, sourceId: "data.cancel" },
    }),
    false,
  );
  assert.equal(
    isOwnershipBookkeeping({
      kind: "begin_registered",
      commandId,
      body: {
        ...base.body,
        identity: { serverId: generation, generation, pid: 1, backendStart: "owned-session" },
      },
    }),
    false,
  );
});

void test("acquisition registration and settlement keep their existing ownership priority", () => {
  const receipt = { generation, operationId: "owned", sourceId: "inventory" };
  const commands: ControlCommand[] = [
    { kind: "acquired", commandId, body: { receipt, identity: { operationId: "owned" } } },
    {
      kind: "settle",
      commandId,
      body: { receipt, report: { state: "settled", unknownRemoteOutcomes: 0 } },
    },
  ];

  for (const command of commands) {
    assert.equal(isOwnershipBookkeeping(controlCommandSchema.parse(command)), true);
  }
});
