import { z } from "zod";
import { defineContract } from "../../src/protocol/contract.ts";

export const searchContract = defineContract({
  id: "search.v1",
  mode: "search",
  input: z.strictObject({ text: z.string().max(100) }),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: {},
});
