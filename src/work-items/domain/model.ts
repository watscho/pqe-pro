import * as z from "zod";
import { workId, workInput } from "./public-model.ts";
export { workId, workInput, workBase, workGroups } from "./public-model.ts";
export const workIdentity = z.strictObject({ workspaceRole: z.enum(["viewer", "editor"]) });
export const workAuthorization = z.strictObject({
  boardId: workInput.shape.boardId,
  auditVisible: z.boolean(),
});
export const workCursorKey = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
export const workCursor = z.strictObject({ id: workId, key: workCursorKey });
export type WorkCursor = z.infer<typeof workCursor>;
