import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  controlOperationV6Version,
  controlOperationV7Version,
  controlOperationV8Version,
  controlOperationV8InstallSql,
} from "../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  controlOutcomeLookupVersion,
  controlOutcomeLookupV2Version,
} from "../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import {
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV2Version,
  registeredSessionBorrowV2InstallSql,
} from "../src/execution/infrastructure/coordination/registered-session-function.ts";
import {
  assertQuietBootstrapMutation,
  assertQuietInstallationPrerequisites,
  quietAuditSchemaExclusions,
} from "./pro/quiet-audit-installation-policy.ts";

const legacy = [
  controlOperationV6Version,
  controlOperationV7Version,
  registeredSessionBorrowV1Version,
  controlOutcomeLookupVersion,
  controlOutcomeLookupV2Version,
];
const versions = [...legacy, controlOperationV8Version, registeredSessionBorrowV2Version];
const installationHashes = {
  operations_v8: "d88c638973ddb188738810581ae4796106e40cd9ab0e5105f5958b5b3c5c25da",
  registered_session_borrow_v2: "90c40612d2c34bf6a31bfd7e3a14ed39b5338b93ffd88aec971a6644c09371ce",
};

void test("the allocation argument is bound to the exact two full installer byte strings", () => {
  assert.equal(
    createHash("sha256").update(controlOperationV8InstallSql).digest("hex"),
    installationHashes.operations_v8,
  );
  assert.equal(
    createHash("sha256").update(registeredSessionBorrowV2InstallSql).digest("hex"),
    installationHashes.registered_session_borrow_v2,
  );
});

void test("quiet installation permits only the selected additive component on an existing schema", () => {
  for (const contract of ["operations_v8", "registered_session_borrow_v2"] as const) {
    const input = {
      bootstrapContract: contract,
      selectedContract: contract,
      existingOnly: true,
      freshPg18: false,
      installSqlSha256: installationHashes[contract],
    };

    assert.doesNotThrow(() => assertQuietBootstrapMutation(input));

    for (const mutation of [
      { bootstrapContract: undefined },
      { selectedContract: "operations_v6" },
      { selectedContract: "operations_v7" },
      { selectedContract: "registered_session_borrow_v1" },
      { existingOnly: false },
      { existingOnly: "true" },
      { freshPg18: true },
      { freshPg18: 0 },
      { provisionPg18: true },
      { installSqlSha256: "a".repeat(64) },
      { installSqlSha256: undefined },
    ]) {
      assert.throws(() => assertQuietBootstrapMutation({ ...input, ...mutation }));
    }
  }

  assert.throws(() =>
    assertQuietBootstrapMutation({
      bootstrapContract: "operations_v8",
      selectedContract: "registered_session_borrow_v2",
      existingOnly: true,
      freshPg18: false,
      installSqlSha256: installationHashes.registered_session_borrow_v2,
    }),
  );
  assert.throws(() =>
    assertQuietBootstrapMutation({
      bootstrapContract: "registered_session_borrow_v2",
      selectedContract: "operations_v8",
      existingOnly: true,
      freshPg18: false,
      installSqlSha256: installationHashes.operations_v8,
    }),
  );
});

void test("every installation subset preserves legacy prerequisites and stage-specific completion", () => {
  let cases = 0;

  for (let mask = 0; mask < 128; mask++) {
    const installed = versions.filter((_, index) => (mask & (1 << index)) !== 0);
    const legacyComplete = legacy.every((version) => installed.includes(version));
    const hasV8 = installed.includes(controlOperationV8Version);
    const hasRegisteredV2 = installed.includes(registeredSessionBorrowV2Version);

    for (const contract of [undefined, "operations_v8", "registered_session_borrow_v2"]) {
      for (const phase of ["preparation", "completion"]) {
        let expected = legacyComplete && (!hasRegisteredV2 || hasV8);

        if (contract === undefined) {
          expected = expected && hasV8 && hasRegisteredV2;
        } else if (contract === "operations_v8" && phase === "completion") {
          expected = expected && hasV8;
        } else if (contract === "registered_session_borrow_v2") {
          expected = expected && hasV8 && (phase === "preparation" || hasRegisteredV2);
        }

        const verify = () => assertQuietInstallationPrerequisites(installed, contract, phase);
        const label = `mask=${mask}, contract=${String(contract)}, phase=${phase}`;

        if (expected) {
          assert.doesNotThrow(verify, label);
        } else {
          assert.throws(verify, label);
        }

        cases++;
      }
    }
  }

  assert.equal(cases, 768);
});

void test("unknown, duplicate, oversized and coerced installation inputs fail closed", () => {
  for (const input of [
    [...legacy, "foreign-installation"],
    [...legacy, legacy[0]],
    [...versions, versions[0]],
    { versions },
    versions.join(","),
    null,
    [1],
  ]) {
    assert.throws(() => assertQuietInstallationPrerequisites(input, "operations_v8"));
  }

  for (const contract of ["bootstrap-control-v8", "operations_v7", null, {}, true]) {
    assert.throws(() => assertQuietInstallationPrerequisites(versions, contract));
    assert.throws(() => quietAuditSchemaExclusions(contract));
  }

  for (const phase of ["restoration", "", null, {}, 1]) {
    assert.throws(() => assertQuietInstallationPrerequisites(versions, "operations_v8", phase));
  }
});

void test("default and unrelated stages cannot exclude schema objects", () => {
  assert.deepEqual(quietAuditSchemaExclusions(), { signatures: [], index: null });
  assert.throws(() => quietAuditSchemaExclusions("control-v6-native"));
  assert.throws(() => quietAuditSchemaExclusions("control-lookup-settlement"));
});

void test("each bootstrap excludes only its exact new signatures and selected index", () => {
  assert.deepEqual(quietAuditSchemaExclusions("operations_v8"), {
    signatures: [
      "pqe_control.operation_context_v8(uuid,text,uuid,uuid,text,text,boolean,text,boolean)",
      "pqe_control.operation_begin_v8(uuid,text,uuid,uuid,text,text,text,text,jsonb,jsonb,integer)",
      "pqe_control.operation_acquired_v8(uuid,text,uuid,uuid,text,text,text,text,jsonb,jsonb,text)",
      "pqe_control.operation_settle_v8(uuid,text,uuid,uuid,text,text,text,text,jsonb,text,integer,jsonb,text)",
    ],
    index: "pqe_control.authority_epoch_fence_v1",
  });
  assert.deepEqual(quietAuditSchemaExclusions("registered_session_borrow_v2"), {
    signatures: [
      "pqe_control.operation_begin_registered_v2(uuid,text,uuid,uuid,text,text,text,text,jsonb,jsonb,text,integer)",
    ],
    index: null,
  });

  for (const contract of [undefined, "operations_v8", "registered_session_borrow_v2"]) {
    const selection = quietAuditSchemaExclusions(contract);

    assert.equal(Object.isFrozen(selection), true);
    assert.equal(Object.isFrozen(selection.signatures), true);
    assert.equal(
      selection.signatures.some((signature) => signature.includes("command_lock_v1")),
      false,
    );
  }
});
