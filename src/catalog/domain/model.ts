import { z } from "zod";
import { entityIdSchema, productSchema, currencySchema } from "./public-model.ts";
export * from "./public-model.ts";

function utf8Length(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

const text = (bytes: number) =>
  z
    .string()
    .min(1)
    .refine(
      // eslint-disable-next-line no-control-regex -- This boundary deliberately rejects ASCII control bytes.
      (value) => utf8Length(value) <= bytes && !/[\u0000-\u001f\u007f]/u.test(value),
      "Invalid text length or control character",
    );
export const pageSchema = z
  .strictObject({
    items: z.array(productSchema).max(50),
    pageInfo: z.strictObject({ endCursor: z.null(), hasNextPage: z.literal(false) }),
  })
  .refine(
    (page) => new Set(page.items.map((item) => item.id)).size === page.items.length,
    "Duplicate root ID",
  );
export type ProductPage = z.infer<typeof pageSchema>;
export const inputSchema = z.strictObject({
  categoryId: z.literal("chairs"),
  pageSize: z.literal(18).optional(),
  sort: z.literal("newest"),
  deliveryContextId: text(128).optional(),
});
export type CatalogInput = z.infer<typeof inputSchema>;
export const querySchema = z
  .strictObject({
    protocolVersion: z.literal(1),
    query: z.literal("products.list.v1"),
    input: inputSchema,
    defer: z.array(z.literal("delivery")).max(1).optional(),
  })
  .superRefine((request, context) => {
    if (request.defer?.includes("delivery") && !request.input.deliveryContextId) {
      context.addIssue({ code: "custom", message: "Delivery context required" });
    }
  });
export type CatalogRequest = z.infer<typeof querySchema>;
export const authorizationSchema = z.strictObject({
  deliveryContext: z
    .strictObject({
      contextId: text(128),
      contextVersion: text(64),
      providerDestinationToken: text(512),
    })
    .nullable(),
});
export type AuthorizedCatalogContext = Readonly<z.infer<typeof authorizationSchema>>;
export const enrichmentRequestSchema = z
  .strictObject({
    ids: z.array(entityIdSchema).min(1).max(50),
    deliveryContextId: text(128),
  })
  .refine((request) => new Set(request.ids).size === request.ids.length, "Duplicate input ID");
export type EnrichmentRequest = z.infer<typeof enrichmentRequestSchema>;

export const trustedScopeSchema = z.strictObject({
  tenantId: z.uuid(),
  principalId: text(64),
  priceListId: text(64),
  currency: currencySchema,
});
export type TrustedScope = Readonly<z.infer<typeof trustedScopeSchema>>;

export function assertCatalogScope(scope: TrustedScope): void {
  trustedScopeSchema.parse(scope);
}

export function freezeAuthorization(
  value: unknown,
  requestedContext: string | undefined,
  wantsDelivery: boolean,
): AuthorizedCatalogContext {
  const parsed = authorizationSchema.parse(value);
  if (
    wantsDelivery
      ? parsed.deliveryContext?.contextId !== requestedContext
      : parsed.deliveryContext !== null
  ) {
    throw new Error("INVALID_AUTHORIZATION_RESULT");
  }
  if (parsed.deliveryContext) {
    Object.freeze(parsed.deliveryContext);
  }
  return Object.freeze(parsed);
}
