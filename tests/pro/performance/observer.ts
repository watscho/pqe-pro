import { z } from "zod";
import { authorityTransportSchema } from "./control-transport-checkpoint.ts";

import { preDispatchDebtSchema } from "../../../src/telemetry/pre-dispatch-debt.ts";
import type { Client } from "pg";
import {
  Quantiles,
  limits,
  qualificationRequestId,
  type Attempt,
  type AttemptResult,
} from "./model.ts";
import { settledIntentSchema, type RootRecord } from "./cohorts.ts";
import { phaseRecordSchema } from "../../../src/telemetry/phase.ts";
import { sourceTraceSchema } from "../../../src/telemetry/bounded.ts";
import { postgresAcquisitionFailureSchema } from "../../../src/execution/infrastructure/postgres/source.ts";
import { providerSettlementViolationSchema } from "../../../src/reference-provider/domain/model.ts";
import { providerTransactionSnapshotSchema } from "../../../src/reference-provider/infrastructure/transaction-observation.ts";
import { metadataDispatchSnapshotSchema } from "../../../src/execution/infrastructure/coordination/metadata-redispatch.ts";

const transportProjectionSchema = z.object({
  resources: z.object({
    authorityIntentTimings: z.object(authorityTransportSchema.shape).optional(),
  }),
});

const count = z.number().int().nonnegative();
const metricSchema = z.object({
  process: z.object({
    memory: z.object({ rss: count, heapUsed: count }),
    cpu: z.object({ user: count, system: count }),
    eventLoopP99Ms: z.number().nonnegative().nullable(),
  }),
  telemetry: z.object({
    counters: z.record(z.string(), count),
    rejectedTelemetry: z.literal(0),
    recentPhases: z
      .array(
        z.object({
          phase: z.string().max(64),
          kind: z.string().max(32),
          outcome: z.string().max(32),
          reason: z.string().max(64),
          elapsedMs: z.number().nonnegative(),
          amount: count,
        }),
      )
      .max(32),
    recentTerminals: z
      .array(
        z.object({
          requestId: qualificationRequestId,
          rootElapsedMs: z.number().min(0).max(10000).nullable(),
        }),
      )
      .max(128),
    recentSourceSpans: z.array(sourceTraceSchema).max(32).optional(),
    firstPreDispatchDebt: preDispatchDebtSchema.nullable().optional(),
  }),
  resources: z.object({
    owned: count,
    preparations: count,
    executions: count,
    memoryBytes: count,
    authorityMetadataDispatches: metadataDispatchSnapshotSchema.optional(),
    quarantine: count,
    physical: z.object({ active: count, debt: count }),
    sources: z.array(z.object({ active: count, queued: count, debt: count })).max(16),
    postgres: z.object({
      active: count,
      cancelActive: count,
      debt: count,
      firstAcquisitionFailure: postgresAcquisitionFailureSchema.nullable().optional(),
      businessByKind: z.record(z.string(), count),
      controlStatements: count,
      pool: z.object({ total: count, idle: count, queued: count }),
      probe: z.object({ total: count, idle: count, queued: count }),
    }),
    delivery: z.object({
      active: count,
      businessRequests: count,
      debt: count,
      verified: z.boolean(),
      capacityScope: z.literal("local_and_remote"),
    }),
  }),
});
export type Metrics = z.infer<typeof metricSchema>;
const diagnosticCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const poolFactsSchema = z.strictObject({
  total: diagnosticCount,
  idle: diagnosticCount,
  queued: diagnosticCount,
});
const phaseFactsSchema = z.strictObject({
  phase: phaseRecordSchema.shape.phase,
  kind: phaseRecordSchema.shape.kind,
  outcome: phaseRecordSchema.shape.outcome,
  reason: phaseRecordSchema.shape.reason,
  elapsedMs: phaseRecordSchema.shape.elapsedMs,
  amount: phaseRecordSchema.shape.amount,
});
export const observationGateFactsSchema = z.strictObject({
  workerIndex: z.number().int().min(0).max(2).optional(),
  violations: z.strictObject({
    rss: z.boolean(),
    heap: z.boolean(),
    quarantine: z.boolean(),
    physicalDebt: z.boolean(),
    postgresDebt: z.boolean(),
    deliveryDebt: z.boolean(),
    sourceDebt: z.boolean(),
    postgresActive: z.boolean(),
    cancelActive: z.boolean(),
    poolTotal: z.boolean(),
    probeTotal: z.boolean(),
    deliveryActive: z.boolean(),
    physicalActive: z.boolean(),
    deliveryUnverified: z.boolean(),
  }),
  memory: z.strictObject({ rss: diagnosticCount, heapUsed: diagnosticCount }),
  recentPhases: z.array(phaseFactsSchema).max(32).optional(),
  recentSourceSpans: z.array(sourceTraceSchema).max(32).optional(),
  firstPreDispatchDebt: preDispatchDebtSchema.nullable().optional(),
  authorityTransport: authorityTransportSchema.optional(),
  resources: z.strictObject({
    owned: diagnosticCount,
    preparations: diagnosticCount,
    executions: diagnosticCount,
    memoryBytes: diagnosticCount,
    authorityMetadataDispatches: metadataDispatchSnapshotSchema.optional(),
    quarantine: diagnosticCount,
    physical: z.strictObject({ active: diagnosticCount, debt: diagnosticCount }),
    sources: z
      .array(
        z.strictObject({ active: diagnosticCount, queued: diagnosticCount, debt: diagnosticCount }),
      )
      .max(16),
    postgres: z.strictObject({
      active: diagnosticCount,
      cancelActive: diagnosticCount,
      debt: diagnosticCount,
      firstAcquisitionFailure: postgresAcquisitionFailureSchema.nullable().optional(),
      pool: poolFactsSchema,
      probe: poolFactsSchema,
    }),
    delivery: z.strictObject({
      active: diagnosticCount,
      debt: diagnosticCount,
      verified: z.boolean(),
    }),
  }),
});
type ObservationGateFacts = z.infer<typeof observationGateFactsSchema>;
const observationFailures = new WeakMap<ObservationGateError, ObservationGateFacts>();

export class ObservationGateError extends Error {
  constructor(facts: ObservationGateFacts) {
    super("MEMORY_OR_SOURCE_OWNERSHIP_GATE");
    observationFailures.set(this, observationGateFactsSchema.parse(facts));
  }
}

/** Read only private validated facts; never enumerate or serialize an arbitrary error object. */
export function sanitizedObservationGateFailure(error: unknown) {
  const facts = error instanceof ObservationGateError ? observationFailures.get(error) : undefined;
  if (!facts) {
    return null;
  }
  return {
    code: "MEMORY_OR_SOURCE_OWNERSHIP_GATE" as const,
    observation: observationGateFactsSchema.parse(facts),
  };
}

const componentSchema = z.object({
  role: z.enum(["control", "provider"]),
  local: z
    .strictObject({
      active: count.max(24),
      debt: count,
      contractViolations: count,
      firstContractViolation: providerSettlementViolationSchema.nullable().optional(),
      businessCalls: count,
      mutations: z.strictObject({ active: count.max(1), queued: count.max(64) }),
    })
    .optional(),
  process: z.object({
    memory: z.object({ rss: count.max(192 * 1024 * 1024), heapUsed: count.max(96 * 1024 * 1024) }),
    cpu: z.object({ user: count, system: count }),
    eventLoop: z
      .strictObject({
        idle: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
        active: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
        utilization: z.number().min(0).max(1),
      })
      .optional(),
  }),
  store: z.object({
    transactions: providerTransactionSnapshotSchema.optional(),
    pool: z.object({
      total: count.max(2),
      idle: count.max(2),
      queued: count,
      fenced: z.literal(false),
      closed: z.literal(false),
      configuredMaximumUnits: z.literal(4),
    }),
  }),
});
export type ComponentMetrics = z.infer<typeof componentSchema>;

const providerSettlementFactsSchema = z.strictObject({
  violations: count.positive().max(Number.MAX_SAFE_INTEGER),
  first: providerSettlementViolationSchema.nullable(),
  component: componentSchema
    .extend({ role: z.literal("provider") })
    .strict()
    .optional(),
});
type ProviderSettlementFacts = z.infer<typeof providerSettlementFactsSchema>;
const providerSettlementFailures = new WeakMap<object, ProviderSettlementFacts>();

class ProviderSettlementBoundError extends Error {
  constructor(facts: ProviderSettlementFacts) {
    super("PROVIDER_SETTLEMENT_BOUND");
    providerSettlementFailures.set(this, providerSettlementFactsSchema.parse(facts));
  }
}

export function sanitizedProviderSettlementFailure(error: unknown) {
  const facts =
    typeof error === "object" && error !== null ? providerSettlementFailures.get(error) : undefined;

  if (!facts) {
    return null;
  }

  return {
    code: "PROVIDER_SETTLEMENT_BOUND" as const,
    observation: providerSettlementFactsSchema.parse(facts),
  };
}

export function componentMetrics(raw: unknown, role: "control" | "provider"): ComponentMetrics {
  const value = componentSchema.parse(raw);
  if (value.role !== role) {
    throw new Error("COMPONENT_METRICS_ROLE_MISMATCH");
  }
  if (role === "control") {
    z.object({
      store: z.object({
        currentAuthority: z.literal(true),
        operations: z.object({ debt: z.literal(0) }),
      }),
    }).parse(raw);
  } else {
    if (value.local && value.local.contractViolations > 0) {
      // Preserve the already-read component response alongside the original settlement violation.
      throw new ProviderSettlementBoundError({
        violations: value.local.contractViolations,
        first: value.local.firstContractViolation ?? null,
        component: { ...value, role: "provider" },
      });
    }

    z.object({
      store: z.object({ unknown: z.literal(0) }),
      local: z.object({
        debt: z.literal(0),
        contractViolations: z.literal(0),
        mutations: z.strictObject({ active: count.max(1), queued: count.max(64) }),
      }),
    }).parse(raw);
  }
  return value;
}

export function componentCpu(value: ComponentMetrics): number {
  return value.process.cpu.user + value.process.cpu.system;
}

export function metrics(raw: unknown, workerIndex?: number): Metrics {
  const value = metricSchema.parse(raw);
  const resources = value.resources;
  const violations = {
    rss: value.process.memory.rss > limits.rssBytes,
    heap: value.process.memory.heapUsed > limits.heapBytes,
    quarantine: resources.quarantine > 0,
    physicalDebt: resources.physical.debt > 0,
    postgresDebt: resources.postgres.debt > 0,
    deliveryDebt: resources.delivery.debt > 0,
    sourceDebt: resources.sources.some((source) => source.debt > 0),
    postgresActive: resources.postgres.active > 6,
    cancelActive: resources.postgres.cancelActive > 6,
    poolTotal: resources.postgres.pool.total > 6,
    probeTotal: resources.postgres.probe.total > 1,
    deliveryActive: resources.delivery.active > 6,
    physicalActive: resources.physical.active > 13,
    deliveryUnverified: !resources.delivery.verified,
  };
  if (Object.values(violations).some(Boolean)) {
    // Preserve the failing response's finite phase vocabulary before sample publication stops.
    const recentPhases = value.telemetry.recentPhases.flatMap((phase) => {
      const parsed = phaseFactsSchema.safeParse(phase);
      return parsed.success ? [parsed.data] : [];
    });
    let authorityTransport: z.infer<typeof authorityTransportSchema> | undefined;
    try {
      authorityTransport = transportProjectionSchema.parse(raw).resources.authorityIntentTimings;
    } catch {
      // Optional transport facts cannot replace the original resource-ownership failure.
    }

    throw new ObservationGateError({
      ...(authorityTransport ? { authorityTransport } : {}),
      ...(workerIndex === undefined ? {} : { workerIndex }),
      violations,
      memory: { rss: value.process.memory.rss, heapUsed: value.process.memory.heapUsed },
      recentPhases,
      ...(value.telemetry.recentSourceSpans
        ? { recentSourceSpans: value.telemetry.recentSourceSpans }
        : {}),
      ...(value.telemetry.firstPreDispatchDebt !== undefined
        ? { firstPreDispatchDebt: value.telemetry.firstPreDispatchDebt }
        : {}),
      resources: {
        owned: resources.owned,
        preparations: resources.preparations,
        executions: resources.executions,
        memoryBytes: resources.memoryBytes,
        ...(resources.authorityMetadataDispatches
          ? { authorityMetadataDispatches: resources.authorityMetadataDispatches }
          : {}),
        quarantine: resources.quarantine,
        physical: { active: resources.physical.active, debt: resources.physical.debt },
        sources: resources.sources.map((source) => ({
          active: source.active,
          queued: source.queued,
          debt: source.debt,
        })),
        postgres: {
          active: resources.postgres.active,
          cancelActive: resources.postgres.cancelActive,
          debt: resources.postgres.debt,
          ...(resources.postgres.firstAcquisitionFailure === undefined
            ? {}
            : { firstAcquisitionFailure: resources.postgres.firstAcquisitionFailure }),
          pool: {
            total: resources.postgres.pool.total,
            idle: resources.postgres.pool.idle,
            queued: resources.postgres.pool.queued,
          },
          probe: {
            total: resources.postgres.probe.total,
            idle: resources.postgres.probe.idle,
            queued: resources.postgres.probe.queued,
          },
        },
        delivery: {
          active: resources.delivery.active,
          debt: resources.delivery.debt,
          verified: resources.delivery.verified,
        },
      },
    });
  }
  return value;
}
export function quiet(value: Metrics): boolean {
  const resources = value.resources;
  return (
    resources.owned === 0 &&
    resources.preparations === 0 &&
    resources.executions === 0 &&
    resources.memoryBytes === 0 &&
    resources.quarantine === 0 &&
    resources.physical.active === 0 &&
    resources.postgres.active === 0 &&
    resources.postgres.cancelActive === 0 &&
    resources.postgres.pool.queued === 0 &&
    resources.delivery.active === 0 &&
    resources.sources.every((source) => source.active === 0 && source.queued === 0)
  );
}
export function totals(values: readonly Metrics[]) {
  const result = {
    cpu: 0,
    logical: 0,
    root: 0,
    group: 0,
    authorization: 0,
    delivery: 0,
    controls: 0,
  };
  for (const value of values) {
    result.cpu += value.process.cpu.user + value.process.cpu.system;
    result.logical += Object.values(value.telemetry.counters).reduce(
      (sum, amount) => sum + amount,
      0,
    );
    result.root += value.resources.postgres.businessByKind.root ?? 0;
    result.group += value.resources.postgres.businessByKind.group ?? 0;
    result.authorization += value.resources.postgres.businessByKind.authorization ?? 0;
    result.delivery += value.resources.delivery.businessRequests;
    result.controls += value.resources.postgres.controlStatements;
  }
  return result;
}
interface TerminalMetrics {
  readonly telemetry: {
    readonly recentTerminals: readonly {
      readonly requestId: string;
      readonly rootElapsedMs: number | null;
    }[];
  };
}
export class RootObservations {
  readonly latencies = new Quantiles();
  readonly records = new Map<string, RootRecord>();
  #seen = new Map<number, Map<string, number | null>>();
  #count = 0;
  #maximumRecords: number;
  constructor(maximumRecords = 0) {
    if (!Number.isSafeInteger(maximumRecords) || maximumRecords < 0 || maximumRecords > 3600) {
      throw new Error("ROOT_OBSERVATION_BOUND");
    }
    this.#maximumRecords = maximumRecords;
  }
  seed(values: readonly TerminalMetrics[]): void {
    for (const [worker, value] of values.entries()) {
      const entries = value.telemetry.recentTerminals.map(
        (record) => [record.requestId, record.rootElapsedMs] as const,
      );
      if (new Set(entries.map(([id]) => id)).size !== entries.length || entries.length > 128) {
        throw new Error("ROOT_OBSERVATION_DUPLICATE");
      }
      this.#seen.set(worker, new Map(entries));
    }
  }
  observe(values: readonly TerminalMetrics[]): void {
    for (const [worker, value] of values.entries()) {
      const seen = this.#seen.get(worker);
      if (
        !seen ||
        value.telemetry.recentTerminals.length > 128 ||
        new Set(value.telemetry.recentTerminals.map((record) => record.requestId)).size !==
          value.telemetry.recentTerminals.length
      ) {
        throw new Error("ROOT_OBSERVATION_BASELINE_OR_DUPLICATE");
      }
      for (const record of value.telemetry.recentTerminals) {
        if (seen.has(record.requestId)) {
          if (seen.get(record.requestId) !== record.rootElapsedMs) {
            throw new Error("ROOT_OBSERVATION_CHANGED");
          }
          continue;
        }
        this.#count++;
        seen.set(record.requestId, record.rootElapsedMs);
        if (seen.size > 128) {
          const oldest = seen.keys().next().value;
          if (oldest !== undefined) {
            seen.delete(oldest);
          }
        }
        if (this.#maximumRecords) {
          if (this.records.has(record.requestId) || this.records.size >= this.#maximumRecords) {
            throw new Error("ROOT_OBSERVATION_DUPLICATE_OR_BOUND");
          }
          this.records.set(record.requestId, { worker, rootElapsedMs: record.rootElapsedMs });
        }
        if (record.rootElapsedMs !== null) {
          this.latencies.add(record.rootElapsedMs);
        }
      }
    }
  }
  verify(expected: number): void {
    if (this.#count !== expected) {
      throw new Error("PRIVATE_TERMINAL_RING_COVERAGE_LOST");
    }
  }
}

/** Read-only settled-intent attribution after comparison quiescence; these rows alone do not prove SQL dispatch. */
export async function* settledIntentWitnesses(
  client: Client,
  generations: readonly string[],
  attempts: readonly { readonly attempt: Attempt; readonly result: AttemptResult }[],
) {
  if (attempts.length > 1800 || generations.length !== 3) {
    throw new Error("COMPARISON_INTENT_BATCH_BOUND");
  }
  for (let worker = 0; worker < generations.length; worker++) {
    const selected = attempts.filter((entry) => entry.attempt.worker === worker);
    for (let offset = 0; offset < selected.length; offset += 32) {
      const batch = selected.slice(offset, offset + 32);
      const ids = batch.flatMap((entry) => entry.result.requestIds);
      const rows: unknown = (
        await client.query({
          text: `SELECT generation::text AS generation,operation_id AS "operationId",source_id AS "sourceId",phase,
          resource_identity IS NOT NULL AS acquired,unknown_remote_outcomes AS "unknownRemoteOutcomes"
          FROM pqe_control.operations WHERE generation=$1 AND split_part(operation_id,':',1)=ANY($2::text[])
          ORDER BY operation_id LIMIT 257`,
          values: [generations[worker], ids],
        })
      ).rows;
      const operations = z.array(settledIntentSchema).max(256).parse(rows);
      for (const entry of batch) {
        yield {
          index: entry.attempt.index,
          operations: operations.filter((operation) =>
            entry.result.requestIds.includes(operation.operationId.split(":")[0] ?? ""),
          ),
        };
      }
    }
  }
}
export async function dataset(client: Client) {
  // Preserve complete tenant coverage while permitting ordered index-only grouping.
  const result = await client.query<Record<string, unknown>>(
    `WITH catalog_counts AS MATERIALIZED (
      SELECT tenant_id, count(*)::integer AS count
      FROM (
        SELECT tenant_id FROM catalog.products ORDER BY tenant_id
      ) AS ordered_products
      GROUP BY tenant_id
    ), work_counts AS MATERIALIZED (
      SELECT tenant_id, count(*)::integer AS count
      FROM (
        SELECT tenant_id FROM work_items.items ORDER BY tenant_id
      ) AS ordered_items
      GROUP BY tenant_id
    )
    SELECT 'catalog' AS domain, tenant_id, count FROM catalog_counts
    UNION ALL
    SELECT 'work' AS domain, tenant_id, count FROM work_counts
    ORDER BY domain, tenant_id`,
  );
  const rows = z
    .array(
      z.strictObject({
        domain: z.enum(["catalog", "work"]),
        tenant_id: z.string().regex(/^tenant-[1-4]$/u),
        count: z.literal(25000),
      }),
    )
    .length(8)
    .parse(result.rows);
  if (new Set(rows.map((row) => `${row.domain}:${row.tenant_id}`)).size !== 8) {
    throw new Error("DATASET_TENANT_DISTRIBUTION");
  }
  return rows;
}
export {
  sourceActivityRowSchema,
  sourceActivityGateFactsSchema,
  sourceActivityFailureMaxBytes,
  SourceActivityGateError,
  sanitizedSourceActivityGateFailure,
  validateSourceActivity,
  sourceActivity,
  type SourceActivityMode,
} from "./source-activity.ts";

export async function durableOwnership(
  client: Client,
  generations: readonly string[],
  providerGeneration: string,
  requireSettled: boolean,
) {
  const operations = z.strictObject({ unsettled: count, unknown: count }).parse(
    (
      await client.query<Record<string, unknown>>({
        text: "SELECT count(*) FILTER(WHERE phase<>'settled')::integer AS unsettled,coalesce(sum(unknown_remote_outcomes),0)::integer AS unknown FROM pqe_control.operations WHERE generation=ANY($1::uuid[])",
        values: [generations],
      })
    ).rows[0],
  );
  const provider = z.strictObject({ unsettled: count }).parse(
    (
      await client.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS unsettled FROM pqe_control.provider_operations WHERE owner_generation=$1 AND state<>'settled'",
        values: [providerGeneration],
      })
    ).rows[0],
  );
  const allocations = z.array(z.object({ id: z.string(), state: z.string(), units: count })).parse(
    (
      await client.query<Record<string, unknown>>({
        text: "SELECT g.id::text,g.state,coalesce(sum(a.units),0)::integer AS units FROM pqe_control.generations g LEFT JOIN pqe_control.allocations a ON a.generation=g.id WHERE g.id=ANY($1::uuid[]) GROUP BY g.id",
        values: [generations],
      })
    ).rows,
  );
  if (
    allocations.length !== generations.length ||
    operations.unknown ||
    (requireSettled && (operations.unsettled || provider.unsettled))
  ) {
    throw new Error("DURABLE_OWNERSHIP_OR_REMOTE_UNKNOWN_GATE");
  }
  return { operations, provider, allocations };
}
