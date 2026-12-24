import * as z from "zod";
import { workId, workBase, workGroups, workInput } from "./public-model.ts";
export { workId, workInput, workBase, workGroups } from "./public-model.ts";
export const workIdentity = z.strictObject({ workspaceRole: z.enum(["viewer", "editor"]) });
export const workAuthorization = z.strictObject({
  boardId: workInput.shape.boardId,
  auditVisible: z.boolean(),
});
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
export const workCursorKey = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
export const workCursor = z.strictObject({ id: workId, key: workCursorKey });
export type WorkCursor = z.infer<typeof workCursor>;
export const workRootRow = workBase.extend({ created_us: workCursorKey, has_next: z.boolean() });
export const workRootRows = z.array(workRootRow).max(50);
