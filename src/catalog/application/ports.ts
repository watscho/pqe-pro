import type { AuthorizedCatalogContext, CatalogInput, TrustedScope } from "../domain/model.ts";
import type { LabTaskContext } from "../../execution/application/ports.ts";

export interface CatalogRepository {
  authorize(
    input: CatalogInput,
    wantsDelivery: boolean,
    scope: TrustedScope,
    context: LabTaskContext<null>,
    ids?: readonly string[],
  ): Promise<unknown>;
  list(scope: TrustedScope, context: LabTaskContext<AuthorizedCatalogContext>): Promise<unknown>;
}
export interface DeliveryProvider {
  batch(
    ids: readonly string[],
    context: LabTaskContext<AuthorizedCatalogContext>,
  ): Promise<unknown>;
}
