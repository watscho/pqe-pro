import * as z from "zod";
import { entityIdSchema } from "./public-model.ts";
import { authorizationSchema } from "./authorization.ts";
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
