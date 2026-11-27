import { z } from "zod";
import { workId, workBase, workGroups } from "./public-model.ts";
export { workId, workInput, workBase, workGroups } from "./public-model.ts";
export const workIdentity = z.strictObject({ workspaceRole: z.enum(["viewer", "editor"]) });
export const workAuthorization = z.strictObject({
  boardId: z.string().min(1).max(64),
  auditVisible: z.boolean(),
});
export const workMemberships = z
  .array(z.strictObject({ board_id: z.string(), scope_version: z.string() }))
  .max(1);
export const workEnrichment = z
  .array(
    z.strictObject({
      id: workId,
      activity: z.number().int().nonnegative(),
      owner_name: z.string().max(128),
      labels: workGroups.labels.shape.labels,
      audit_revision: z.number().int().nonnegative(),
    }),
  )
  .max(50);
export const workPage = z.array(workBase).max(50);
export const workCursorKey = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
export const workCursor = z.strictObject({ id: workId, key: workCursorKey });
export type WorkCursor = z.infer<typeof workCursor>;
export const workRootRow = workBase.extend({ created_us: workCursorKey, has_next: z.boolean() });
export const workRootRows = z.array(workRootRow).max(50);
