import * as z from "zod";
import { resourceIdentitySchema, settlementSchema } from "../domain/control-contracts.ts";

/** Local adapter evidence; this marker is never part of an authority or client DTO. */
export const sourceOperationSettlementSchema = settlementSchema.extend({
  localDispatch: z
    .strictObject({
      state: z.literal("not_started"),
      resourceIdentity: resourceIdentitySchema,
    })
    .optional(),
});

type ParsedSourceOperationSettlement = z.infer<typeof sourceOperationSettlementSchema>;

/** Preserve exact optional port properties; both field shapes come from the runtime schema. */
export type SourceOperationSettlement = Omit<
  ParsedSourceOperationSettlement,
  "resourceIdentity" | "localDispatch"
> & {
  readonly resourceIdentity?: NonNullable<ParsedSourceOperationSettlement["resourceIdentity"]>;
  readonly localDispatch?: NonNullable<ParsedSourceOperationSettlement["localDispatch"]>;
};
