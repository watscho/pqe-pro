import {
  assertCatalogScope,
  type AuthorizedCatalogContext,
  type CatalogInput,
  type Product,
  type TrustedScope,
} from "../domain/model.ts";
import type { CatalogRepository } from "../application/ports.ts";
import {
  delay,
  OperationError,
  type Gate,
  type Metrics,
  type LabTaskContext,
} from "../../execution/application/ports.ts";
import { labScopeA, labScopeB } from "../domain/lab-identities.ts";

const names = [
  "Aeris",
  "Forma",
  "Kiso",
  "Noma",
  "Arc",
  "Sora",
  "Tala",
  "Mono",
  "Rune",
  "Vela",
  "Oak",
  "Luma",
  "Cove",
  "Line",
  "Mori",
  "Edo",
  "Haru",
  "Alto",
];
export const fixtureProducts: readonly Product[] = Object.freeze(
  names.map((name, index) =>
    Object.freeze({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: `${name} chair`,
      priceMinor: String(12_000 + index * 850),
      currency: "GEL" as const,
      imageUrl: null,
    }),
  ),
);
const allowedIds = new Set(fixtureProducts.map((product) => product.id));

export class FixtureCatalog implements CatalogRepository {
  #gate: Gate;
  #metrics: Metrics;
  #active = 0;
  constructor(gate: Gate, metrics: Metrics) {
    this.#gate = gate;
    this.#metrics = metrics;
  }
  get activeOperations(): number {
    return this.#active;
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
    if (
      scope.priceListId !== "retail" ||
      !(
        (scope.tenantId === labScopeA.tenantId && scope.principalId === labScopeA.principalId) ||
        (scope.tenantId === labScopeB.tenantId && scope.principalId === labScopeB.principalId)
      )
    ) {
      throw new OperationError("FORBIDDEN", 403);
    }
    if (!wantsDelivery && !ids) {
      return { deliveryContext: null };
    }
    const lease = this.#gate.tryAcquire();
    if (!lease) {
      throw new OperationError("OVERLOADED", 503);
    }
    this.#active++;
    this.#metrics.increment("preparationCalls");
    try {
      await delay(context.clock, 2, context.signal);
      if (input.deliveryContextId !== "demo-home" || ids?.some((id) => !allowedIds.has(id))) {
        throw new OperationError("FORBIDDEN", 403);
      }
      return {
        deliveryContext: {
          contextId: "demo-home",
          contextVersion: "1",
          providerDestinationToken:
            scope.tenantId === labScopeB.tenantId
              ? "fixture-destination-b-private"
              : "fixture-destination-private",
        },
      };
    } finally {
      this.#active--;
      lease.release();
    }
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
    if (
      scope.priceListId !== "retail" ||
      !(
        (scope.tenantId === labScopeA.tenantId && scope.principalId === labScopeA.principalId) ||
        (scope.tenantId === labScopeB.tenantId && scope.principalId === labScopeB.principalId)
      )
    ) {
      throw new OperationError("FORBIDDEN", 403);
    }
    const lease = this.#gate.tryAcquire();
    if (!lease) {
      throw new OperationError("OVERLOADED", 503);
    }
    this.#active++;
    this.#metrics.increment("rootCalls");
    try {
      await delay(context.clock, 25, context.signal);
      return {
        items:
          scope.tenantId === labScopeB.tenantId
            ? fixtureProducts.map((item) => ({
                ...item,
                name: `Tenant B ${item.name}`,
                priceMinor: String(BigInt(item.priceMinor) + 10_000n),
              }))
            : fixtureProducts,
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    } finally {
      this.#active--;
      lease.release();
    }
  }
}
