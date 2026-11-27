import {
  preparationStructure,
  publicEnvelopeStructure,
  type JsonStructureLimits,
} from "../domain/json-structure.ts";
import type { QueryLimits } from "../domain/query-model.ts";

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

export function executionMemoryAllowance(
  limits: Readonly<QueryLimits>,
  pageSize: number,
  groupCount: number,
  aggregate: boolean,
  copies: number,
): number {
  const materialized = jsonMemoryAllowance(
    limits.maxMaterializedBytes,
    publicEnvelopeStructure(pageSize, groupCount, "snapshot"),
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
