import { z } from "zod";
import type { SqlVariant } from "../../execution/infrastructure/postgres/source.ts";
import { entityIdSchema } from "../domain/model.ts";
import {
  catalogRootRow,
  catalogMembershipRows,
  reviewsRows,
  catalogCursorKey,
} from "../domain/registered-model.ts";
const pageParameters = z
  .tuple([z.number().int().min(1).max(50), catalogCursorKey.nullable(), entityIdSchema.nullable()])
  .refine((value) => (value[1] === null) === (value[2] === null));
function rootSql(order: "newest" | "priceAsc"): string {
  const key = order === "newest" ? "created_us" : "price_minor";
  const direction = order === "newest" ? "DESC" : "ASC";
  const comparison = order === "newest" ? "<" : ">";
  return `WITH candidates AS (SELECT * FROM catalog.products WHERE $2::bigint IS NULL OR (${key},id) ${comparison} ($2::bigint,$3::uuid) ORDER BY ${key} ${direction},id ${direction} LIMIT $1+1) SELECT id::text,name,price_minor::text AS "priceMinor",currency,NULL::text AS "imageUrl",created_us::text,(SELECT count(*)>$1 FROM candidates) AS has_next FROM candidates ORDER BY ${key} ${direction},id ${direction} LIMIT $1`;
}
export const catalogSqlVariants: readonly SqlVariant[] = Object.freeze([
  {
    id: "catalog.authorize",
    text: "SELECT m.scope_version,d.context_id,d.context_version,d.destination_token FROM catalog.memberships m LEFT JOIN catalog.delivery_contexts d ON d.tenant_id=m.tenant_id AND d.principal_id=m.principal_id AND d.context_id=$3 WHERE m.principal_id=$1 AND m.scope_version=$2 AND ($4::uuid[] IS NULL OR (SELECT count(*) FROM catalog.products WHERE id=ANY($4))=cardinality($4))",
    parameters: z.tuple([
      z.string().nullable(),
      z.string(),
      z.string().nullable(),
      z.array(entityIdSchema).max(50).nullable(),
    ]),
    row: catalogMembershipRows.element,
    maxRows: 1,
    maxBytes: 4096,
  },
  {
    id: "catalog.newest",
    text: rootSql("newest"),
    parameters: pageParameters,
    row: catalogRootRow,
    maxRows: 50,
    maxBytes: 65536,
  },
  {
    id: "catalog.price",
    text: rootSql("priceAsc"),
    parameters: pageParameters,
    row: catalogRootRow,
    maxRows: 50,
    maxBytes: 65536,
  },
  {
    id: "catalog.reviews",
    text: "SELECT id::text,rating::text,review_count FROM catalog.reviews WHERE id=ANY($1::uuid[]) ORDER BY id",
    parameters: z.tuple([z.array(entityIdSchema).max(50)]),
    row: reviewsRows.element,
    maxRows: 50,
    maxBytes: 65536,
  },
]);
