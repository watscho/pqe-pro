import { z } from "zod";
import {
  authorizationSchema,
  type AuthorizedCatalogContext,
} from "../../src/catalog/domain/authorization.ts";
import { inputSchema } from "./protocol.ts";
import { productSchema, currencySchema } from "../../src/catalog/domain/public-model.ts";

import { boundedText as text } from "../../src/execution/domain/text.ts";
export type { AuthorizedCatalogContext };
export { inputSchema };
export * from "../../src/catalog/domain/public-model.ts";

export const pageSchema = z
  .strictObject({
    items: z.array(productSchema).max(50),
    pageInfo: z.strictObject({ endCursor: z.null(), hasNextPage: z.literal(false) }),
  })
  .refine(
    (page) => new Set(page.items.map((item) => item.id)).size === page.items.length,
    "Duplicate root ID",
  );

export type CatalogInput = z.infer<typeof inputSchema>;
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
