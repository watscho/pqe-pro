import { z } from "zod";

function utf8Length(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

export const catalogText = (bytes: number) =>
  z
    .string()
    .min(1)
    .refine(
      // eslint-disable-next-line no-control-regex -- This boundary deliberately rejects ASCII control bytes.
      (value) => utf8Length(value) <= bytes && !/[\u0000-\u001f\u007f]/u.test(value),
      "Invalid text length or control character",
    );
export const entityIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
export const moneySchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .pipe(z.string().refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n));
export const currencySchema = z.literal("GEL");
export const productSchema = z.strictObject({
  id: entityIdSchema,
  name: catalogText(256),
  priceMinor: moneySchema,
  currency: currencySchema,
  imageUrl: z.null(),
});
export type Product = z.infer<typeof productSchema>;
export const deliverySchema = z.strictObject({
  estimatedDays: z.number().int().min(0).max(365),
  feeMinor: moneySchema,
  currency: currencySchema,
});
export type Delivery = z.infer<typeof deliverySchema>;
