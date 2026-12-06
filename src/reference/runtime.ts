import { z } from "zod";
import { timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  GenericQueryEngine,
  engineLimitsSchema,
  referenceEngineLimits,
} from "../execution/application/generic-engine.ts";
import { QueryRegistry } from "../execution/application/query-definition.ts";
import { PhysicalOperations } from "../execution/application/physical-operations.ts";
import { AuthorityClient } from "../execution/infrastructure/coordination/client.ts";
import { runtimeBootSchema } from "../execution/domain/control-contracts.ts";
import {
  PostgresSource,
  postgresSourceConfigSchema,
} from "../execution/infrastructure/postgres/source.ts";
import { HttpSource, httpSourceConfigSchema } from "../execution/infrastructure/http/source.ts";
import { OidcIdentityPort } from "../execution/infrastructure/identity/oidc.ts";
import { QueryServer } from "../execution/presentation/node/query-server.ts";
import { ndjsonEncoder } from "../execution/presentation/protocol/ndjson.ts";
import { systemClock } from "../execution/infrastructure/clock.ts";
import { defineCatalogQuery, catalogContract } from "../catalog/application/registered-query.ts";
import { catalogCursor, catalogIdentityContext } from "../catalog/domain/registered-model.ts";
import { catalogSqlVariants } from "../catalog/infrastructure/registered-sql.ts";
import { catalogDeliveryCodec } from "../catalog/infrastructure/delivery-codec.ts";
import {
  defineWorkItemsQuery,
  workItemsContract,
} from "../work-items/application/registered-query.ts";
import { workCursor, workIdentity } from "../work-items/domain/model.ts";
import { workSqlVariants } from "../work-items/infrastructure/sql.ts";
import { signedCursor } from "../shared/infrastructure/signed-cursor.ts";
import { BoundedTelemetry } from "../telemetry/bounded.ts";
import { ResourceMetrics } from "../telemetry/resources.ts";
import { QueryRejection } from "../execution/application/query-rejection.ts";
import { optionalSourcePolicy } from "./optional-policy.ts";
import { workerPostgresStartupFailureSchema } from "./startup-diagnostic.ts";
import { referenceMetricsSummary } from "./metrics-summary.ts";
const jwkCommon = {
  kid: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u),
  use: z.literal("sig").default("sig"),
};
const jwkSchema = z.discriminatedUnion("kty", [
  z.strictObject({
    ...jwkCommon,
    kty: z.literal("EC"),
    alg: z.literal("ES256"),
    crv: z.literal("P-256"),
    x: z.string().max(128),
    y: z.string().max(128),
  }),
  z.strictObject({
    ...jwkCommon,
    kty: z.literal("RSA"),
    alg: z.literal("RS256"),
    n: z.string().max(2048),
    e: z.string().max(16),
  }),
]);
export const referenceRuntimeConfigSchema = z.strictObject({
  binding: runtimeBootSchema.omit({ bootId: true }),
  authority: z.strictObject({
    endpoint: z.url(),
    ca: z.string().min(64).max(32768),
    servername: z.string().min(1).max(253),
    credential: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  postgres: postgresSourceConfigSchema,
  // The reference is qualified only with remote settlement; local_io cannot serve /metrics/summary.
  delivery: httpSourceConfigSchema.refine(
    (delivery) => delivery.capacityScope === "local_and_remote",
    "The reference delivery source requires local_and_remote",
  ),
  oidc: z.strictObject({
    issuer: z.url(),
    audience: z.string().min(1).max(256),
    jwks: z.strictObject({ keys: z.array(jwkSchema).min(1).max(4) }),
  }),
  cursor: z.strictObject({
    active: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u),
    keys: z
      .array(
        z.strictObject({
          kid: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u),
          secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
        }),
      )
      // §18.1 reference policy: the current and the previous key, at most 15 minutes of life.
      .min(1)
      .max(2),
    ttlMs: z.number().int().positive().max(900000),
  }),
  tls: z.strictObject({ cert: z.string().min(64).max(32768), key: z.string().min(64).max(32768) }),
  listen: z.strictObject({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  }),
  metricsCredential: z.string().regex(/^[a-f0-9]{64}$/u),
  limits: engineLimitsSchema.default(referenceEngineLimits),
  optionalGroupsEnabled: z.boolean().default(true),
  shutdown: z.strictObject({
    drainMs: z.number().int().nonnegative(),
    hardCutoffMs: z.number().int().positive(),
  }),
});
/** Non-lab reference composition: no fixed identity, credentials, simulator or database bootstrap path. */
export async function createReferenceRuntime(raw: unknown) {
  const config = referenceRuntimeConfigSchema.parse(raw);
  const generation = config.binding.generation;
  if (
    config.postgres.generation !== generation ||
    config.delivery.generation !== generation ||
    config.postgres.id === config.delivery.id ||
    config.postgres.capacity !== 6 ||
    config.delivery.capacity !== 6
  ) {
    throw new Error("REFERENCE_SOURCE_PROFILE_MISMATCH");
  }
  const startupCleanup: (() => Promise<void>)[] = [];
  try {
    const authority = new AuthorityClient({
      ...config.authority,
      binding: { ...config.binding, bootId: randomUUID() },
      clock: systemClock,
      registeredBorrow: true,
      metadataRedispatch: "once_after_not_started",
    });
    startupCleanup.push(() => Promise.resolve().then(() => authority.close()));
    const physical = new PhysicalOperations(authority, systemClock, generation);
    const postgres = new PostgresSource(
      config.postgres,
      [...catalogSqlVariants, ...workSqlVariants],
      physical,
    );
    startupCleanup.push(() => postgres.close());
    const delivery = new HttpSource(config.delivery, systemClock, catalogDeliveryCodec);
    startupCleanup.push(() => Promise.resolve().then(() => delivery.close()));
    const identity = new OidcIdentityPort({
      ...config.oidc,
      algorithms: ["RS256", "ES256"],
      projections: new Map([
        [catalogContract.id, { claim: "catalog", schema: catalogIdentityContext }],
        [workItemsContract.id, { claim: "work", schema: workIdentity }],
      ]),
      clockToleranceSeconds: 0,
      maxTokenAgeSeconds: 300,
      now: Date.now,
    });
    const keys = new Map(
      config.cursor.keys.map((entry) => [entry.kid, Buffer.from(entry.secret, "base64url")]),
    );
    if (keys.size !== config.cursor.keys.length) {
      throw new Error("DUPLICATE_CURSOR_KEY");
    }
    const cursorOptions = {
      active: config.cursor.active,
      keys,
      ttlMs: config.cursor.ttlMs,
      now: Date.now,
    };
    const registry = new QueryRegistry([
      defineCatalogQuery(
        { postgres: postgres.id, delivery: delivery.id },
        signedCursor(catalogCursor, cursorOptions),
      ),
      defineWorkItemsQuery(postgres.id, signedCursor(workCursor, cursorOptions)),
    ]);
    const telemetry = new BoundedTelemetry(registry.values().map((query) => query.id));
    let optionalGroupsEnabled = config.optionalGroupsEnabled;
    const engine = new GenericQueryEngine({
      registry,
      sources: [
        optionalSourcePolicy(postgres, () => optionalGroupsEnabled),
        optionalSourcePolicy(delivery, () => optionalGroupsEnabled, "reject_if_busy"),
      ],
      authority,
      clock: systemClock,
      encoder: ndjsonEncoder(),
      telemetry,
      identity,
      limits: config.limits,
    });
    startupCleanup.push(() => Promise.resolve().then(() => engine.drain()));
    const metricsHash = createHash("sha256").update(config.metricsCredential).digest();
    const resourceMetrics = new ResourceMetrics([postgres.id, delivery.id]);
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    eventLoopDelay.enable();
    startupCleanup.push(() => {
      eventLoopDelay.disable();
      return Promise.resolve();
    });
    const eventLoopP99Ms = (): number | null =>
      eventLoopDelay.count > 0 ? eventLoopDelay.percentile(99) / 1000000 : null;
    const authorizeMetrics = (authorization: string | undefined): void => {
      const value = createHash("sha256")
        .update(authorization?.startsWith("Bearer ") ? authorization.slice(7) : "")
        .digest();
      if (!timingSafeEqual(value, metricsHash)) {
        throw new QueryRejection("UNAUTHENTICATED");
      }
    };
    const metricsSnapshot = () => ({
      features: { optionalGroupsEnabled },
      process: {
        memory: process.memoryUsage(),
        cpu: process.cpuUsage(),
        uptimeSeconds: process.uptime(),
        eventLoopP99Ms: eventLoopP99Ms(),
      },
      telemetry: telemetry.snapshot(),
      resources: {
        owned: engine.owned,
        preparations: engine.preparations.active,
        executions: engine.executions.active,
        memoryBytes: engine.memory.used,
        quarantine: engine.quarantined,
        sources: engine.sources.snapshot(),
        postgres: postgres.snapshot(),
        authorityIntentTimings: authority.intentTimings(),
        authorityMetadataDispatches: authority.metadataDispatches(),
        delivery: delivery.snapshot(),
        physical: physical.snapshot(),
      },
    });
    const server = new QueryServer(engine, {
      tls: config.tls,
      ...config.shutdown,
      onTerminal: (record) => telemetry.terminal(record),
      onDrain: (record) => {
        process.stdout.write(JSON.stringify({ type: "pqe_drain", generation, ...record }) + "\n");
      },
      metrics: (authorization) => {
        authorizeMetrics(authorization);

        return metricsSnapshot();
      },
      metricsSummary: (authorization) => {
        authorizeMetrics(authorization);

        return referenceMetricsSummary(metricsSnapshot());
      },
      prometheus: (authorization) => {
        authorizeMetrics(authorization);
        const memory = process.memoryUsage();
        const transport = server.snapshot();
        const postgresCounters = postgres.snapshot();
        const deliveryCounters = delivery.snapshot();
        const text = resourceMetrics.render({
          ready: !transport.draining && engine.ready,
          draining: transport.draining,
          owned: engine.owned,
          preparations: engine.preparations.active,
          executions: engine.executions.active,
          memoryBytes: engine.memory.used,
          quarantine: engine.quarantined,
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          eventLoopP99Ms: eventLoopP99Ms(),
          sources: engine.sources.snapshot().map((source) => ({
            id: source.id,
            capacityScope:
              source.id === postgres.id ? postgres.capacityScope : delivery.capacityScope,
            active: source.active,
            queued: source.queued,
            debt: source.debt,
            businessCalls:
              source.id === postgres.id
                ? postgresCounters.businessStatements
                : deliveryCounters.businessRequests,
            ...(source.id === postgres.id
              ? { controlStatements: postgresCounters.controlStatements }
              : {}),
            unknownRemoteOutcomes: source.unknownRemoteOutcomes,
          })),
        });
        return telemetry.prometheus() + text;
      },
    });
    const grant = await authority.verify();
    const providerId = config.delivery.providerId;
    const sourceAllocation = grant.allocations.find(
      (allocation) => allocation.serverId === config.postgres.serverId,
    );
    if (
      sourceAllocation?.units !== 13 ||
      grant.allocations.find((allocation) => allocation.serverId === providerId)?.units !== 6
    ) {
      throw new Error("REFERENCE_GRANT_BUDGET_MISMATCH");
    }
    try {
      await postgres.verify();
    } catch (error) {
      const acquisition = postgres.snapshot().firstAcquisitionFailure;
      const physicalFailure = physical.firstFailure;
      if (acquisition !== null || physicalFailure !== null) {
        const record = workerPostgresStartupFailureSchema.parse({
          event: "worker_postgres_startup_failed",
          acquisition,
          physical: physicalFailure,
        });
        process.stderr.write(JSON.stringify(record) + "\n");
      }

      throw error;
    }
    const httpStartup = await physical.run(delivery.id, "startup", 1500, async (context) => {
      context.throwIfExpired();
      try {
        await delivery.verify();
        context.throwIfExpired();
        return { state: "settled", value: true };
      } catch {
        return { state: "settled", error: new Error("HTTP_STARTUP_REJECTED") };
      }
    });
    if ("error" in httpStartup) {
      throw httpStartup.error;
    }
    let closing: Promise<void> | undefined;
    return {
      engine,
      server,
      postgres,
      delivery,
      telemetry,
      authority,
      disableOptionalGroups() {
        if (optionalGroupsEnabled) {
          optionalGroupsEnabled = false;
          process.stdout.write(
            JSON.stringify({ type: "pqe_optional_groups_disabled", generation }) + "\n",
          );
        }
      },
      async listen() {
        await server.listen(config.listen.host, config.listen.port);
      },
      close() {
        return (closing ??= (async () => {
          try {
            if (server.server.listening) {
              await server.close();
            } else {
              engine.drain();
              if (engine.owned) {
                throw new Error("DRAIN_OWNERSHIP_UNCONFIRMED");
              }
            }
            delivery.close();
            await postgres.close();
            authority.close();
          } finally {
            eventLoopDelay.disable();
          }
        })());
      },
    };
  } catch (error) {
    const cleanup = await Promise.allSettled(
      startupCleanup.reverse().map((close) => Promise.resolve().then(close)),
    );
    if (cleanup.some((result) => result.status === "rejected")) {
      throw new Error("REFERENCE_STARTUP_CLEANUP_UNCONFIRMED", { cause: error });
    }
    throw error;
  }
}
