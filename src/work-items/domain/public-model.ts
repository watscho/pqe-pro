import { z } from "zod";
export const workId = z.string().regex(/^WK-[0-9]{6}$/u);
export const workInput = z.strictObject({
  boardId: z.string().min(1).max(64),
  pageSize: z.number().int().min(1).max(50).default(18),
  cursor: z.string().min(1).max(2048).optional(),
});
export const workBase = z.strictObject({
  id: workId,
  title: z.string().min(1).max(256),
  priority: z.number().int().min(1).max(4),
});
export const workGroups = Object.freeze({
  activity: z.strictObject({ count: z.number().int().nonnegative() }),
  owners: z.strictObject({ name: z.string().min(1).max(128) }),
  labels: z.strictObject({ labels: z.array(z.string().min(1).max(32)).max(8) }),
  audit: z.strictObject({ revision: z.number().int().nonnegative() }),
});
