import * as z from "zod";
import { workBase, workCursorKey, workGroups, workId, workInput } from "../domain/model.ts";

/**
 * What the work-item source returns: the query checks these shapes and the SQL statements declare
 * them. Column names stay here and never reach the domain.
 */
export const workMemberships = z
  .array(
    z.strictObject({
      board_id: workInput.shape.boardId,
      scope_version: z.string().min(1).max(128),
    }),
  )
  .max(1);
export const workEnrichment = z
  .array(
    z.strictObject({
      id: workId,
      activity: z.number().int().nonnegative(),
      owner_name: workGroups.owners.shape.name,
      labels: workGroups.labels.shape.labels,
      audit_revision: z.number().int().nonnegative(),
    }),
  )
  .max(50);
export const workRootRow = workBase.extend({ created_us: workCursorKey, has_next: z.boolean() });
export const workRootRows = z.array(workRootRow).max(50);
