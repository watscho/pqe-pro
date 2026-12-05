import { z } from "zod";
import { CooperativeProvider } from "./application/provider.ts";
import { deliveryBusiness, deliveryDestinationSchema } from "./application/delivery-business.ts";
import {
  PostgresProviderStore,
  providerStoreConfigSchema,
} from "./infrastructure/postgres-store.ts";
import { ProviderServer } from "./presentation/node/server.ts";
import { PublicRuntimeReceiptVerifier } from "../execution/infrastructure/coordination/runtime-receipt.ts";
import { systemClock } from "../execution/infrastructure/clock.ts";
import { commandHash } from "../execution/infrastructure/coordination/command-hash.ts";
import {
  PrivateMetricsServer,
  privateMetricsConfigSchema,
} from "../shared/infrastructure/private-metrics.ts";
import { processMetrics, poolMetrics } from "../shared/infrastructure/component-metrics.ts";
import { metricLine } from "../telemetry/metrics.ts";
import {
  providerStartupDiagnostic,
  type ProviderStartupStage,
} from "../shared/infrastructure/startup-diagnostic.ts";
import {
  compilePhysicalBudget,
  referenceControlBudget,
} from "../execution/domain/physical-budget.ts";

const receiptSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
  action: z.literal("fenced"),
  proof: z.string().max(4096),
});

export const providerRuntimeConfigSchema = z.strictObject({
  store: providerStoreConfigSchema,
  receiptVerification: z.strictObject({
    publicKey: z.string().min(64).max(4096),
    artifacts: z
      .array(
        z.strictObject({
          hash: z.string().regex(/^[a-f0-9]{64}$/u),
          image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        }),
      )
      .min(1)
      .max(16),
  }),
  credential: z.string().min(32).max(256),
  tls: z.strictObject({ cert: z.string().min(64).max(32768), key: z.string().min(64).max(32768) }),
  listen: z.strictObject({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  }),
  conformanceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  computationMs: z.number().int().min(0).max(800),
  destinations: z
    .array(z.tuple([z.string().min(1).max(512), deliveryDestinationSchema]))
    .min(1)
    .max(128),
  recoveryProof: receiptSchema.optional(),
  metrics: privateMetricsConfigSchema,
});

/** Reference delivery provider (non-lab composition): durable operations and public receipt verification, no fault controls or signing key. */
export async function createProviderRuntime(raw: unknown) {
  const config = providerRuntimeConfigSchema.parse(raw);
  const artifacts = new Map(
    config.receiptVerification.artifacts.map((entry) => [entry.hash, entry.image]),
  );
  const destinations = new Map(config.destinations);
  if (
    artifacts.size !== config.receiptVerification.artifacts.length ||
    destinations.size !== config.destinations.length
  ) {
    throw new Error("DUPLICATE_PROVIDER_CONFIGURATION_ID");
  }
  const business = deliveryBusiness({
    clock: systemClock,
    computationMs: config.computationMs,
    destinations,
  });
  const verifier = new PublicRuntimeReceiptVerifier(
    config.receiptVerification.publicKey,
    artifacts,
  );
  const store = new PostgresProviderStore(config.store, verifier);
  let stage: ProviderStartupStage = "store_verify";
  try {
    await store.verify();
    stage = "store_claim";
    await store.claim(config.recoveryProof);
    if (config.recoveryProof) {
      stage = "store_reconcile";
      await store.reconcile(config.recoveryProof);
    }
    stage = "provider_construct";
    const provider = new CooperativeProvider({
      store,
      business,
      clock: systemClock,
      now: Date.now,
      hash: (input) => commandHash("provider", input),
      maxDurationMs: 1000,
      guardMs: 100,
      conformanceDigest: config.conformanceDigest,
    });
    const server = new ProviderServer(provider, systemClock, config.tls, config.credential);
    const physicalServerEnvelope = compilePhysicalBudget({
      ...referenceControlBudget,
      serverId: config.store.serverId,
    });
    const metrics = new PrivateMetricsServer({
      credential: config.metrics.credential,
      tls: config.tls,
      readDiagnostics: () =>
        Object.freeze({ role: "provider", ready: provider.ready, store: store.diagnostics() }),
      read: async () => {
        const value = await store.metrics();
        const local = provider.snapshot();
        const process = processMetrics("provider");
        const lines = [process.prometheus, poolMetrics("provider", value.pool)];
        for (const field of ["stored", "maximum", "activeLimit", "running", "unknown"] as const) {
          lines.push(metricLine("pqe_provider_ledger_units", { field }, value[field]));
        }
        for (const field of [
          "active",
          "debt",
          "overdue",
          "contractViolations",
          "businessCalls",
        ] as const) {
          lines.push(metricLine("pqe_provider_local_units", { field }, local[field]));
        }

        for (const field of ["active", "queued"] as const) {
          lines.push(metricLine("pqe_provider_metadata_units", { field }, local.mutations[field]));
        }

        return {
          json: {
            role: "provider",
            process: process.json,
            store: value,
            local,
            physicalServerEnvelope,
          },
          prometheus: lines.join("\n") + "\n",
        };
      },
    });
    let closing: Promise<void> | undefined;
    return {
      provider,
      server,
      async listen() {
        let stage: ProviderStartupStage = "application_listen";
        try {
          await server.listen(config.listen.host, config.listen.port);
          stage = "metrics_listen";
          await metrics.listen(config.metrics.listen.host, config.metrics.listen.port);
        } catch (error) {
          process.stderr.write(JSON.stringify(providerStartupDiagnostic(stage, error)) + "\n");
          throw error;
        }
      },
      close() {
        return (closing ??= (async () => {
          const listeners = await Promise.allSettled([
            server.server.listening ? server.close() : provider.drain(),
            metrics.close(),
          ]);
          if (listeners.some((result) => result.status === "rejected")) {
            throw new Error("PROVIDER_LISTENER_CLEANUP_UNCONFIRMED");
          }
          await store.close();
        })());
      },
    };
  } catch (error) {
    process.stderr.write(JSON.stringify(providerStartupDiagnostic(stage, error)) + "\n");
    const failures: unknown[] = [error];
    try {
      await store.close();
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    if (failures.length > 1) {
      process.stderr.write("PROVIDER_STARTUP_STORE_CLEANUP_UNCONFIRMED\n");
      throw new AggregateError(failures, "PROVIDER_STARTUP_CLEANUP_UNCONFIRMED", {
        cause: error,
      });
    }
    throw error;
  }
}
