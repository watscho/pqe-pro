import type { AuthorizedCatalogContext, CatalogInput, TrustedScope } from "../domain/model.ts";
import type { TaskContext } from "../../execution/application/ports.ts";

export interface CatalogRepository {
  authorize(
    input: CatalogInput,
    wantsDelivery: boolean,
    scope: TrustedScope,
    context: TaskContext<null>,
    ids?: readonly string[],
  ): Promise<unknown>;
  list(scope: TrustedScope, context: TaskContext<AuthorizedCatalogContext>): Promise<unknown>;
}
export interface DeliveryProvider {
  batch(ids: readonly string[], context: TaskContext<AuthorizedCatalogContext>): Promise<unknown>;
}
