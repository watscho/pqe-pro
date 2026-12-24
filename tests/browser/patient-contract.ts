import { z } from "zod";
import { defineContract } from "../../src/protocol/contract.ts";

const text = z.strictObject({ text: z.string() });
export const customerContract = defineContract({
  id: "customer.v1",
  mode: "patient",
  input: z.strictObject({ id: z.string() }),
  base: z.strictObject({ id: z.string() }),
  groups: { orders: text, summary: text },
});
