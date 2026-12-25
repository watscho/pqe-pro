import * as z from "zod";
import { emitTelemetryPhase, type TelemetryPhase } from "./generic-contracts.ts";
import type { ProgressiveEvent } from "../../protocol/progressive.ts";
import type { EnrichmentResponse } from "../../protocol/enrichment.ts";
import type { Clock } from "./ports.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceAdapter,
  Telemetry,
  VerifiedIdentity,
} from "./generic-contracts.ts";
import type { QueryRegistry } from "./query-definition.ts";
import { AdmissionError, FairAdmission, MemoryBudget } from "./admission.ts";
import { planQueryMemory, type MemoryPlanInput, type QueryMemoryPlan } from "./memory-plan.ts";
import type { Encoded, EventEncoder } from "./bounded-event-channel.ts";
import { RequestScopes } from "./request-scopes.ts";
import { SourceFacades } from "./source-facade.ts";
import { ExecutionOwner } from "./execution-owner.ts";
import type { ExecutionTracing } from "./execution-tracing.ts";
import { reportError, type ErrorObserver, type ErrorReport } from "./error-report.ts";

export const engineLimitsSchema = z
  .strictObject({
    preparations: z.number().int().positive().max(1024),
    preparationQueue: z.number().int().nonnegative().max(1024),
    preparationTimeoutMs: z.number().int().positive(),
    /** §10.2: required when preparations may queue; a queued wait past it is 503 OVERLOADED. */
    preparationAdmissionTimeoutMs: z.number().int().positive().optional(),
    executions: z.number().int().positive().max(1024),
    executionQueue: z.number().int().nonnegative().max(4096),
    memoryBytes: z.number().int().positive(),
    materializationOverheadFactor: z.number().int().min(1).max(8),
    quarantine: z.number().int().positive().max(1024),
    /** Active requests of one verified tenant (§10.1); above it 429 RATE_LIMITED. No default. */
    tenantRequests: z.number().int().positive().max(1024).optional(),
    /** Active requests of one verified principal inside its tenant. No default. */
    principalRequests: z.number().int().positive().max(1024).optional(),
  })
  .superRefine((limits, issue) => {
    const timeout = limits.preparationAdmissionTimeoutMs;
    if (
      (limits.preparationQueue > 0 && timeout === undefined) ||
      (timeout !== undefined && timeout > limits.preparationTimeoutMs)
    ) {
      issue.addIssue({
        code: "custom",
        path: ["preparationAdmissionTimeoutMs"],
        message: "required with a preparation queue and at most preparationTimeoutMs",
      });
    }
  });
export type EngineLimits = z.infer<typeof engineLimitsSchema>;
export const referenceEngineLimits: Readonly<EngineLimits> = Object.freeze({
  preparations: 32,
  preparationQueue: 0,
  preparationTimeoutMs: 200,
  executions: 128,
  executionQueue: 64,
  memoryBytes: 128 * 1024 * 1024,
  materializationOverheadFactor: 2,
  quarantine: 4,
});
export interface IdentityPort {
  readonly sources: readonly string[];
  readonly maxBusinessCalls: 0 | 1;
  resolve(
    context: CallContext & {
      call<T>(source: string, input: unknown, schema: { parse(value: unknown): T }): Promise<T>;
    },
    evidence: unknown,
    queryId: string,
  ): Promise<VerifiedIdentity>;
}
export interface LogicalOutcome {
  readonly requestId: string;
  readonly status: "full" | "partial" | "failed" | "cancelled" | "preinitial_failed";
  readonly initialAccepted: boolean;
  readonly executionElapsedMs: number | null;
  readonly rootElapsedMs: number | null;
  readonly requestedGroups: number;
}
export interface CleanupReport {
  readonly requestId: string;
  readonly disposition: "released" | "quarantined";
  readonly cancellationDebt: number;
  readonly unknownRemoteOutcomes: number;
  readonly transportAcknowledged: boolean;
}
export interface ExecutionHandle {
  readonly events: AsyncIterable<Encoded<ProgressiveEvent>, undefined, unknown>;
  readonly finished: Promise<LogicalOutcome>;
  readonly cleanupDone: Promise<CleanupReport>;
  cancel(
    reason:
      | "client_disconnected"
      | "consumer_closed"
      | "deadline"
      | "write_failed"
      | "server_shutdown"
      | "internal_error",
  ): void;
  transportClosed(): void;
}
export interface EnrichmentHandle extends Omit<ExecutionHandle, "events"> {
  readonly result: Promise<EnrichmentResponse>;
}
export interface ExecutionInput {
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly deliveryMode?: "stream" | "aggregate";
  readRequest(context: CallContext): Promise<unknown>;
  readIdentity?(context: CallContext): Promise<unknown>;
}
export interface EngineOptions {
  readonly registry: QueryRegistry;
  readonly sources: readonly SourceAdapter[];
  readonly identity: IdentityPort;
  readonly authority: OperationAuthority;
  readonly clock: Clock;
  readonly telemetry: Telemetry;
  /**
   * Receives errors of host code and other defects, once per request or failed group. Without it
   * they leave no trace. Refusals, overload, deadlines and failed upstreams are not reported.
   */
  readonly onError?: ErrorObserver;
  readonly tracing?: ExecutionTracing;
  readonly encoder: EventEncoder<ProgressiveEvent>;
  readonly limits?: EngineLimits;
}
interface Owner {
  cancel(reason: "server_shutdown"): void;
}
export class GenericQueryEngine {
  readonly limits: Readonly<EngineLimits>;
  readonly preparations: FairAdmission;
  readonly executions: FairAdmission;
  readonly memory: MemoryBudget;
  readonly scopes: RequestScopes;
  readonly sources: SourceFacades;
  #quarantine = 0;
  #draining = false;
  #owners = new Set<Owner>();
  readonly options: EngineOptions;
  constructor(options: EngineOptions) {
    this.options = options;
    this.limits = Object.freeze(engineLimitsSchema.parse(options.limits ?? referenceEngineLimits));
    this.preparations = new FairAdmission(
      this.limits.preparations,
      this.limits.preparationQueue,
      0,
      options.clock,
    );
    this.executions = new FairAdmission(
      this.limits.executions,
      this.limits.executionQueue,
      0,
      options.clock,
    );
    this.memory = new MemoryBudget(this.limits.memoryBytes);
    this.scopes = new RequestScopes(this.limits);
    this.sources = new SourceFacades(
      options.sources,
      options.clock,
      options.authority,
      options.telemetry,
    );
    if (
      new Set(options.identity.sources).size !== options.identity.sources.length ||
      (options.identity.maxBusinessCalls === 0 && options.identity.sources.length)
    ) {
      throw new Error("INVALID_IDENTITY_PORT");
    }
    for (const source of options.identity.sources) {
      this.sources.validateRequired(source, 1, this.limits.preparationTimeoutMs);
    }
    for (const query of options.registry.values()) {
      if (query.policy.preparationTimeoutMs < this.limits.preparationTimeoutMs) {
        throw new Error("PREPARATION_ENVELOPE_EXCEEDS_QUERY_POLICY");
      }
      if (query.root) {
        this.sources.validateRequired(
          query.root.source,
          query.contract.limits.maxPageSize,
          query.root.timeoutMs,
        );
      }
      for (const group of Object.values(query.groups)) {
        this.sources.validate(group.source, group.maxBatchSize, group.timeoutMs);
      }
      for (const source of query.authorizationSources) {
        this.sources.validateRequired(source, 1, query.policy.preparationTimeoutMs);
      }
    }
  }
  phase(event: TelemetryPhase): void {
    emitTelemetryPhase(this.options.telemetry, event);
  }
  report(report: ErrorReport): void {
    reportError(this.options, report);
  }
  get ready() {
    return !this.#draining && this.#quarantine < this.limits.quarantine && this.sources.healthy;
  }
  get quarantined() {
    return this.#quarantine;
  }
  get owned() {
    return this.#owners.size;
  }
  /** Estimate the standalone admission ceiling without running loaders or reserving memory. */
  memoryPlan(input: MemoryPlanInput): QueryMemoryPlan {
    return planQueryMemory(this.options.registry, this.limits, input);
  }
  drain(cancelAccepted = true): void {
    this.#draining = true;
    this.preparations.drain();
    this.executions.drain();
    if (cancelAccepted) {
      for (const owner of this.#owners) {
        owner.cancel("server_shutdown");
      }
      this.sources.drain();
    }
  }
  execute(input: ExecutionInput): ExecutionHandle {
    return this.#createOwner(input, false).handle;
  }
  enrich(input: ExecutionInput): EnrichmentHandle {
    return this.#createOwner({ ...input, deliveryMode: "aggregate" }, true).enrichmentHandle;
  }
  #createOwner(input: ExecutionInput, enrichment: boolean): ExecutionOwner {
    if (
      !this.ready ||
      this.#owners.size >=
        this.limits.preparations +
          this.limits.preparationQueue +
          this.limits.executions +
          this.limits.executionQueue
    ) {
      this.phase({
        requestId: input.requestId,
        operationId: null,
        phase: "preparation_admission",
        kind: "request",
        outcome: "rejected",
        reason: "overloaded",
        elapsedMs: 0,
        amount: 0,
      });
      throw new AdmissionError("OVERLOADED");
    }
    z.string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._:-]+$/u)
      .parse(input.requestId);
    const owner = new ExecutionOwner(
      this,
      input,
      () => this.#owners.delete(owner),
      () => {
        this.#quarantine++;
        return () => {
          this.#quarantine--;
        };
      },
      enrichment,
    );
    this.#owners.add(owner);
    owner.start();
    return owner;
  }
}
