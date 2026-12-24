import * as z from "zod";
import { entityIdSchema, moneySchema, currencySchema } from "../domain/public-model.ts";
import { exactIds } from "../../execution/domain/query-model.ts";
const command = z.strictObject({
  ids: z.array(entityIdSchema).max(50),
  destinationToken: z.string().min(1).max(512),
  contextVersion: z.string().min(1).max(64),
});
const quotes = z.strictObject({
  quotes: z
    .array(
      z.strictObject({
        product_id: entityIdSchema,
        promise_days: z.number().int().min(0).max(365),
        fee_minor: moneySchema,
        fee_currency: currencySchema,
      }),
    )
    .max(50),
});
/** Catalog owns the normalized value. Provider wire names never enter the domain model. */
export const catalogDeliveryCodec = Object.freeze({
  encode(raw: unknown): unknown {
    const input = command.parse(raw);
    exactIds(input.ids.map((id) => ({ id })));
    return {
      product_ids: input.ids,
      destination_token: input.destinationToken,
      context_version: input.contextVersion,
    };
  },
  decode(raw: unknown): unknown {
    const body = quotes.parse(raw);
    exactIds(body.quotes.map((quote) => ({ id: quote.product_id })));
    return body.quotes.map((quote) => ({
      id: quote.product_id,
      result: {
        status: "ready",
        value: {
          estimatedDays: quote.promise_days,
          feeMinor: quote.fee_minor,
          currency: quote.fee_currency,
        },
      },
    }));
  },
});
