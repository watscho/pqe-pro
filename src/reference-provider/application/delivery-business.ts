import * as z from "zod";
import type { Clock } from "../../execution/application/ports.ts";
import { delay } from "../../execution/application/ports.ts";
import type { CooperativeBusiness } from "../../provider/application/ports.ts";
const request = z.strictObject({
  product_ids: z.array(z.string().min(1).max(128)).max(50),
  destination_token: z.string().min(1).max(512),
  context_version: z.string().min(1).max(64),
});
export const deliveryDestinationSchema = z.strictObject({
  version: z.string().min(1).max(64),
  days: z.number().int().min(0).max(365),
  feeMinor: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  currency: z.string().regex(/^[A-Z]{3}$/u),
});
export function deliveryBusiness(options: {
  readonly clock: Clock;
  readonly computationMs: number;
  readonly destinations: ReadonlyMap<string, z.infer<typeof deliveryDestinationSchema>>;
}): CooperativeBusiness {
  if (
    !Number.isSafeInteger(options.computationMs) ||
    options.computationMs < 0 ||
    options.computationMs > 800 ||
    !options.destinations.size ||
    options.destinations.size > 128
  ) {
    throw new Error("INVALID_REFERENCE_DELIVERY_PROFILE");
  }
  const destinations = new Map(
    [...options.destinations].map(([key, value]) => [
      key,
      Object.freeze(deliveryDestinationSchema.parse(value)),
    ]),
  );
  const clock = options.clock;
  const duration = options.computationMs;
  return Object.freeze({
    scope: "runtime_owned",
    async execute(raw: unknown, context: { readonly signal: AbortSignal }) {
      const input = request.parse(raw);
      if (new Set(input.product_ids).size !== input.product_ids.length) {
        throw new Error("DUPLICATE_PROVIDER_ID");
      }
      const target = destinations.get(input.destination_token);
      if (target?.version !== input.context_version) {
        throw new Error("DESTINATION_UNAUTHORIZED");
      }
      await delay(clock, duration, context.signal);
      return {
        quotes: input.product_ids.map((id) => ({
          product_id: id,
          promise_days: target.days,
          fee_minor: target.feeMinor,
          fee_currency: target.currency,
        })),
      };
    },
  });
}
