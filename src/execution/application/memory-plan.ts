import * as z from "zod";
import {
  preparationStructure,
  publicEnvelopeStructure,
  publicValueStructure,
  valueStructureWithin,
  type JsonStructureLimits,
} from "../domain/json-structure.ts";
import { groupIdentifier, identifier, type QueryLimits } from "../domain/query-model.ts";
import type { EngineLimits } from "./generic-engine.ts";
import type { QueryRegistry } from "./query-definition.ts";

/** Conservative admission units, not an exact V8 heap-size claim. Measured headroom remains a release gate. */
export function jsonMemoryAllowance(
  encodedBytes: number,
  structure: Readonly<JsonStructureLimits>,
  copies: number,
): number {
  if (
    !Number.isSafeInteger(encodedBytes) ||
    encodedBytes <= 0 ||
    !Number.isSafeInteger(copies) ||
    copies < 1 ||
    copies > 8
  ) {
    throw new Error("INVALID_MEMORY_PLAN");
  }
  return copies * (encodedBytes * 2 + structure.maxNodes * 128 + structure.maxKeys * 64);
}

export function preparationMemoryAllowance(
  copies: number,
  phase: "envelope" | "authorization",
): number {
  const envelope = jsonMemoryAllowance(32768, preparationStructure, copies);
  return phase === "envelope" ? envelope : envelope * 4;
}

/** The snapshot allowance without the nodes and keys that the declared value sizes rule out. */
function declaredSnapshotStructure(
  limits: Readonly<QueryLimits>,
  pageSize: number,
  groupCount: number,
): Readonly<JsonStructureLimits> {
  const full = publicEnvelopeStructure(pageSize, groupCount, "snapshot");
  const base = valueStructureWithin(limits.maxBaseItemBytes);
  const group = valueStructureWithin(limits.maxGroupValueBytes);
  const without = (key: "maxNodes" | "maxKeys") =>
    full[key] -
    pageSize *
      (publicValueStructure[key] -
        base[key] +
        groupCount * (publicValueStructure[key] - group[key]));
  return { ...full, maxNodes: without("maxNodes"), maxKeys: without("maxKeys") };
}

export function executionMemoryAllowance(
  limits: Readonly<QueryLimits>,
  pageSize: number,
  groupCount: number,
  aggregate: boolean,
  copies: number,
): number {
  const materialized = jsonMemoryAllowance(
    limits.maxMaterializedBytes,
    declaredSnapshotStructure(limits, pageSize, groupCount),
    copies,
  );
  return (
    materialized +
    limits.maxBufferedBytes +
    limits.maxEventBytes * 2 +
    (aggregate ? limits.maxResponseBytes * copies : 0) +
    32768
  );
}

const planInputSchema = z.strictObject({
  query: identifier,
  pageSize: z.number().int().positive().max(50),
  defer: z.array(groupIdentifier).max(4).readonly().optional(),
  deliveryMode: z.enum(["stream", "aggregate"]).optional(),
});
export type MemoryPlanInput = z.infer<typeof planInputSchema>;

/** Independent, empty-engine ceilings for identical requests with staggered admission. */
export function planQueryMemory(
  registry: QueryRegistry,
  limits: Readonly<EngineLimits>,
  input: MemoryPlanInput,
) {
  const { query, pageSize, defer = [], deliveryMode } = planInputSchema.parse(input);
  const registered = registry.get(query);
  const contract = registered.contract.limits;
  if (
    pageSize > contract.maxPageSize ||
    defer.length > contract.maxGroups ||
    new Set(defer).size !== defer.length ||
    defer.some((name) => !Object.hasOwn(registered.groups, name))
  ) {
    throw new Error("INVALID_MEMORY_PLAN");
  }
  const { materializationOverheadFactor: copies, memoryBytes } = limits;
  const envelopeBytes = preparationMemoryAllowance(copies, "envelope");
  const authorizationBytes = preparationMemoryAllowance(copies, "authorization");
  const executionBytes = executionMemoryAllowance(
    contract,
    pageSize,
    defer.length,
    deliveryMode === "aggregate",
    copies,
  );
  // The last entrant must get through its largest phase while all prior executions
  // remain charged. A transfer replaces the preceding charge atomically.
  const peakBytes = Math.max(envelopeBytes, authorizationBytes, executionBytes);
  const maxExecutions =
    memoryBytes < peakBytes
      ? 0
      : Math.min(limits.executions, 1 + Math.floor((memoryBytes - peakBytes) / executionBytes));
  return Object.freeze({
    envelopeBytes,
    authorizationBytes,
    executionBytes,
    peakBytes,
    maxEnvelopes: Math.min(limits.preparations, Math.floor(memoryBytes / envelopeBytes)),
    maxAuthorizations: Math.min(limits.preparations, Math.floor(memoryBytes / authorizationBytes)),
    maxExecutions,
  });
}

export type QueryMemoryPlan = ReturnType<typeof planQueryMemory>;
