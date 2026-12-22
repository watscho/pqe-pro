import { z } from "zod";
import {
  GenericQueryEngine,
  referenceEngineLimits,
  type EngineOptions,
} from "../../src/execution/application/generic-engine.ts";
import { planQueryMemory } from "../../src/execution/application/memory-plan.ts";
import { defineQuery, QueryRegistry } from "../../src/execution/application/query-definition.ts";
import { QueryRejection } from "../../src/execution/application/query-rejection.ts";
import { TaskFailure } from "../../src/execution/application/task-boundary.ts";
import type {
  OperationAuthority,
  OperationReceipt,
  SourceAdapter,
  SourceContext,
  SourceOperation,
} from "../../src/execution/application/generic-contracts.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { authorizationSchema } from "../../src/catalog/domain/authorization.ts";
import { catalogDeliveryRows } from "../../src/catalog/domain/registered-model.ts";
import { deliveryContract } from "./protocol.ts";
import {
  freezeAuthorization,
  inputSchema,
  pageSchema,
  trustedScopeSchema,
  entityIdSchema,
  type TrustedScope,
} from "./inputs.ts";
import {
  FixtureError,
  type Clock,
  type Budgets,
  type Metrics,
  type FixtureContext,
} from "./fixtures.ts";
import type { CatalogRepository, DeliveryProvider } from "./repository.ts";
import type { CatalogStatus } from "./status.ts";

interface Options {
  repository: CatalogRepository;
  delivery: DeliveryProvider;
  scope: TrustedScope;
  clock: Clock;
  budgets: Budgets;
  metrics: Metrics;
  catalogStatus?: () => CatalogStatus;
  preparations?: number;
  executions?: number;
  encoder?: EngineOptions["encoder"];
}

const idsSchema = z.array(entityIdSchema).min(1).max(18);
const authorizeCommand = z.strictObject({
  input: inputSchema,
  delivery: z.boolean(),
  ids: idsSchema.optional(),
});
const immutableAuthorization = authorizationSchema.transform((value) => {
  if (value.deliveryContext) {
    Object.freeze(value.deliveryContext);
  }
  return Object.freeze(value);
});
const batchCommand = z.strictObject({ ids: idsSchema, authorized: immutableAuthorization });

// This process owns only local test operations. PostgreSQL retains its own physical
// lease and can resolve a deferred proof only after checking the original session.
function localAuthority(options: Options): OperationAuthority {
  const active = new Set<OperationReceipt>();
  return {
    async begin(context, sourceId) {
      const receipt = { operationId: context.operationId, generation: "local", sourceId };
      active.add(receipt);
      return receipt;
    },
    async acquired(receipt) {
      if (!active.has(receipt)) {
        throw new Error("UNKNOWN_LOCAL_OPERATION");
      }
    },
    async settle(receipt) {
      if (!active.delete(receipt)) {
        throw new Error("UNKNOWN_LOCAL_OPERATION");
      }
    },
    healthy() {
      const status = options.catalogStatus?.();
      return status?.kind !== "postgres" || status.healthy;
    },
  };
}

function operation(
  context: SourceContext,
  metrics: Metrics,
  run: (task: Omit<FixtureContext<null>, "authorized">) => Promise<unknown>,
): SourceOperation {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, context.signal]);
  let proof: Promise<void> | undefined;
  let unknownRemoteOutcomes = 0;
  const result = (async () => {
    await context.acquired({ operation: context.operationId });
    signal.throwIfAborted();
    try {
      const value = await run({
        clock: context.clock,
        deadlineAtMs: context.deadlineAtMs,
        signal,
        onDebt: (pending) => {
          proof = pending;
        },
        onRemoteUnknown: () => {
          unknownRemoteOutcomes++;
        },
      });
      if (context.clock.now() >= context.deadlineAtMs) {
        metrics.increment("lateResults");
      }
      return value;
    } catch (error) {
      if (!(error instanceof FixtureError)) {
        throw error;
      }
      if (error.code === "FORBIDDEN" || error.code === "INVALID_ROOT_RESULT") {
        throw new QueryRejection(error.code);
      }
      throw new TaskFailure(error.code);
    }
  })();
  // Both backends complete their cleanup in finally. A transfer to the reader's
  // debt ledger also holds the engine lease until reconciliation proves absence.
  const settled = async () => {
    await proof;
    return { state: "settled" as const, unknownRemoteOutcomes };
  };
  return {
    result,
    settled: result.then(settled, settled),
    cancel: (reason) => controller.abort(reason),
  };
}

function sources(options: Options): SourceAdapter[] {
  const { repository, scope, delivery, metrics, budgets } = options;
  const common = {
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxBatchSize: 50,
    maxDurationMs: referencePolicy.maxDurationMs,
  };
  return [
    {
      ...common,
      id: "catalog",
      kind: "postgres",
      capacity: budgets.catalog.capacity,
      capacityScope: "local_and_remote",
      start(raw, context) {
        return operation(context, metrics, async (task) => {
          if (context.kind === "authorization") {
            const command = authorizeCommand.parse(raw);
            return repository.authorize(
              command.input,
              command.delivery,
              scope,
              { ...task, authorized: null },
              command.ids,
            );
          }
          if (context.kind !== "root") {
            throw new Error("UNEXPECTED_CATALOG_CALL");
          }
          const authorized = immutableAuthorization.parse(raw);
          return repository.list(scope, { ...task, authorized });
        });
      },
    },
    {
      ...common,
      id: "delivery",
      kind: "http",
      capacity: budgets.delivery.capacity,
      capacityScope: "local_io",
      optionalAdmission: "reject_if_busy",
      start(raw, context) {
        return operation(context, metrics, async (task) => {
          const { ids, authorized } = batchCommand.parse(raw);
          if (!authorized.deliveryContext) {
            throw new QueryRejection("FORBIDDEN");
          }
          return delivery.batch(ids, { ...task, authorized });
        });
      },
    },
  ];
}

export function createDeliveryEngine(options: Options) {
  const { clock, metrics } = options;
  const scope = Object.freeze(trustedScopeSchema.parse(options.scope));
  const query = defineQuery({
    enrichment: true,
    contract: deliveryContract,
    policy: referencePolicy,
    identityContext: trustedScopeSchema,
    authorizationOutput: authorizationSchema,
    authorizationSources: ["catalog"],
    authorizationMaxBusinessCalls: 1,
    async authorize({ input, groups, ids }, context) {
      const delivery = groups.includes("delivery");
      if ((ids && !idsSchema.safeParse(ids).success) || (delivery && !input.deliveryContextId)) {
        throw new QueryRejection("INVALID_REQUEST");
      }
      const value = await context.call(
        "catalog",
        { input, delivery, ...(ids ? { ids } : {}) },
        z.unknown(),
      );
      try {
        return freezeAuthorization(value, input.deliveryContextId, delivery);
      } catch {
        throw new QueryRejection("INVALID_AUTHORIZATION_RESULT");
      }
    },
    pageSize: () => 18,
    root: {
      source: "catalog",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        const value = await context.call("catalog", context.authorized, z.unknown());
        const page = pageSchema.safeParse(value);
        if (!page.success) {
          throw new QueryRejection("INVALID_ROOT_RESULT");
        }
        return page.data;
      },
    },
    groups: {
      delivery: {
        source: "delivery",
        timeoutMs: 900,
        maxBusinessCalls: 1,
        maxBatchSize: 50,
        async load({ ids }, context) {
          return context.call(
            "delivery",
            { ids, authorized: context.authorized },
            catalogDeliveryRows,
          );
        },
      },
    },
  });
  const registry = new QueryRegistry([query]);
  const limits = {
    ...referenceEngineLimits,
    preparations: options.preparations ?? 32,
    executions: options.executions ?? 128,
    executionQueue: 0,
  };
  const plan = planQueryMemory(registry, limits, {
    query: query.id,
    pageSize: 18,
    defer: ["delivery"],
    deliveryMode: "aggregate",
  });
  limits.memoryBytes =
    limits.preparations * Math.max(plan.envelopeBytes, plan.authorizationBytes) +
    limits.executions * plan.executionBytes;
  return new GenericQueryEngine({
    registry,
    clock,
    limits,
    sources: sources({ ...options, scope }),
    authority: localAuthority(options),
    encoder: options.encoder ?? ndjsonEncoder(),
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return {
          tenantId: scope.tenantId,
          principalId: scope.principalId,
          authScopeVersion: "1",
          context: scope,
        };
      },
    },
    telemetry: {
      emit() {
        /* The comparison records admission counters via phase events. */
      },
      phase(event) {
        if (event.outcome !== "rejected") {
          return;
        }
        if (event.phase === "preparation_admission") {
          metrics.increment("rejectedPreparations");
        }
        if (event.phase === "execution_admission") {
          metrics.increment("rejectedExecutions");
        }
      },
    },
  });
}
