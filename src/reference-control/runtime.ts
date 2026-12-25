import * as z from "zod";
import { randomUUID } from "node:crypto";
import { CoordinationService } from "../execution/application/coordination-service.ts";
import {
  PostgresCoordinationStore,
  coordinationConfigSchema,
} from "../execution/infrastructure/coordination/postgres-store.ts";
import { PublicRuntimeReceiptVerifier } from "../execution/infrastructure/coordination/runtime-receipt.ts";
import { ControlServer } from "../execution/presentation/node/control-server.ts";
import { systemClock } from "../execution/infrastructure/clock.ts";
import type { SettlementProbe } from "../execution/application/distributed-ports.ts";
import {
  PrivateMetricsServer,
  privateMetricsConfigSchema,
} from "../shared/infrastructure/private-metrics.ts";
import { processMetrics, poolMetrics } from "../shared/infrastructure/component-metrics.ts";
import { metricLine } from "../shared/application/metric-line.ts";
import {
  controlStartupDiagnostic,
  type ControlStartupStage,
} from "../shared/infrastructure/startup-diagnostic.ts";
import {
  compilePhysicalBudget,
  referenceControlBudget,
} from "../execution/domain/physical-budget.ts";

export const controlRuntimeConfigSchema = z.strictObject({
  store: coordinationConfigSchema,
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
  tls: z.strictObject({ cert: z.string().min(64).max(32768), key: z.string().min(64).max(32768) }),
  listen: z.strictObject({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  }),
  metrics: privateMetricsConfigSchema.extend({
    servers: z
      .array(z.uuid())
      .min(1)
      .max(8)
      .refine((servers) => new Set(servers).size === servers.length),
  }),
});

/** Retirement belongs to the trusted owner composition; the worker control endpoint cannot prove source settlement. */
const ownerOnlySettlement = Object.freeze<SettlementProbe>({
  healthy: true,
  verify: () => Promise.resolve(false),
  verifyAll: (identities) => Promise.resolve(identities.length === 0),
});

export async function createControlRuntime(raw: unknown) {
  const config = controlRuntimeConfigSchema.parse(raw);
  const artifacts = new Map(
    config.receiptVerification.artifacts.map((entry) => [entry.hash, entry.image]),
  );
  if (artifacts.size !== config.receiptVerification.artifacts.length) {
    throw new Error("DUPLICATE_CONTROL_ARTIFACT");
  }
  const verifier = new PublicRuntimeReceiptVerifier(
    config.receiptVerification.publicKey,
    artifacts,
  );
  const store = new PostgresCoordinationStore(config.store, verifier, ownerOnlySettlement);
  const service = new CoordinationService(store, systemClock, 1000);
  let stage: ControlStartupStage = "store_verify";
  try {
    await store.verify();
    stage = "authority_election";
    if (!(await service.elect(randomUUID()))) {
      throw new Error("AUTHORITY_ALREADY_OWNED");
    }
    stage = "control_construct";
    const server = new ControlServer(service, systemClock, config.tls);
    const physicalServerEnvelope = compilePhysicalBudget({
      ...referenceControlBudget,
      serverId: config.store.serverId,
    });
    const metrics = new PrivateMetricsServer({
      credential: config.metrics.credential,
      tls: config.tls,
      readDiagnostics: () =>
        Object.freeze({
          role: "control",
          ready: service.ready,
          store: store.diagnostics(),
          server: server.diagnostics(),
        }),
      read: async () => {
        const value = await store.metrics(config.metrics.servers, service.token);
        const process = processMetrics("control");
        const lines = [
          process.prometheus,
          poolMetrics("control", value.pool),
          "# TYPE pqe_control_authority_current gauge",
          metricLine("pqe_control_authority_current", {}, Number(value.currentAuthority)),
          "# TYPE pqe_control_physical_envelope_units gauge",
          metricLine("pqe_control_physical_envelope_units", {}, physicalServerEnvelope.reserved),
        ];
        for (const state of ["active", "draining", "orphan", "fenced"] as const) {
          lines.push(metricLine("pqe_control_generations", { state }, value.generations[state]));
        }
        for (const state of ["acquiring", "running", "debt", "unidentified"] as const) {
          lines.push(metricLine("pqe_control_operations", { state }, value.operations[state]));
        }
        for (const budget of value.budgets) {
          for (const field of ["maximum", "operational", "controllers", "reserved"] as const) {
            lines.push(
              metricLine(
                "pqe_distributed_budget_units",
                { server: budget.serverId, field },
                budget[field],
              ),
            );
          }
        }
        return {
          json: { role: "control", process: process.json, store: value, physicalServerEnvelope },
          prometheus: lines.join("\n") + "\n",
        };
      },
    });
    let closing: Promise<void> | undefined;
    return {
      service,
      server,
      async listen() {
        let listenStage: ControlStartupStage = "application_listen";
        try {
          await server.listen(config.listen.host, config.listen.port);
          listenStage = "metrics_listen";
          await metrics.listen(config.metrics.listen.host, config.metrics.listen.port);
        } catch (error) {
          process.stderr.write(JSON.stringify(controlStartupDiagnostic(listenStage, error)) + "\n");
          throw error;
        }
      },
      close() {
        return (closing ??= (async () => {
          const listeners = await Promise.allSettled([
            server.server.listening ? server.close() : Promise.resolve(),
            metrics.close(),
          ]);
          if (listeners.some((result) => result.status === "rejected")) {
            throw new Error("CONTROL_LISTENER_CLEANUP_UNCONFIRMED");
          }
          try {
            await service.close();
          } finally {
            await store.close();
          }
        })());
      },
    };
  } catch (error) {
    process.stderr.write(JSON.stringify(controlStartupDiagnostic(stage, error)) + "\n");
    try {
      await service.close();
    } finally {
      await store.close();
    }
    throw error;
  }
}
