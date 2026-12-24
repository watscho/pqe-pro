import * as z from "zod";
import type { Entity } from "../execution/domain/query-model.ts";
import { plainBytes } from "../execution/domain/query-model.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import { ProgressiveReducer, type PublicSnapshot } from "./progressive.ts";
import { publicEnvelopeStructure } from "../execution/domain/json-structure.ts";
const snapshotEnvelope = z.strictObject({
  phase: z.literal("complete"),
  initial: z.unknown(),
  patches: z.array(z.unknown()).max(4),
  completion: z.unknown(),
});
export function validatePublicSnapshot<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  groups: readonly string[],
  raw: unknown,
): PublicSnapshot<B> {
  const structure = publicEnvelopeStructure(contract.limits.maxPageSize, groups.length, "snapshot");
  if (plainBytes(raw, structure) > contract.limits.maxResponseBytes) {
    throw new Error("SNAPSHOT_BYTE_LIMIT");
  }
  const value = snapshotEnvelope.parse(raw);
  const meta = z.object({ requestId: z.string().min(1).max(64) }).parse(value.initial);
  const reducer = new ProgressiveReducer(contract, groups, meta.requestId);
  reducer.accept(value.initial);
  for (const patch of value.patches) {
    reducer.accept(patch);
  }
  reducer.accept(value.completion);
  reducer.end();
  return reducer.snapshot;
}
/** Safe inside an application/json script element; no executable data or private context is accepted. */
export function serializePublicSnapshot<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  groups: readonly string[],
  raw: unknown,
): string {
  const escapes: Readonly<Record<string, string>> = {
    "<": "\\u003c",
    ">": "\\u003e",
    "&": "\\u0026",
    "\u2028": "\\u2028",
    "\u2029": "\\u2029",
  };
  return JSON.stringify(validatePublicSnapshot(contract, groups, raw)).replace(
    /[<>&\u2028\u2029]/gu,
    (value) => escapes[value] ?? value,
  );
}
