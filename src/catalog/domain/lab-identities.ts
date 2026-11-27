import type { TrustedScope } from "./model.ts";

/** Trusted local-lab identities; never selected from a public tenant header. */
export const labScopeA: TrustedScope = Object.freeze({
  tenantId: "10000000-0000-4000-8000-000000000001",
  principalId: "demo-reader",
  priceListId: "retail",
  currency: "GEL",
});
export const labScopeB: TrustedScope = Object.freeze({
  tenantId: "10000000-0000-4000-8000-000000000002",
  principalId: "demo-reader-b",
  priceListId: "retail",
  currency: "GEL",
});
