import { z } from "zod";
import { productSchema, deliverySchema } from "./public-model.ts";
export const registeredProduct = productSchema;
export const registeredCatalogInput = z.strictObject({
  categoryId: z.literal("chairs"),
  pageSize: z.number().int().min(1).max(50).default(18),
  sort: z.enum(["newest", "priceAsc"]),
  cursor: z.string().min(1).max(2048).optional(),
  deliveryContextId: z.string().min(1).max(128).optional(),
});
export const reviewValue = z
  .strictObject({
    rating: z.number().min(0).max(5).nullable(),
    reviewCount: z.number().int().nonnegative(),
  })
  .refine((value) => (value.reviewCount === 0 ? value.rating === null : value.rating !== null));
export const catalogGroupSchemas = Object.freeze({
  reviews: reviewValue,
  delivery: deliverySchema,
});
