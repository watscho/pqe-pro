import assert from "node:assert/strict";
import { z } from "zod";
import {
  controlOperationV6Version,
  controlOperationV7Version,
  controlOperationV8Definitions,
  controlOperationV8Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  controlOutcomeLookupVersion,
  controlOutcomeLookupV2Version,
} from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import {
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV2Definitions,
  registeredSessionBorrowV2Version,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";

export const quietBootstrapContractSchema = z.enum([
  "operations_v8",
  "registered_session_borrow_v2",
]);
export type QuietBootstrapContract = z.infer<typeof quietBootstrapContractSchema>;

// The allocation argument covers these exact installers, not arbitrary successor DDL.
const installationHashes = Object.freeze({
  operations_v8: "d88c638973ddb188738810581ae4796106e40cd9ab0e5105f5958b5b3c5c25da",
  registered_session_borrow_v2: "90c40612d2c34bf6a31bfd7e3a14ed39b5338b93ffd88aec971a6644c09371ce",
});
export const quietBootstrapAllocationBound = Object.freeze({
  xids: 1,
  multixacts: 0,
  members: 0,
});

const bootstrapMutationSchema = z
  .strictObject({
    bootstrapContract: quietBootstrapContractSchema,
    selectedContract: quietBootstrapContractSchema,
    existingOnly: z.literal(true),
    freshPg18: z.literal(false),
    installSqlSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .refine((value) => value.bootstrapContract === value.selectedContract, {
    message: "QUIET_AUDIT_BOOTSTRAP_BINDING",
  })
  .refine((value) => value.installSqlSha256 === installationHashes[value.selectedContract], {
    message: "QUIET_AUDIT_BOOTSTRAP_ALLOCATION_INPUT_CHANGED",
  });

/** Quiet custody never permits provisioning, legacy installation or a different selected component. */
export function assertQuietBootstrapMutation(input: unknown): void {
  bootstrapMutationSchema.parse(input);
}

const legacyVersions = Object.freeze([
  controlOperationV6Version,
  controlOperationV7Version,
  registeredSessionBorrowV1Version,
  controlOutcomeLookupVersion,
  controlOutcomeLookupV2Version,
]);
const installedVersionsSchema = z
  .array(z.enum([...legacyVersions, controlOperationV8Version, registeredSessionBorrowV2Version]))
  .max(7)
  .refine((versions) => new Set(versions).size === versions.length, {
    message: "QUIET_AUDIT_DUPLICATE_INSTALLATION",
  });
const phaseSchema = z.enum(["preparation", "completion"]);

/** Only the two additive bootstrap stages may start before their successor is installed. */
export function assertQuietInstallationPrerequisites(
  rawVersions: unknown,
  rawContract?: unknown,
  rawPhase: unknown = "preparation",
): void {
  const installed = new Set(installedVersionsSchema.parse(rawVersions));
  const contract = quietBootstrapContractSchema.optional().parse(rawContract);
  const phase = phaseSchema.parse(rawPhase);
  const required: string[] = [...legacyVersions];

  assert.ok(
    !installed.has(registeredSessionBorrowV2Version) || installed.has(controlOperationV8Version),
    "QUIET_AUDIT_CONTRACT_DEPENDENCY",
  );

  if (
    contract === undefined ||
    contract === "registered_session_borrow_v2" ||
    phase === "completion"
  ) {
    required.push(controlOperationV8Version);
  }

  if (
    contract === undefined ||
    (contract === "registered_session_borrow_v2" && phase === "completion")
  ) {
    required.push(registeredSessionBorrowV2Version);
  }

  if (!required.every((version) => installed.has(version))) {
    throw new Error("QUIET_AUDIT_CONTRACTS_NOT_INSTALLED");
  }
}

const completeSchema = Object.freeze({
  signatures: Object.freeze([] as string[]),
  index: null,
});
const operationBootstrap = Object.freeze({
  signatures: Object.freeze(
    controlOperationV8Definitions
      .filter((definition) => !definition.signature.startsWith("pqe_control.command_lock_v1("))
      .map((definition) => definition.signature),
  ),
  index: "pqe_control.authority_epoch_fence_v1",
});
const registeredSessionBootstrap = Object.freeze({
  signatures: Object.freeze(
    registeredSessionBorrowV2Definitions.map((definition) => definition.signature),
  ),
  index: null,
});

/** Exclude only the selected additive objects; their installation receives a separate exact attestation. */
export function quietAuditSchemaExclusions(rawContract?: unknown): {
  readonly signatures: readonly string[];
  readonly index: string | null;
} {
  const contract = quietBootstrapContractSchema.optional().parse(rawContract);

  if (contract === "operations_v8") {
    return operationBootstrap;
  }

  if (contract === "registered_session_borrow_v2") {
    return registeredSessionBootstrap;
  }

  return completeSchema;
}
