import { defineContract } from "../../src/protocol/contract.ts";
import { ProgressiveReducer, type BatchRow } from "../../src/protocol/progressive.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { validateEnrichment } from "../../src/protocol/enrichment.ts";
import { parseCell } from "../../src/execution/domain/query-model.ts";
import { catalogContract } from "../../src/catalog/application/public-contract.ts";
import { deliverySchema, type Delivery } from "../../src/catalog/domain/public-model.ts";
import { registeredCatalogInput } from "../../src/catalog/domain/public-query.ts";
import { z } from "zod";
export const inputSchema = registeredCatalogInput
  .omit({ cursor: true })
  .extend({ pageSize: z.literal(18).optional(), sort: z.literal("newest") });

export const deliveryContract = defineContract({
  id: catalogContract.id,
  input: inputSchema,
  base: catalogContract.base,
  groups: { delivery: deliverySchema },
});
export type Batch = readonly BatchRow<Delivery>[];
export const deliveryInput = {
  categoryId: "chairs",
  sort: "newest",
  pageSize: 18,
  deliveryContextId: "demo-home",
} as const;
export function enrichmentRequest(ids: readonly string[]) {
  return {
    protocolVersion: 1,
    query: deliveryContract.id,
    input: deliveryInput,
    defer: ["delivery"],
    ids,
  };
}
export function deliveryReducer(delivery: boolean, id: string | null | undefined) {
  if (!id) {
    throw new Error("MISSING_REQUEST_ID");
  }
  return new ProgressiveReducer(deliveryContract, delivery ? ["delivery"] : [], id);
}
export function readSnapshot(raw: unknown, delivery: boolean, id: string | null | undefined) {
  const value = validatePublicSnapshot(deliveryContract, delivery ? ["delivery"] : [], raw);
  if (!value.initial || !value.completion || value.initial.requestId !== id) {
    throw new Error("INVALID_SNAPSHOT");
  }
  return { ...value, initial: value.initial, completion: value.completion };
}
export function readEnrichment(
  raw: unknown,
  ids: readonly string[],
  id: string | null | undefined,
) {
  if (!id) {
    throw new Error("MISSING_REQUEST_ID");
  }
  const value = validateEnrichment(deliveryContract, raw, ["delivery"], ids, id);
  const group = value.groups[0];
  if (!group) {
    throw new Error("MISSING_DELIVERY");
  }
  const items = group.items.map((row) => ({
    id: row.id,
    result: parseCell(deliverySchema, row.result, deliveryContract.limits.maxGroupValueBytes),
  }));
  return { ...value, items };
}
