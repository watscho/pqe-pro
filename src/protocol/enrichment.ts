import * as z from "zod";
import type { Entity } from "../execution/domain/query-model.ts";
import { exactIds, parseCell, plainBytes, freezePlain } from "../execution/domain/query-model.ts";
import type {
  PublicContract,
  Schemas,
  LoaderResult,
} from "../execution/application/generic-contracts.ts";
import { summarize } from "./progressive.ts";
import { publicEnvelopeStructure } from "../execution/domain/json-structure.ts";
export interface EnrichmentResponse {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly query: string;
  readonly status: "full" | "partial";
  readonly groups: readonly {
    readonly group: string;
    readonly items: readonly { readonly id: string; readonly result: LoaderResult<unknown> }[];
  }[];
  readonly summary: ReturnType<typeof summarize>;
  readonly elapsedMs: number;
}
const responseSchema = z.strictObject({
  protocolVersion: z.literal(1),
  requestId: z.string().min(1).max(64),
  query: z.string().min(1).max(128),
  status: z.enum(["full", "partial"]),
  groups: z
    .array(
      z.strictObject({
        group: z.string(),
        items: z
          .array(z.strictObject({ id: z.string(), result: z.unknown() }))
          .min(1)
          .max(50),
      }),
    )
    .min(1)
    .max(4),
  summary: z.strictObject({
    entities: z.number().int().nonnegative(),
    requestedCells: z.number().int().nonnegative(),
    ready: z.number().int().nonnegative(),
    unavailable: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
  elapsedMs: z.number().nonnegative(),
});
export function validateEnrichment<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  raw: unknown,
  names: readonly string[],
  ids: readonly string[],
  requestId: string,
): EnrichmentResponse {
  const structure = publicEnvelopeStructure(
    contract.limits.maxPageSize,
    names.length,
    "enrichment",
  );
  if (plainBytes(raw, structure) > contract.limits.maxResponseBytes) {
    throw new Error("ENRICHMENT_RESPONSE_LIMIT");
  }
  const response = responseSchema.parse(raw);
  if (
    response.query !== contract.id ||
    response.requestId !== requestId ||
    new Set(names).size !== names.length ||
    response.groups.length !== names.length ||
    new Set(response.groups.map((group) => group.group)).size !== names.length
  ) {
    throw new Error("INVALID_ENRICHMENT_RESPONSE");
  }
  const groups = response.groups.map((group) => {
    const schema = contract.groups[group.group];
    if (!schema || !names.includes(group.group)) {
      throw new Error("INVALID_ENRICHMENT_GROUP");
    }
    exactIds(group.items, ids);
    return {
      group: group.group,
      items: group.items.map((row) => ({
        id: row.id,
        result: parseCell(schema, row.result, contract.limits.maxGroupValueBytes),
      })),
    };
  });
  const summary = summarize(
    ids.length,
    names.length,
    groups.flatMap((group) => group.items.map((row) => row.result)),
  );
  if (
    JSON.stringify(summary) !== JSON.stringify(response.summary) ||
    response.status !== (summary.error + summary.skipped ? "partial" : "full")
  ) {
    throw new Error("INVALID_ENRICHMENT_SUMMARY");
  }
  const result = { ...response, groups, summary };
  freezePlain(result);
  return result;
}
