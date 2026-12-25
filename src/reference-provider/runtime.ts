import * as z from "zod";
import { createProviderHost, httpProviderConfigSchema } from "../provider/host.ts";
import { deliveryBusiness, deliveryDestinationSchema } from "./application/delivery-business.ts";
import { systemClock } from "../execution/infrastructure/clock.ts";
import {
  PrivateMetricsServer,
  privateMetricsConfigSchema,
} from "../shared/infrastructure/private-metrics.ts";
import { processMetrics, poolMetrics } from "../shared/infrastructure/component-metrics.ts";
import { metricLine } from "../shared/application/metric-line.ts";
import {
  providerStartupDiagnostic,
  type ProviderStartupStage,
} from "../shared/infrastructure/startup-diagnostic.ts";
import {
  compilePhysicalBudget,
  referenceControlBudget,
} from "../execution/domain/physical-budget.ts";

export const providerRuntimeConfigSchema = httpProviderConfigSchema.extend({
  computationMs: z.number().int().min(0).max(800),
  destinations: z
    .array(z.tuple([z.string().min(1).max(512), deliveryDestinationSchema]))
    .min(1)
    .max(128),
  metrics: privateMetricsConfigSchema,
});

/** Reference delivery provider (non-lab composition): durable operations and public receipt verification, no fault controls or signing key. */
export async function createProviderRuntime(raw: unknown) {
  const config = providerRuntimeConfigSchema.parse(raw);
  const destinations = new Map(config.destinations);
  if (destinations.size !== config.destinations.length) {
    throw new Error("DUPLICATE_PROVIDER_CONFIGURATION_ID");
  }
  const business = deliveryBusiness({
    clock: systemClock,
    computationMs: config.computationMs,
    destinations,
  });
  const { store, provider, server } = createProviderHost(config, business);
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
