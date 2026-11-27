import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import * as operations from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import * as registered from "../../src/execution/infrastructure/coordination/registered-session-function.ts";
import * as lookup from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import { controlFunctionAttestationSql } from "../../src/execution/infrastructure/coordination/function-attestation.ts";
import { functionSetGuard, bootstrapFunctionContract } from "../pro/control-v6-bootstrap-state.mjs";
const modules = { operations, registered, lookup };

for (const [component, expected, bounded] of [
  ["operations_v6", 4, false],
  ["operations_v7", 5, false],
  ["operations_v8", 5, true],
  ["outcome_lookup_v1", 1, false],
  ["outcome_lookup_v2", 1, true],
  ["registered_session_borrow_v1", 1, false],
  ["registered_session_borrow_v2", 1, true],
]) {
  test(`${component} attestation preserves exact counts and its declared planner-bound policy`, () => {
    const sql = controlFunctionAttestationSql(component);
    assert.ok(sql.includes(`(SELECT count(*) FROM expected)=${expected}`));

    if (bounded) {
      assert.ok(sql.includes(`\n  LIMIT ${expected + 1}\n`));
    } else {
      assert.ok(!sql.includes("\n  LIMIT "));
    }
  });
}

const frozenContracts = [
  [
    "operations",
    "controlOperationV6Definitions",
    "2bbd1219c89f568235989ecbb413ed4950c26668e8afc93083ffc140fa5a3e94",
  ],
  [
    "operations",
    "controlOperationV6InstallSql",
    "1577f0947b9d88bbeaaea93ab990193aed575e75d854fbd01452cc8868efeafd",
  ],
  [
    "operations",
    "controlOperationV7Definitions",
    "c5e0fa02d8b4245359c1a6f4de86285c497a813ee61a67fa9abda851a02de163",
  ],
  [
    "operations",
    "controlOperationV7InstallSql",
    "52389d5c000d6431be994d6e6929033f6c07241c55ed22b31a13f2295a5daa37",
  ],
  [
    "registered",
    "registeredSessionBorrowV1Definitions",
    "fc47efc4a08e7da59867134a40d2ce1890d043cdd659f5c0483c5b0d6020465e",
  ],
  [
    "registered",
    "registeredSessionBorrowV1InstallSql",
    "458b9c3de520d3049ec55210e5bd189679aca9e2209e44a67ad983af50f75f3e",
  ],
  [
    "lookup",
    "controlOutcomeLookupDefinitions",
    "3d98f57be14a13fb6b8b23289067b2e159cf6b71fae32c3cb48e206176f1a1f6",
  ],
  [
    "lookup",
    "controlOutcomeLookupInstallSql",
    "dfd6a75bace052f7f5da3acec21fb33b6a78bba702a03ac23ae81b72c5eca013",
  ],
  [
    "lookup",
    "controlOutcomeLookupV2Definitions",
    "3be23f48f4c342ec6212718b2ac60a3a180f17688f6696cb292a12b79cb435f0",
  ],
  [
    "lookup",
    "controlOutcomeLookupV2InstallSql",
    "035796dadf25c775d74127bff32e78f09dfac5c146c6a4b6206f702588ef94cc",
  ],
];

for (const [module, key, digest] of frozenContracts) {
  test(`authority repair preserves immutable ${key}`, () => {
    const value = modules[module][key];
    const bytes = typeof value === "string" ? value : JSON.stringify(value);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
  });
}

test("new operation bodies retain every old invariant except the selected authority lock and function version", () => {
  for (const original of operations.controlOperationV7Definitions) {
    const successor = operations.controlOperationV8Definitions.find(
      (value) => value.signature === original.signature.replaceAll("_v7(", "_v8("),
    );
    assert.ok(successor);
    assert.equal(successor.result, original.result);
    const restored = successor.body
      .replaceAll("operation_context_v8(", "operation_context_v7(")
      .replace(
        "pqe_control.authority AS a WHERE a.singleton FOR KEY SHARE;",
        "pqe_control.authority AS a WHERE a.singleton FOR SHARE;",
      );
    assert.equal(restored, original.body);
  }
  assert.equal(
    registered.registeredSessionBorrowV2Definitions[0].body.replace(
      "pqe_control.authority AS a WHERE a.singleton FOR KEY SHARE;",
      "pqe_control.authority AS a WHERE a.singleton FOR SHARE;",
    ),
    registered.registeredSessionBorrowV1Definitions[0].body,
  );
});

test("successor bootstrap owns only new functions and the exact index, preserving the shared command mutex", () => {
  const operation = bootstrapFunctionContract("operations_v8");
  const borrow = bootstrapFunctionContract("registered_session_borrow_v2");
  assert.equal(operation.existingOnly, true);
  assert.equal(borrow.existingOnly, true);
  assert.equal(operation.signatures.length, 4);
  assert.equal(operation.definitions.length, 5);
  assert.ok(!operation.signatures.some((value) => value.includes("command_lock_v1")));
  assert.ok(operation.definitions.some((value) => value.signature.includes("command_lock_v1")));
  assert.deepEqual(borrow.prerequisites, [...operation.prerequisites, "operations_v8"]);
  assert.ok(operation.installSql.startsWith("CREATE UNIQUE INDEX authority_epoch_fence_v1"));
  assert.ok(!operation.installSql.includes("CREATE FUNCTION pqe_control.command_lock_v1"));
  assert.ok(!operation.installSql.includes("CREATE OR REPLACE"));
  assert.ok(!borrow.installSql.includes("CREATE UNIQUE INDEX"));
});

for (const installed of [false, true]) {
  test(`epoch index guard fails closed on a ${installed ? "malformed installed" : "foreign pre-existing"} index`, async () => {
    const calls = [];
    const client = {
      query: async (sql) => {
        calls.push(sql);
        return { rows: [{ qualified: false }] };
      },
    };
    await assert.rejects(
      functionSetGuard(client, installed, "operations_v8"),
      /CONTROL_AUTHORITY_EPOCH_INDEX_CONTRACT/u,
    );
    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0], "string");
  });
}
