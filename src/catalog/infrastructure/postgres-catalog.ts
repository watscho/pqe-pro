import { z } from "zod";
import type { CatalogRepository } from "../application/ports.ts";
import {
  assertCatalogScope,
  type AuthorizedCatalogContext,
  type CatalogInput,
  type TrustedScope,
} from "../domain/model.ts";
import {
  OperationError,
  type Metrics,
  type LabTaskContext,
} from "../../execution/application/ports.ts";
import { type PostgresExecutor } from "./postgres-executor.ts";

const authorizationRow = z.strictObject({
  contextId: z.string(),
  contextVersion: z.string(),
  providerDestinationToken: z.string(),
});

export class PostgresCatalog implements CatalogRepository {
  #executor: PostgresExecutor;
  #metrics: Metrics;
  constructor(executor: PostgresExecutor, metrics: Metrics) {
    this.#executor = executor;
    this.#metrics = metrics;
  }
  async authorize(
    input: CatalogInput,
    wantsDelivery: boolean,
    scope: TrustedScope,
    context: LabTaskContext<null>,
    ids?: readonly string[],
  ): Promise<unknown> {
    try {
      assertCatalogScope(scope);
    } catch {
      throw new OperationError("FORBIDDEN", 403);
    }
    if (!wantsDelivery && !ids) {
      return { deliveryContext: null };
    }
    this.#metrics.increment("preparationCalls");
    const rows = await this.#executor.read(scope, context, "preparation", {
      text: `/*pqe.authorize*/ SELECT context_id AS "contextId", context_version AS "contextVersion", destination_token AS "providerDestinationToken"
      FROM pqe.delivery_contexts c WHERE c.tenant_id=$1::uuid AND c.principal_id=$2 AND c.price_list_id=$3 AND c.currency=$4 AND c.context_id=$5
      AND ($6::uuid[] IS NULL OR (SELECT count(*) FROM pqe.catalog_product_cards p WHERE p.tenant_id=$1::uuid AND p.price_list_id=$3 AND p.currency=$4 AND p.published AND p.id=ANY($6::uuid[]))=cardinality($6::uuid[]))`,
      values: [
        scope.tenantId,
        scope.principalId,
        scope.priceListId,
        scope.currency,
        input.deliveryContextId,
        ids ?? null,
      ],
    });
    if (rows.length !== 1) {
      throw new OperationError("FORBIDDEN", 403);
    }
    return { deliveryContext: authorizationRow.parse(rows[0]) };
  }
  async list(
    scope: TrustedScope,
    context: LabTaskContext<AuthorizedCatalogContext>,
  ): Promise<unknown> {
    try {
      assertCatalogScope(scope);
    } catch {
      throw new OperationError("FORBIDDEN", 403);
    }
    this.#metrics.increment("rootCalls");
    const rows = await this.#executor.read(scope, context, "root", {
      text: `/*pqe.root*/ SELECT id::text AS id,name,price_minor::text AS "priceMinor",currency,image_url AS "imageUrl"
      FROM pqe.catalog_product_cards WHERE tenant_id=$1::uuid AND price_list_id=$2 AND category_id='chairs' AND currency=$3 AND published
      ORDER BY created_at DESC,id DESC LIMIT 19`,
      values: [scope.tenantId, scope.priceListId, scope.currency],
    });
    // This slice has one complete fixed page. Never silently truncate an unexpected probe.
    if (rows.length > 18) {
      throw new OperationError("INVALID_ROOT_RESULT", 500);
    }
    return { items: rows, pageInfo: { endCursor: null, hasNextPage: false } };
  }
}
