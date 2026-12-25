import { defineQuery } from "../../execution/application/query-definition.ts";
import { QueryRejection } from "../../execution/application/query-rejection.ts";
import { exactIds, referencePolicy } from "../../execution/domain/query-model.ts";
import type { CursorCodec } from "../../shared/application/cursor.ts";
import {
  registeredProduct,
  catalogIdentityContext,
  catalogAuthorization,
  catalogCursor,
  type CatalogCursor,
} from "../domain/registered-model.ts";
import {
  catalogRootRows,
  catalogMembershipRows,
  reviewsRows,
  catalogDeliveryRows,
} from "./source-rows.ts";
export { catalogContract } from "./public-contract.ts";
import { catalogContract } from "./public-contract.ts";
export function defineCatalogQuery(
  sources: { readonly postgres: string; readonly delivery: string },
  cursors: CursorCodec<CatalogCursor>,
) {
  const source = sources.postgres;
  return defineQuery({
    enrichment: true,
    contract: catalogContract,
    policy: referencePolicy,
    identityContext: catalogIdentityContext,
    authorizationOutput: catalogAuthorization,
    authorizationSources: [source],
    authorizationMaxBusinessCalls: 1,
    async authorize({ input, groups, ids }, context) {
      const delivery = groups.includes("delivery");
      if (delivery && !input.deliveryContextId) {
        throw new QueryRejection("INVALID_REQUEST");
      }
      const rows = await context.call(
        source,
        {
          variant: "catalog.authorize",
          parameters: [
            context.identity.principalId,
            context.identity.authScopeVersion,
            delivery ? input.deliveryContextId : null,
            ids ?? null,
            context.identity.tenantId,
          ],
        },
        catalogMembershipRows,
      );
      const row = rows[0];
      if (!row || rows.length !== 1 || row.scope_version !== context.identity.authScopeVersion) {
        throw new QueryRejection("FORBIDDEN");
      }
      if (
        delivery &&
        (row.context_id !== input.deliveryContextId ||
          row.context_version === null ||
          row.destination_token === null)
      ) {
        throw new QueryRejection("FORBIDDEN");
      }
      return {
        ...context.identity.context,
        deliveryContext: delivery
          ? {
              contextId: row.context_id,
              contextVersion: row.context_version,
              providerDestinationToken: row.destination_token,
            }
          : null,
      };
    },
    pageSize: (input) => input.pageSize,
    root: {
      source,
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(input, context) {
        const binding = JSON.stringify([
          catalogContract.id,
          context.identity.tenantId,
          context.identity.principalId,
          context.identity.authScopeVersion,
          input.categoryId,
          input.sort,
          context.authorized.priceListId,
          context.authorized.currency,
          input.pageSize,
        ]);
        let cursor: CatalogCursor | null = null;
        if (input.cursor) {
          try {
            cursor = catalogCursor.parse(cursors.open(input.cursor, binding));
          } catch {
            throw new QueryRejection("INVALID_CURSOR");
          }
        }
        const rows = await context.call(
          source,
          {
            variant: input.sort === "newest" ? "catalog.newest" : "catalog.price",
            parameters: [
              input.pageSize,
              cursor?.key ?? null,
              cursor?.id ?? null,
              context.identity.tenantId,
            ],
          },
          catalogRootRows,
        );
        exactIds(rows);
        const last = rows.at(-1);
        const hasNextPage = last?.has_next ?? false;
        if (rows.some((row) => row.has_next !== hasNextPage)) {
          throw new QueryRejection("INVALID_ROOT_RESULT");
        }
        const endCursor =
          last && hasNextPage
            ? cursors.seal(
                { id: last.id, key: input.sort === "newest" ? last.created_us : last.priceMinor },
                binding,
              )
            : null;
        return {
          items: rows.map((row) =>
            registeredProduct.parse({
              id: row.id,
              name: row.name,
              priceMinor: row.priceMinor,
              currency: row.currency,
              imageUrl: row.imageUrl,
            }),
          ),
          pageInfo: { endCursor, hasNextPage },
        };
      },
    },
    groups: {
      reviews: {
        source,
        timeoutMs: 900,
        maxBusinessCalls: 1,
        maxBatchSize: 50,
        async load({ ids }, context) {
          const rows = await context.call(
            source,
            { variant: "catalog.reviews", parameters: [ids, context.identity.tenantId] },
            reviewsRows,
          );
          exactIds(rows);
          if (rows.length !== ids.length || rows.some((row) => !ids.includes(row.id))) {
            throw new Error("INVALID_REVIEW_BATCH");
          }
          const byId = new Map(rows.map((row) => [row.id, row]));
          return ids.map((id) => {
            const row = byId.get(id);
            if (!row?.accessible) {
              return { id, result: { status: "unavailable", reason: "not_found" } };
            }
            // §14.6: the reference fixture keeps a stats row for every accessible product.
            if (row.review_count === null) {
              throw new Error("MISSING_REVIEW_STATS");
            }
            return {
              id,
              result: {
                status: "ready",
                value: {
                  rating: row.rating === null ? null : Number(row.rating),
                  reviewCount: row.review_count,
                },
              },
            };
          });
        },
      },
      delivery: {
        source: sources.delivery,
        timeoutMs: 900,
        maxBusinessCalls: 1,
        maxBatchSize: 50,
        async load({ ids }, context) {
          const destination = context.authorized.deliveryContext;
          if (!destination) {
            throw new Error("MISSING_DELIVERY_AUTHORIZATION");
          }
          return await context.call(
            sources.delivery,
            {
              ids,
              destinationToken: destination.providerDestinationToken,
              contextVersion: destination.contextVersion,
            },
            catalogDeliveryRows,
          );
        },
      },
    },
  });
}
