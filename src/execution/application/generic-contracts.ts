import type { Clock } from "./ports.ts";
import type { SourceOperationSettlement } from "./source-operation-settlement.ts";
import type { TerminalRecord } from "./terminal-record.ts";
import type {
  Entity,
  ExecutionPolicy,
  InferSchema,
  Page,
  QueryLimits,
  Schema,
} from "../domain/query-model.ts";
import type { LoaderResult } from "../domain/query-model.ts";
import type { QueryMode } from "../domain/query-modes.ts";
export type { Failure, LoaderResult } from "../domain/query-model.ts";

export type Schemas = Readonly<Record<string, Schema<unknown>>>;
export type GroupValues<S extends Schemas> = { readonly [K in keyof S]: InferSchema<S[K]> };
export type GroupName<S extends Schemas> = Extract<keyof S, string>;
export interface PublicContract<I, B extends Entity, S extends Schemas> {
  readonly id: string;
  readonly input: Schema<I>;
  readonly base: Schema<B>;
  readonly groups: S;
  readonly limits: Readonly<QueryLimits>;
  /** The mode that set the limits; the server takes its policy from it. */
  readonly mode?: QueryMode;
}
export interface VerifiedIdentity<H = unknown> {
  readonly tenantId: string;
  readonly principalId: string | null;
  readonly authScopeVersion: string;
  readonly context: H;
}
export interface CallContext {
  readonly requestId: string;
  readonly operationId: string;
  readonly tenantId: string;
  readonly kind: "identity" | "authorization" | "root" | "group" | "startup" | "cancel" | "probe";
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
  readonly clock: Clock;
  remainingMs(): number;
  throwIfExpired(): void;
}
export interface SourceSettlement {
  readonly state: "settled" | "debt";
  readonly unknownRemoteOutcomes: number;
  readonly resourceIdentity?: Readonly<Record<string, string | number>>;
}
export interface SourceOperation {
  readonly result: Promise<unknown>;
  readonly settled: Promise<SourceOperationSettlement>;
  cancel(reason: Error): void;
}
export interface SourceContext extends CallContext {
  /** Registers an owned acquisition; the original task deadline still guards later business work. */
  acquired(identity: Readonly<Record<string, string | number>>): Promise<void>;
}
/** An owned local slot; reserving it must not create a connection or dispatch remote work. */
export interface SourceReservation {
  readonly registeredIdentity?: Readonly<Record<string, string | number>>;
  start(input: unknown, context: SourceContext): SourceOperation;
  /** Returns only positively unstarted or physically settled local ownership; idempotent. */
  release(): void;
}
export interface SourceAdapter {
  readonly id: string;
  readonly kind: "postgres" | "mysql" | "mongodb" | "http" | "grpc" | "redis";
  readonly capacity: number;
  readonly rootReserve: number;
  readonly maxQueuedTasks: number;
  /**
   * Concurrent identity and authorization leases (1..capacity). They rank below root and above
   * optional work; the default `max(1, capacity - rootReserve)` keeps preparation alone out of the
   * root reserve.
   */
  readonly preparationCapacity?: number;
  /**
   * The largest share of this source that one tenant may use (1..capacity, the default). It works
   * like a smaller copy of the source: the reserve, the preparation bound and the queue scale with
   * it. Identity calls stay outside, because their tenant is not known yet.
   */
  readonly tenantCapacity?: number;
  /** Defaults to queue; immediate refusal applies only before optional source ownership begins. */
  readonly optionalAdmission?: "queue" | "reject_if_busy";
  readonly maxBatchSize: number;
  readonly maxDurationMs: number;
  readonly capacityScope: "local_io" | "local_and_remote";
  /** Appendix A: how cancellation reaches physical work. */
  readonly cancellation?: "local_abort" | "active_cancel";
  readonly remoteSettlement?: {
    readonly verified: true;
    readonly maxDurationMs: number;
    readonly guardMs: number;
  };
  /**
   * What an unproven settlement of this source closes: the whole engine (the default), or only the
   * source. "source" requires that no root, identity or authorization call uses it. The debt keeps
   * its lease either way.
   */
  readonly failureScope?: "engine" | "source";
  readonly featureEnabled?: (kind: CallContext["kind"]) => boolean;
  readonly healthy?: () => boolean;
  readonly intentIdentity?: (context: CallContext) => Readonly<Record<string, string | number>>;
  /** Bounded local ownership only; absent registered identity requires the ordinary intent path. */
  reserve?(context: CallContext): Promise<SourceReservation>;
  readonly breaker?: {
    readonly samples: number;
    readonly failureRatio: number;
    readonly cooldownMs: number;
  };
  start(input: unknown, context: SourceContext): SourceOperation;
}
export interface TaskContext<A, H = unknown> extends CallContext {
  readonly identity: VerifiedIdentity<H>;
  readonly authorized: A;
  call<T>(source: string, input: unknown, output: Schema<T>): Promise<T>;
}
export interface GroupDefinition<I, B extends Entity, V, A, H> {
  readonly source: string;
  readonly timeoutMs: number;
  readonly maxBatchSize: number;
  readonly maxBusinessCalls: 1;
  load(
    args: GroupArguments<I, B>,
    context: TaskContext<A, H>,
  ): Promise<readonly { readonly id: string; readonly result: LoaderResult<V> }[]>;
}
export type GroupArguments<I, B extends Entity> =
  | {
      readonly mode: "query";
      readonly input: I;
      readonly items: readonly B[];
      readonly ids: readonly string[];
    }
  | { readonly mode: "enrichment"; readonly input: I; readonly ids: readonly string[] };
export interface QueryDefinition<I, B extends Entity, S extends Schemas, A, H> {
  /** The domain authorizer checks every requested ID on the independent second boundary. */
  readonly enrichment?: true;
  readonly contract: PublicContract<I, B, S>;
  readonly identityContext: Schema<H>;
  readonly authorizationOutput: Schema<A>;
  readonly authorizationSources: readonly string[];
  readonly authorizationMaxBusinessCalls: 0 | 1;
  authorize(
    request: {
      readonly input: I;
      readonly groups: readonly GroupName<S>[];
      readonly ids?: readonly string[];
    },
    context: TaskContext<null, H>,
  ): Promise<A>;
  pageSize(input: I): number;
  readonly root: {
    readonly source: string;
    readonly timeoutMs: number;
    readonly maxBusinessCalls: 1;
    load(input: I, context: TaskContext<A, H>): Promise<Page<B>>;
  };
  readonly groups: { readonly [K in keyof S]: GroupDefinition<I, B, InferSchema<S[K]>, A, H> };
  /**
   * Requested groups that start before all others, in this order. The others start by their
   * `timeoutMs`, the shortest first, and with equal timeouts in the order of the request.
   */
  readonly groupOrder?: readonly GroupName<S>[];
  readonly policy: Readonly<ExecutionPolicy>;
}
type WithDefaults<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
/**
 * What `defineQuery` accepts: a complete `QueryDefinition`, or one without the fields that follow
 * from the contract and the policy. Authorization has no default.
 */
export interface QueryOptions<I, B extends Entity, S extends Schemas, A, H> extends Omit<
  WithDefaults<
    QueryDefinition<I, B, S, A, H>,
    "authorizationSources" | "authorizationMaxBusinessCalls" | "pageSize"
  >,
  "root" | "groups" | "policy"
> {
  /** `timeoutMs` defaults to `requiredDeadlineMs`. Only a query with `enrichment: true` may omit it. */
  readonly root?: WithDefaults<
    QueryDefinition<I, B, S, A, H>["root"],
    "timeoutMs" | "maxBusinessCalls"
  >;
  /**
   * `timeoutMs` defaults to the time that remains after a root that used all of its own,
   * `maxDurationMs - requiredDeadlineMs`, and `maxBatchSize` to `maxPageSize`.
   */
  readonly groups: {
    readonly [K in keyof S]: WithDefaults<
      GroupDefinition<I, B, InferSchema<S[K]>, A, H>,
      "timeoutMs" | "maxBatchSize" | "maxBusinessCalls"
    >;
  };
  /** Single fields that replace those of the mode, or of the reference policy without a mode. */
  readonly policy?: Readonly<Partial<ExecutionPolicy>>;
}
export interface RuntimeQuery {
  readonly enrichment: boolean;
  readonly id: string;
  readonly contract: PublicContract<unknown, Entity, Schemas>;
  readonly policy: Readonly<ExecutionPolicy>;
  readonly authorizationSources: readonly string[];
  readonly authorizationMaxBusinessCalls: 0 | 1;
  /** Absent in a query that only enriches IDs; its stream and JSON routes answer 404. */
  readonly root?: { readonly source: string; readonly timeoutMs: number };
  readonly groups: Readonly<
    Record<
      string,
      { readonly source: string; readonly timeoutMs: number; readonly maxBatchSize: number }
    >
  >;
  /** The requested groups in the order in which they start; the client's order decides only ties. */
  startOrder(requested: readonly string[]): readonly string[];
  prepare(
    raw: unknown,
    groups: readonly string[],
    identity: VerifiedIdentity,
    context: TaskContext<null>,
    ids?: readonly string[],
  ): Promise<{
    readonly input: unknown;
    readonly authorized: unknown;
    readonly pageSize: number;
    readonly identity: VerifiedIdentity;
  }>;
  loadRoot(input: unknown, context: TaskContext<unknown>): Promise<Page<Entity>>;
  loadGroup(
    name: string,
    args: GroupArguments<unknown, Entity>,
    context: TaskContext<unknown>,
  ): Promise<readonly { readonly id: string; readonly result: LoaderResult<unknown> }[]>;
}
export interface TelemetryEvent {
  readonly name: string;
  readonly value: number;
  readonly labels: Readonly<Record<string, string>>;
}
export interface Telemetry {
  emit(event: TelemetryEvent): void;
  /** Synchronous HTTP observation after the first cleanup report. An explicit onTerminal takes precedence. */
  terminal?(record: TerminalRecord): void;
  span?(event: SourceTrace): void;
  phase?(event: TelemetryPhase): void;
  preDispatchDebt?(raw: unknown): void;
}
export interface SourceTrace {
  readonly requestId: string;
  readonly operationId: string;
  readonly sourceId: string;
  readonly kind: CallContext["kind"];
  readonly phase: "logical" | "physical";
  readonly outcome: "success" | "failed" | "settled" | "debt";
  readonly elapsedMs: number;
}
export interface OperationReceipt {
  readonly generation: string;
  readonly operationId: string;
  readonly sourceId: string;
}
export interface OperationAuthority {
  /** Commits intent and its supplied identity before acquisition, within the task deadline. */
  begin(
    context: CallContext,
    source: string,
    intent?: Readonly<Record<string, string | number>>,
  ): Promise<OperationReceipt>;
  /** Atomically binds intent to an exact durably registered resource before business dispatch. */
  beginRegistered?(
    context: CallContext,
    source: string,
    identity: Readonly<Record<string, string | number>>,
  ): Promise<OperationReceipt>;
  /** Ensures the exact acquired identity is durable; a matching prebound intent needs no new write. */
  acquired(
    receipt: OperationReceipt,
    identity: Readonly<Record<string, string | number>>,
  ): Promise<void>;
  /** Unconfirmed acknowledgement retains ownership even after local resource settlement. */
  settle(receipt: OperationReceipt, settlement: SourceSettlement): Promise<void>;
  healthy(): boolean;
}

export const telemetryPhases = Object.freeze([
  "preparation_admission",
  "preparation_envelope",
  "preparation_identity",
  "preparation",
  "execution_admission",
  "source_queue",
  "source_reservation",
  "source_intent_ack",
  "source_acquired_ack",
  "source_settle_ack",
  "source_dispatch",
  "loader",
  "initial_enqueue",
  "publication",
  "initial_write",
  "writer_accepted",
  "writer_write",
  "writer_buffer",
  "group_outcome",
  "cell_outcome",
  "cleanup",
  "cancellation_cleanup",
  "late_cleanup",
  "interruption",
  "protocol_fault",
  "remote_unknown",
] as const);
export const telemetryOutcomes = Object.freeze([
  "success",
  "failed",
  "rejected",
  "cancelled",
  "accepted",
  "observed",
  "ready",
  "unavailable",
  "error",
  "skipped",
  "released",
  "quarantined",
] as const);
export const telemetryReasons = Object.freeze([
  "none",
  "deadline",
  "overloaded",
  "rate_limited",
  "circuit_open",
  "feature_disabled",
  "not_found",
  "not_applicable",
  "client_closed",
  "write_failed",
  "internal_error",
  "server_shutdown",
  "transport_missing",
  "physical_debt",
  "control_unavailable",
  "control_rejected",
  "generation_fenced",
  "stale_authority",
  "invalid_result",
  "remote_unknown",
  "upstream_error",
  "response_limit",
  "other",
] as const);
export interface TelemetryPhase {
  readonly requestId: string;
  readonly operationId: string | null;
  readonly phase: (typeof telemetryPhases)[number];
  readonly kind: CallContext["kind"] | "request" | "transport" | "cleanup";
  readonly outcome: (typeof telemetryOutcomes)[number];
  readonly reason: (typeof telemetryReasons)[number];
  readonly elapsedMs: number;
  readonly amount: number;
}
/** Observation has no authority to mutate resource ownership or throw into execution. */
export function emitTelemetryPhase(telemetry: Telemetry | undefined, event: TelemetryPhase): void {
  try {
    telemetry?.phase?.(Object.freeze(event));
  } catch {
    /* A failed observer never changes grants, deadlines or settlement. */
  }
}
export function telemetryFailure(error: unknown): Pick<TelemetryPhase, "outcome" | "reason"> {
  try {
    const descriptor =
      typeof error === "object" && error !== null
        ? Object.getOwnPropertyDescriptor(error, "code")
        : undefined;
    const code: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
    if (code === "CANCELLED") {
      const cancel =
        typeof error === "object" && error !== null
          ? Object.getOwnPropertyDescriptor(error, "cancelReason")
          : undefined;
      const reason: unknown = cancel && "value" in cancel ? cancel.value : undefined;
      return {
        outcome: "cancelled",
        reason: reason === "write_failed" || reason === "internal_error" ? reason : "client_closed",
      };
    }
    if (code === "OVERLOADED" || code === "DRAINING") {
      return { outcome: "rejected", reason: "overloaded" };
    }
    if (code === "RATE_LIMITED") {
      return { outcome: "rejected", reason: "rate_limited" };
    }
    if (
      code === "DEADLINE_EXCEEDED" ||
      code === "ROOT_TIMEOUT" ||
      code === "GROUP_TIMEOUT" ||
      code === "PREPARATION_TIMEOUT" ||
      code === "UPSTREAM_TIMEOUT"
    ) {
      return { outcome: "failed", reason: "deadline" };
    }
    if (code === "FEATURE_DISABLED") {
      return { outcome: "rejected", reason: "feature_disabled" };
    }
    if (code === "CIRCUIT_OPEN") {
      return { outcome: "rejected", reason: "circuit_open" };
    }
    if (code === "SOURCE_DEBT") {
      return { outcome: "failed", reason: "physical_debt" };
    }
    if (code === "SOURCE_CLOSED") {
      return { outcome: "rejected", reason: "physical_debt" };
    }
    if (code === "CONTROL_UNAVAILABLE") {
      return { outcome: "failed", reason: "control_unavailable" };
    }
    if (code === "CONTROL_REJECTED") {
      return { outcome: "failed", reason: "control_rejected" };
    }
    if (code === "GENERATION_FENCED") {
      return { outcome: "failed", reason: "generation_fenced" };
    }
    if (code === "STALE_AUTHORITY_EPOCH") {
      return { outcome: "failed", reason: "stale_authority" };
    }
    if (code === "SERVER_SHUTDOWN") {
      return { outcome: "cancelled", reason: "server_shutdown" };
    }
    if (code === "WRITE_FAILED") {
      return { outcome: "failed", reason: "write_failed" };
    }
    if (code === "INVALID_RESULT") {
      return { outcome: "failed", reason: "invalid_result" };
    }
    if (code === "UPSTREAM_ERROR") {
      return { outcome: "failed", reason: "upstream_error" };
    }
    if (code === "RESPONSE_LIMIT") {
      return { outcome: "failed", reason: "response_limit" };
    }
  } catch {
    /* Exotic failures carry no trusted telemetry attributes. */
  }
  return { outcome: "failed", reason: "other" };
}
