import * as z from "zod";
import type { SqlVariant } from "../../execution/application/sql-variant.ts";
import { entityIdSchema, moneySchema } from "../domain/public-model.ts";
import { catalogRootRow, catalogMembershipRows, reviewsRows } from "../application/source-rows.ts";
/** The price or the creation instant of the last row; both are non-negative 64-bit integers. */
const catalogCursorKey = moneySchema;
/** The authorized tenant from the server-side identity; every business statement filters by it. */
const tenantParameter = z.string().min(1).max(128);
const pageParameters = z
  .tuple([
    z.number().int().min(1).max(50),
    catalogCursorKey.nullable(),
    entityIdSchema.nullable(),
    tenantParameter,
  ])
  .refine((value) => (value[1] === null) === (value[2] === null));
function rootSql(order: "newest" | "priceAsc"): string {
  const key = order === "newest" ? "created_us" : "price_minor";
  const direction = order === "newest" ? "DESC" : "ASC";
  const comparison = order === "newest" ? "<" : ">";
  // Older reference fixtures lack image_url. Extract only that key from the bounded page.
  return `WITH candidates AS (SELECT * FROM catalog.products WHERE tenant_id=$4::text AND ($2::bigint IS NULL OR (${key},id) ${comparison} ($2::bigint,$3::uuid)) ORDER BY ${key} ${direction},id ${direction} LIMIT $1+1) SELECT id::text,name,price_minor::text AS "priceMinor",currency,to_jsonb(candidates)->>'image_url' AS "imageUrl",created_us::text,(SELECT count(*)>$1 FROM candidates) AS has_next FROM candidates ORDER BY ${key} ${direction},id ${direction} LIMIT $1`;
}
export const catalogSqlVariants: readonly SqlVariant[] = Object.freeze([
  {
    id: "catalog.authorize",
    text: "SELECT m.scope_version,d.context_id,d.context_version,d.destination_token FROM catalog.memberships m LEFT JOIN catalog.delivery_contexts d ON d.tenant_id=$5::text AND d.principal_id=m.principal_id AND d.context_id=$3 WHERE m.tenant_id=$5::text AND m.principal_id=$1 AND m.scope_version=$2 AND ($4::uuid[] IS NULL OR (SELECT count(*) FROM catalog.products WHERE tenant_id=$5::text AND id=ANY($4))=cardinality($4))",
    parameters: z.tuple([
      z.string().nullable(),
      z.string(),
      z.string().nullable(),
      z.array(entityIdSchema).max(50).nullable(),
      tenantParameter,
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
    // §14.6: one row per requested id; an accessible product without a stats row is a fixture defect.
    id: "catalog.reviews",
    text: "SELECT requested.id::text AS id,p.id IS NOT NULL AS accessible,r.rating::text AS rating,r.review_count FROM unnest($1::uuid[]) WITH ORDINALITY AS requested(id,ord) LEFT JOIN catalog.products p ON p.tenant_id=$2::text AND p.id=requested.id LEFT JOIN catalog.reviews r ON r.tenant_id=$2::text AND r.id=p.id ORDER BY requested.ord",
    parameters: z.tuple([z.array(entityIdSchema).max(50), tenantParameter]),
    row: reviewsRows.element,
    maxRows: 50,
    maxBytes: 65536,
  },
]);
