import { z } from "zod";
import { defineContract } from "progressive-query-engine/protocol";

/** Host-owned public Work Items contract; no authorization or infrastructure fields cross this boundary. */
export const nativeContract = defineContract({
  id: "work-items.list.v1",
  input: z.strictObject({
    boardId: z.string().min(1).max(64),
    pageSize: z.number().int().min(1).max(50).default(18),
    cursor: z.string().min(1).max(2048).optional(),
  }),
  base: z.strictObject({
    id: z.string().regex(/^WK-[0-9]{6}$/u),
    title: z.string().min(1).max(256),
    priority: z.number().int().min(1).max(4),
  }),
  groups: {
    activity: z.strictObject({ count: z.number().int().nonnegative() }),
    owners: z.strictObject({ name: z.string().min(1).max(128) }),
    labels: z.strictObject({ labels: z.array(z.string().min(1).max(32)).max(8) }),
    audit: z.strictObject({ revision: z.number().int().nonnegative() }),
  },
});
export const nativeGroups = ["activity", "owners", "labels", "audit"] as const;
