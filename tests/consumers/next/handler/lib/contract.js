import { defineContract } from "@pqe-pro/core/protocol";
import { z } from "zod";

const cell = z.strictObject({ text: z.string() });
export const contract = defineContract({
  id: "board.v1",
  mode: "card",
  input: z.strictObject({ slowMs: z.number().int().max(1000) }),
  base: z.strictObject({ id: z.string(), owner: z.string() }),
  groups: { fast: cell, slow: cell },
});
