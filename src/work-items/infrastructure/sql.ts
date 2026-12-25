import * as z from "zod";
import type { SqlVariant } from "../../execution/application/sql-variant.ts";
import { workRootRow, workMemberships, workEnrichment } from "../application/source-rows.ts";
import { workId, workCursorKey } from "../domain/model.ts";
/** The authorized tenant from the server-side identity; every business statement filters by it. */
const tenantParameter = z.string().min(1).max(128);
const enrichmentText =
  "SELECT id,activity,owner_name,labels,audit_revision FROM work_items.enrichment WHERE tenant_id=$2::text AND id=ANY($1::text[]) ORDER BY id";
export const workSqlVariants: readonly SqlVariant[] = Object.freeze([
  {
    id: "work.authorize",
    text: "SELECT board_id,scope_version FROM work_items.memberships WHERE tenant_id=$5::text AND principal_id=$1 AND scope_version=$2 AND board_id=$3 AND ($4::text[] IS NULL OR (SELECT count(*) FROM work_items.items WHERE tenant_id=$5::text AND board_id=$3 AND id=ANY($4))=cardinality($4))",
    parameters: z.tuple([
      z.string().nullable(),
      z.string(),
      z.string(),
      z.array(workId).max(50).nullable(),
      tenantParameter,
    ]),
    row: workMemberships.element,
    maxRows: 1,
    maxBytes: 4096,
  },
  {
    id: "work.root",
    text: "WITH candidates AS (SELECT id,title,priority,created_us FROM work_items.items WHERE tenant_id=$5::text AND board_id=$1 AND ($3::bigint IS NULL OR (created_us,id)<($3::bigint,$4::text)) ORDER BY created_us DESC,id DESC LIMIT $2+1) SELECT id,title,priority,created_us::text,(SELECT count(*)>$2 FROM candidates) AS has_next FROM candidates ORDER BY created_us DESC,id DESC LIMIT $2",
    parameters: z
      .tuple([
        z.string(),
        z.number().int().min(1).max(50),
        workCursorKey.nullable(),
        workId.nullable(),
        tenantParameter,
      ])
      .refine((values) => (values[2] === null) === (values[3] === null)),
    row: workRootRow,
    maxRows: 50,
    maxBytes: 65536,
  },
  ...["activity", "owners", "labels", "audit"].map((name) => ({
    id: `work.${name}`,
    text: enrichmentText,
    parameters: z.tuple([z.array(workId).max(50), tenantParameter]),
    row: workEnrichment.element,
    maxRows: 50,
    maxBytes: 65536,
  })),
]);
