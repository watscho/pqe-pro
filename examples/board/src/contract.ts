// The public contract, shared by the server and every client.
import * as z from "zod";
import { defineContract } from "@pqe-pro/core/protocol";

export const boardContract = defineContract({
  id: "boards.items.v1",
  // A list with slow details. The browser and the server take their sizes from here.
  mode: "page",
  limits: { maxPageSize: 50 },
  input: z.strictObject({
    board: z.string().min(1).max(64),
    size: z.number().int().min(1).max(50),
  }),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: {
    // Optional and slower: delivered in one `patch` after the `initial` event.
    activity: z.strictObject({ count: z.number().int().nonnegative() }),
  },
});
