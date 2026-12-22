import type { TrustedScope } from "./inputs.ts";

/** Trusted loopback identities; never selected from a public tenant header. */
export const fixtureScopeA: TrustedScope = Object.freeze({
  tenantId: "10000000-0000-4000-8000-000000000001",
  principalId: "demo-reader",
  priceListId: "retail",
  currency: "GEL",
});
export const fixtureScopeB: TrustedScope = Object.freeze({
  tenantId: "10000000-0000-4000-8000-000000000002",
  principalId: "demo-reader-b",
  priceListId: "retail",
  currency: "GEL",
});
