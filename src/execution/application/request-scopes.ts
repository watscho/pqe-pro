import type { VerifiedIdentity } from "./generic-contracts.ts";
import type { Lease } from "./ports.ts";

export interface RequestScopeLimits {
  readonly tenantRequests?: number | undefined;
  readonly principalRequests?: number | undefined;
}
interface TenantScope {
  active: number;
  readonly principals: Map<string, number>;
}

/**
 * Active requests of each verified tenant and principal (§10.1). A counter exists only while its
 * scope has an active request, so there are never more counters than requests.
 */
export class RequestScopes {
  #tenants = new Map<string, TenantScope>();
  #principals = 0;
  #tenantRejections = 0;
  #principalRejections = 0;
  private readonly limits: RequestScopeLimits;
  constructor(limits: RequestScopeLimits) {
    this.limits = limits;
  }
  /** Takes one place in both scopes, or none. A refusal counts once, for the tenant first. */
  acquire({
    tenantId,
    principalId,
  }: Pick<VerifiedIdentity, "tenantId" | "principalId">): Lease | undefined {
    const { tenantRequests = Infinity, principalRequests = Infinity } = this.limits;
    const tenant = this.#tenants.get(tenantId) ?? {
      active: 0,
      principals: new Map<string, number>(),
    };
    if (tenant.active >= tenantRequests) {
      this.#tenantRejections = Math.min(Number.MAX_SAFE_INTEGER, this.#tenantRejections + 1);
      return undefined;
    }
    const own = principalId === null ? 0 : (tenant.principals.get(principalId) ?? 0);
    if (own >= principalRequests) {
      this.#principalRejections = Math.min(Number.MAX_SAFE_INTEGER, this.#principalRejections + 1);
      return undefined;
    }
    tenant.active++;
    this.#tenants.set(tenantId, tenant);
    if (principalId !== null) {
      tenant.principals.set(principalId, own + 1);
      this.#principals += own === 0 ? 1 : 0;
    }
    let released = false;
    return {
      release: () => {
        if (!released) {
          released = true;
          this.#release(tenantId, tenant, principalId);
        }
      },
    };
  }
  #release(tenantId: string, tenant: TenantScope, principalId: string | null): void {
    if (principalId !== null) {
      const remaining = (tenant.principals.get(principalId) ?? 1) - 1;
      if (remaining > 0) {
        tenant.principals.set(principalId, remaining);
      } else {
        tenant.principals.delete(principalId);
        this.#principals--;
      }
    }
    tenant.active--;
    if (tenant.active === 0) {
      this.#tenants.delete(tenantId);
    }
  }
  /** Counts only: tenant and principal names never leave the engine. Reading never resets them. */
  snapshot() {
    return Object.freeze({
      activeTenants: this.#tenants.size,
      activePrincipals: this.#principals,
      tenantRejections: this.#tenantRejections,
      principalRejections: this.#principalRejections,
    });
  }
}
