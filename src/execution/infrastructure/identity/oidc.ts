import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from "jose";
import * as z from "zod";
import { plainBytes, snapshot, type Schema } from "../../domain/query-model.ts";
import type { IdentityPort } from "../../application/generic-engine.ts";
import type { CallContext, VerifiedIdentity } from "../../application/generic-contracts.ts";
import { TaskFailure } from "../../application/task-boundary.ts";

const optionsSchema = z.strictObject({
  issuer: z.url().max(512),
  audience: z.string().min(1).max(128),
  algorithms: z
    .array(z.enum(["RS256", "ES256"]))
    .min(1)
    .max(2),
  clockToleranceSeconds: z.number().int().min(0).max(5),
  maxTokenAgeSeconds: z.number().int().min(1).max(3600),
});
const claimsSchema = z.object({
  sub: z.string().min(1).max(128),
  tenant_id: z.string().min(1).max(128),
  scope_version: z.string().min(1).max(128),
});
export interface IdentityProjection {
  readonly claim: string;
  readonly schema: Schema<unknown>;
}
export interface OidcOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly algorithms: readonly ("RS256" | "ES256")[];
  readonly jwks: JSONWebKeySet;
  readonly projections: ReadonlyMap<string, IdentityProjection>;
  readonly clockToleranceSeconds: number;
  readonly maxTokenAgeSeconds: number;
  readonly now: () => number;
}
/** Local trusted JWKS rotation; no hidden discovery, network fetch, key retry or shared query cache. */
export class OidcIdentityPort implements IdentityPort {
  readonly sources = Object.freeze([]);
  readonly maxBusinessCalls = 0;
  #keys: ReturnType<typeof createLocalJWKSet>;
  #options: z.infer<typeof optionsSchema>;
  #projections: ReadonlyMap<string, IdentityProjection>;
  #now: () => number;
  constructor(options: OidcOptions) {
    this.#options = optionsSchema.parse({
      issuer: options.issuer,
      audience: options.audience,
      algorithms: [...options.algorithms],
      clockToleranceSeconds: options.clockToleranceSeconds,
      maxTokenAgeSeconds: options.maxTokenAgeSeconds,
    });
    if (
      !options.jwks.keys.length ||
      options.jwks.keys.length > 4 ||
      plainBytes(options.jwks) > 16384 ||
      options.jwks.keys.some(
        (key) =>
          key.d !== undefined ||
          key.k !== undefined ||
          !key.kid ||
          !/^[a-zA-Z0-9_-]{1,32}$/u.test(key.kid),
      ) ||
      new Set(options.jwks.keys.map((key) => key.kid)).size !== options.jwks.keys.length
    ) {
      throw new Error("INVALID_PUBLIC_JWKS");
    }
    const jwks = { keys: options.jwks.keys.map((key) => ({ ...key })) };
    this.#keys = createLocalJWKSet(jwks);
    this.#now = options.now;
    this.#projections = new Map(
      [...options.projections].map(([query, projection]) => [
        query,
        Object.freeze({ ...projection }),
      ]),
    );
    if (
      !this.#projections.size ||
      [...this.#projections.values()].some(
        (projection) => !/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/u.test(projection.claim),
      )
    ) {
      throw new Error("INVALID_IDENTITY_PROJECTION");
    }
  }
  async resolve(
    context: CallContext,
    evidence: unknown,
    queryId: string,
  ): Promise<VerifiedIdentity> {
    try {
      context.throwIfExpired();
      const bearer = z
        .string()
        .min(8)
        .max(8192)
        .regex(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u)
        .parse(evidence);
      const token = bearer.slice(7);
      const header = decodeProtectedHeader(token);
      if (header.typ !== "JWT" || !header.kid || !/^[a-zA-Z0-9_-]{1,32}$/u.test(header.kid)) {
        throw new Error("INVALID_JWT_HEADER");
      }
      const verified = await jwtVerify(token, this.#keys, {
        issuer: this.#options.issuer,
        audience: this.#options.audience,
        algorithms: this.#options.algorithms,
        clockTolerance: this.#options.clockToleranceSeconds,
        maxTokenAge: this.#options.maxTokenAgeSeconds,
        currentDate: new Date(this.#now()),
        requiredClaims: ["exp", "iat", "sub", "tenant_id", "scope_version"],
      });
      const claims = claimsSchema.parse(verified.payload);
      const projection = this.#projections.get(queryId);
      if (!projection) {
        throw new Error("MISSING_IDENTITY_PROJECTION");
      }
      const host = snapshot(
        projection.schema,
        Reflect.get(verified.payload, projection.claim),
        4096,
      );
      context.throwIfExpired();
      return Object.freeze({
        tenantId: claims.tenant_id,
        principalId: claims.sub,
        authScopeVersion: claims.scope_version,
        context: host,
      });
    } catch {
      context.throwIfExpired();
      throw new TaskFailure("AUTHENTICATION_FAILED");
    }
  }
}
