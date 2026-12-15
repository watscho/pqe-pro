import { defineContract } from "@pqe-pro/core/protocol";
import { z } from "zod";

export const contract = defineContract({
  id: "next.items.v1",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: { detail: z.strictObject({ count: z.number().int() }) },
});
