import * as z from "zod";
import { productSchema, deliverySchema } from "./public-model.ts";
import { boundedText, cursorToken } from "../../execution/domain/text.ts";
export const registeredProduct = productSchema;
export const registeredCatalogInput = z.strictObject({
  categoryId: z.literal("chairs"),
  pageSize: z.number().int().min(1).max(50).default(18),
  sort: z.enum(["newest", "priceAsc"]),
  cursor: cursorToken.optional(),
  deliveryContextId: boundedText(128).optional(),
});
export const reviewValue = z
  .strictObject({
    rating: z.number().min(0).max(5).nullable(),
    reviewCount: z.number().int().nonnegative().max(2147483647),
  })
  .refine((value) => (value.reviewCount === 0 ? value.rating === null : value.rating !== null));
export const catalogGroupSchemas = Object.freeze({
  reviews: reviewValue,
  delivery: deliverySchema,
});
