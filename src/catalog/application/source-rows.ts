import * as z from "zod";
import { deliverySchema, entityIdSchema } from "../domain/public-model.ts";
import { registeredProduct } from "../domain/public-query.ts";
import { catalogCursor } from "../domain/registered-model.ts";

/**
 * What the catalog sources return: the query checks these shapes and the SQL statements declare
 * them. Column names stay here and never reach the domain.
 */
export const catalogRootRow = registeredProduct.extend({
  created_us: catalogCursor.shape.key,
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
