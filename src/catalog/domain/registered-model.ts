import * as z from "zod";
import { entityIdSchema, deliverySchema, moneySchema } from "./public-model.ts";
import { authorizationSchema } from "./authorization.ts";
import { registeredProduct } from "./public-query.ts";
export {
  registeredProduct,
  registeredCatalogInput,
  catalogGroupSchemas,
  reviewValue,
} from "./public-query.ts";
export const catalogIdentityContext = z.strictObject({
  priceListId: z.literal("retail"),
  currency: z.literal("GEL"),
});
export const catalogAuthorization = authorizationSchema.extend({
  priceListId: z.literal("retail"),
  currency: z.literal("GEL"),
});
const int64Text = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
export const catalogCursor = z.strictObject({ id: entityIdSchema, key: int64Text });
export type CatalogCursor = z.infer<typeof catalogCursor>;
export const catalogRootRow = registeredProduct.extend({
  created_us: int64Text,
  has_next: z.boolean(),
});
export const catalogRootRows = z.array(catalogRootRow).max(50);
export const catalogMembershipRows = z
  .array(
    z.strictObject({
      scope_version: z.string(),
      context_id: z.string().nullable(),
      context_version: z.string().nullable(),
      destination_token: z.string().nullable(),
    }),
  )
  .max(1);
/** One row per requested id; stats are null when the product or its stats row is absent. */
export const reviewsRows = z
  .array(
    z.strictObject({
      id: entityIdSchema,
      accessible: z.boolean(),
      rating: z.string().nullable(),
      review_count: z.number().int().nonnegative().nullable(),
    }),
  )
  .max(50);
export const catalogDeliveryRows = z
  .array(
    z.strictObject({
      id: entityIdSchema,
      result: z.strictObject({ status: z.literal("ready"), value: deliverySchema }),
    }),
  )
  .max(50);
export const catalogCursorKey = moneySchema;
