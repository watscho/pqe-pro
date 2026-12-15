import type { AuthorizedCatalogContext, CatalogInput, TrustedScope } from "./inputs.ts";
import type { FixtureContext } from "./fixtures.ts";

export interface CatalogRepository {
  authorize(
    input: CatalogInput,
    wantsDelivery: boolean,
    scope: TrustedScope,
    context: FixtureContext<null>,
    ids?: readonly string[],
  ): Promise<unknown>;
  list(scope: TrustedScope, context: FixtureContext<AuthorizedCatalogContext>): Promise<unknown>;
}
export interface DeliveryProvider {
  batch(
    ids: readonly string[],
    context: FixtureContext<AuthorizedCatalogContext>,
  ): Promise<unknown>;
}
