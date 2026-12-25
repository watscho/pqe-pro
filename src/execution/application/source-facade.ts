import type { Clock, Lease } from "./ports.ts";
import { emitTelemetryPhase, telemetryFailure, type TelemetryPhase } from "./generic-contracts.ts";
import {
  observeTrace,
  type ExecutionTrace,
  type SourceCallTraceResult,
} from "./execution-tracing.ts";
import type {
  CallContext,
  OperationAuthority,
  OperationReceipt,
  SourceAdapter,
  SourceReservation,
  SourceSettlement,
  TaskContext,
  VerifiedIdentity,
  Telemetry,
  SourceTrace,
} from "./generic-contracts.ts";
import { snapshot, identifier, type Schema } from "../domain/query-model.ts";
import { AuthorityError } from "./authority-error.ts";
import { SourceFailure } from "./source-failure.ts";
import { defaultPreparationCapacity, FairAdmission } from "./admission.ts";
import { boundary, deferred, TaskFailure, untilAborted } from "./task-boundary.ts";
import { resourceIdentitySchema } from "../domain/control-contracts.ts";
import { sourceOperationSettlementSchema } from "./source-operation-settlement.ts";
import {
  preparationStructure,
  sourceAnswerStructure,
  type JsonStructureLimits,
} from "../domain/json-structure.ts";

// Read the port explicitly: class accessors are absent from an object spread.
// Validate and dispatch against the same immutable values.
function snapshotAdapter(source: SourceAdapter): SourceAdapter {
  const {
    preparationCapacity,
    tenantCapacity,
    optionalAdmission,
    failureScope,
    cancellation,
    remoteSettlement,
    breaker,
    intentIdentity,
    healthy,
    featureEnabled,
  } = source;
  return Object.freeze({
    id: source.id,
    kind: source.kind,
    capacity: source.capacity,
    rootReserve: source.rootReserve,
    maxQueuedTasks: source.maxQueuedTasks,
    maxBatchSize: source.maxBatchSize,
    maxDurationMs: source.maxDurationMs,
    capacityScope: source.capacityScope,
    ...(preparationCapacity === undefined ? {} : { preparationCapacity }),
    ...(tenantCapacity === undefined ? {} : { tenantCapacity }),
    ...(optionalAdmission === undefined ? {} : { optionalAdmission }),
    ...(failureScope === undefined ? {} : { failureScope }),
    ...(cancellation === undefined ? {} : { cancellation }),
    ...(remoteSettlement
      ? {
          remoteSettlement: Object.freeze({
            verified: remoteSettlement.verified,
            maxDurationMs: remoteSettlement.maxDurationMs,
            guardMs: remoteSettlement.guardMs,
          }),
        }
      : {}),
    ...(breaker
      ? {
          breaker: Object.freeze({
            samples: breaker.samples,
            failureRatio: breaker.failureRatio,
            cooldownMs: breaker.cooldownMs,
          }),
        }
      : {}),
    start: source.start.bind(source),
    ...(source.reserve ? { reserve: source.reserve.bind(source) } : {}),
    ...(intentIdentity ? { intentIdentity: intentIdentity.bind(source) } : {}),
    ...(healthy ? { healthy: healthy.bind(source) } : {}),
    ...(featureEnabled ? { featureEnabled: featureEnabled.bind(source) } : {}),
  });
}

interface ResultBudget {
  readonly bytes: number;
  readonly structure: Readonly<JsonStructureLimits>;
}

function validOptionalAdmission(value: unknown): boolean {
  return value === undefined || value === "queue" || value === "reject_if_busy";
}

function validFailureScope(value: unknown): boolean {
  return value === undefined || value === "engine" || value === "source";
}

function validPartialCapacity(value: unknown, capacity: number): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= capacity)
  );
}

/** Identity and authorization calls form the preparation class at the source gate (§10.3). */
function preparing(kind: CallContext["kind"]): boolean {
  return kind === "identity" || kind === "authorization";
}

function samePhysicalIdentity(
  expected: Readonly<Record<string, string | number>>,
  observed: Readonly<Record<string, string | number>>,
): boolean {
  const keys = Object.keys(expected);

  return (
    keys.length === Object.keys(observed).length &&
    keys.every((key) => Object.hasOwn(observed, key) && expected[key] === observed[key])
  );
}

/** `contained` marks a debt that the closed source owns alone; its execution holds nothing for it. */
export interface ObservedSettlement extends SourceSettlement {
  readonly contained?: true;
}
export interface SourceObservation {
  readonly source: string;
  readonly operation: string;
  readonly settlement: Promise<ObservedSettlement>;
}
const timeouts: ReadonlySet<string> = new Set([
  "DEADLINE_EXCEEDED",
  "GROUP_TIMEOUT",
  "ROOT_TIMEOUT",
  "UPSTREAM_TIMEOUT",
]);
function outOfTime(reason: unknown): boolean {
  return reason instanceof TaskFailure && timeouts.has(reason.code);
}
/**
 * What an interrupted call says to the breaker. A service that lets the time run out has failed it,
 * unless its answer had already arrived. A client that left says nothing.
 */
function interruptedSample(signal: AbortSignal, sample: boolean | undefined): boolean | undefined {
  return outOfTime(signal.reason) ? (sample ?? true) : undefined;
}

interface RegisteredSource {
  readonly adapter: SourceAdapter;
  readonly admission: FairAdmission;
  readonly failures: boolean[];
  openUntil: number;
  breakerEpoch: number;
  probeInFlight: boolean;
  /** Every unproven settlement. It only grows, and each one keeps its lease. */
  debt: number;
  /** The part of the debt whose owner is itself unproven, so no single source can contain it. */
  unattributedDebt: number;
  unknownRemoteOutcomes: number;
}
export class SourceFacades {
  #sources = new Map<string, RegisteredSource>();
  #sequence = 0;
  #scopes = new WeakMap<object, () => void>();
  private readonly authority: OperationAuthority;
  private readonly clock: Clock;
  private readonly telemetry: Telemetry | undefined;
  constructor(
    adapters: readonly SourceAdapter[],
    clock: Clock,
    authority: OperationAuthority,
    telemetry?: Telemetry,
  ) {
    this.clock = clock;
    this.telemetry = telemetry;
    this.authority = authority;
    for (const source of adapters) {
      const adapter = snapshotAdapter(source);
      identifier.parse(adapter.id);
      if (
        this.#sources.has(adapter.id) ||
        !Number.isSafeInteger(adapter.maxBatchSize) ||
        adapter.maxBatchSize < 1 ||
        !Number.isSafeInteger(adapter.maxDurationMs) ||
        adapter.maxDurationMs <= 0 ||
        !Number.isSafeInteger(adapter.maxQueuedTasks) ||
        adapter.maxQueuedTasks < 0 ||
        adapter.maxQueuedTasks > 128 ||
        !validOptionalAdmission(adapter.optionalAdmission) ||
        !validFailureScope(adapter.failureScope) ||
        !validPartialCapacity(adapter.preparationCapacity, adapter.capacity) ||
        !validPartialCapacity(adapter.tenantCapacity, adapter.capacity) ||
        ((adapter.kind === "postgres" || adapter.kind === "mysql" || adapter.kind === "mongodb") &&
          adapter.capacityScope !== "local_and_remote") ||
        ((adapter.kind === "grpc" || adapter.kind === "redis") &&
          adapter.capacityScope !== "local_io") ||
        (adapter.kind === "http" &&
          adapter.capacityScope === "local_and_remote" &&
          (!adapter.remoteSettlement ||
            adapter.remoteSettlement.guardMs <= 0 ||
            adapter.remoteSettlement.maxDurationMs <= 0))
      ) {
        throw new Error("INVALID_SOURCE_REGISTRATION");
      }
      if (
        adapter.breaker &&
        (!Number.isSafeInteger(adapter.breaker.samples) ||
          adapter.breaker.samples < 1 ||
          adapter.breaker.samples > 1000 ||
          !Number.isFinite(adapter.breaker.failureRatio) ||
          adapter.breaker.failureRatio <= 0 ||
          adapter.breaker.failureRatio > 1 ||
          !Number.isFinite(adapter.breaker.cooldownMs) ||
          adapter.breaker.cooldownMs <= 0)
      ) {
        throw new Error("INVALID_CIRCUIT_BREAKER");
      }
      this.#sources.set(adapter.id, {
        adapter,
        admission: new FairAdmission(
          adapter.capacity,
          adapter.maxQueuedTasks,
          adapter.rootReserve,
          clock,
          "root_priority",
          adapter.preparationCapacity ??
            defaultPreparationCapacity(adapter.capacity, adapter.rootReserve),
          adapter.tenantCapacity,
        ),
        failures: [],
        openUntil: 0,
        breakerEpoch: 0,
        probeInFlight: false,
        debt: 0,
        unattributedDebt: 0,
        unknownRemoteOutcomes: 0,
      });
    }
  }
  validate(source: string, batch: number, duration: number): void {
    const entry = this.#get(source);
    if (batch > entry.adapter.maxBatchSize || duration > entry.adapter.maxDurationMs) {
      throw new Error("SOURCE_PLAN_EXCEEDS_CAPABILITY");
    }
  }
  /** Required work has no result without its source, so the source cannot contain its failure. */
  validateRequired(source: string, batch: number, duration: number): void {
    if (this.#contains(this.#get(source))) {
      throw new Error("REQUIRED_SOURCE_CANNOT_CONTAIN_FAILURE");
    }
    this.validate(source, batch, duration);
  }
  /** Places that a group of this tenant could take now. None while the breaker is not closed. */
  optionalRoom(source: string, tenant: string): number {
    const entry = this.#get(source);
    return entry.openUntil ? 0 : entry.admission.optionalRoom(tenant);
  }
  get healthy() {
    return (
      this.authority.healthy() &&
      [...this.#sources.values()].every((entry) =>
        this.#contains(entry) ? entry.unattributedDebt === 0 : this.#usable(entry),
      )
    );
  }
  #contains(entry: RegisteredSource): boolean {
    return entry.adapter.failureScope === "source";
  }
  #usable(entry: RegisteredSource): boolean {
    return entry.debt === 0 && (!entry.adapter.healthy || entry.adapter.healthy());
  }
  snapshot() {
    return [...this.#sources].map(([id, entry]) =>
      Object.freeze({
        id,
        active: entry.admission.active,
        queued: entry.admission.queued,
        debt: entry.debt,
        /** Only this source refuses work, while the engine stays ready. */
        closed: this.#contains(entry) && !this.#usable(entry),
        unknownRemoteOutcomes: entry.unknownRemoteOutcomes,
        breaker: {
          state: this.#breakerState(entry),
          probeInFlight: entry.probeInFlight,
          samples: entry.failures.length,
        },
      }),
    );
  }
  drain(): void {
    for (const entry of this.#sources.values()) {
      entry.admission.drain();
    }
  }
  context<A>(
    context: CallContext,
    identity: VerifiedIdentity,
    authorized: A,
    allowed: readonly string[],
    maxCalls: number,
    observe: (observation: SourceObservation) => void,
    executionTrace?: ExecutionTrace,
    trackCall?: (promise: Promise<unknown>) => void,
  ): TaskContext<A> {
    let calls = 0;
    let closed = false;
    let pendingCalls = 0;
    const scope = new AbortController();
    let tracing = executionTrace;
    const pendingTraces = executionTrace
      ? new Set<(result: SourceCallTraceResult) => void>()
      : undefined;
    const resultBudget: ResultBudget = preparing(context.kind)
      ? { bytes: 16384, structure: preparationStructure }
      : { bytes: 65536, structure: sourceAnswerStructure };
    const task = Object.freeze({
      ...context,
      identity,
      authorized,
      call: <T>(source: string, input: unknown, schema: Schema<T>): Promise<T> => {
        context.throwIfExpired();
        if (closed) {
          throw new TaskFailure("TASK_CLOSED");
        }
        if (!allowed.includes(source)) {
          const cause = new Error(`SOURCE_NOT_DECLARED: ${source}`);
          return Promise.reject(new TaskFailure("BUSINESS_CALL_BUDGET", { cause }));
        }
        if (++calls > maxCalls) {
          return Promise.reject(new TaskFailure("BUSINESS_CALL_BUDGET"));
        }
        const operation = `${context.operationId}:${++this.#sequence}`;
        const ownerTrace = tracing;
        let trace = ownerTrace && observeTrace(() => ownerTrace.startSource(source, context.kind));
        // A loader may return while its call is still queued or waiting for an intent.
        pendingCalls++;
        const abort = () => scope.abort(context.signal.reason);
        context.signal.addEventListener("abort", abort, { once: true });
        if (context.signal.aborted) {
          abort();
        }
        const completed = this.#run(
          source,
          input,
          schema,
          {
            ...context,
            operationId: operation,
            signal: scope.signal,
            throwIfExpired() {
              context.throwIfExpired();
              scope.signal.throwIfAborted();
            },
          },
          observe,
          resultBudget,
        );
        const detach = () => {
          pendingCalls--;
          context.signal.removeEventListener("abort", abort);
        };
        void completed.then(detach, detach);
        trackCall?.(completed);
        if (trace && pendingTraces) {
          const end = (result: SourceCallTraceResult) => {
            const span = trace;
            if (span) {
              trace = undefined;
              pendingTraces.delete(end);
              observeTrace(() => span.end(result));
            }
          };
          pendingTraces.add(end);
          void completed.then(
            () => end({ outcome: "success", reason: "none" }),
            (error: unknown) => end(telemetryFailure(error)),
          );
        }
        return completed;
      },
    });
    this.#scopes.set(task, () => {
      tracing = undefined;
      closed = true;
      if (pendingCalls > 0) {
        scope.abort(new TaskFailure("CANCELLED"));
      }
      if (pendingTraces?.size) {
        const result = telemetryFailure(context.signal.reason);
        for (const end of pendingTraces) {
          end(result);
        }
      }
    });
    return task;
  }
  close(context: object): void {
    const close = this.#scopes.get(context);
    if (close) {
      this.#scopes.delete(context);
      close();
    }
  }
  #phase(
    context: CallContext,
    phase: TelemetryPhase["phase"],
    started: number,
    result: Pick<TelemetryPhase, "outcome" | "reason">,
    amount = 0,
  ): void {
    emitTelemetryPhase(this.telemetry, {
      requestId: context.requestId,
      operationId: context.operationId,
      phase,
      kind: context.kind,
      elapsedMs: this.clock.now() - started,
      amount,
      ...result,
    });
  }
  async #timed<T>(
    context: CallContext,
    phase: TelemetryPhase["phase"],
    work: () => Promise<T>,
  ): Promise<T> {
    const started = this.clock.now();
    try {
      const result = await work();
      this.#phase(context, phase, started, { outcome: "success", reason: "none" });
      return result;
    } catch (error) {
      this.#phase(context, phase, started, telemetryFailure(error));
      throw error;
    }
  }
  #preDispatchDebt(
    context: CallContext,
    sourceId: string,
    branch: "begin_unconfirmed" | "late_begin_settlement_unconfirmed",
    error: unknown,
  ): void {
    try {
      this.telemetry?.preDispatchDebt?.({
        requestId: context.requestId,
        operationId: context.operationId,
        sourceId,
        kind: context.kind,
        branch,
        receiptKnown: branch === "late_begin_settlement_unconfirmed",
        authority:
          error instanceof AuthorityError
            ? {
                disposition: error.disposition,
                code: error.code,
                diagnostic: error.diagnostic ?? null,
              }
            : null,
      });
    } catch {
      /* Telemetry cannot alter ownership. */
    }
  }
  #get(source: string): RegisteredSource {
    const entry = this.#sources.get(source);
    if (!entry) {
      throw new Error("UNREGISTERED_SOURCE");
    }
    return entry;
  }
  async #run<T>(
    source: string,
    raw: unknown,
    schema: Schema<T>,
    context: CallContext,
    observe: (observation: SourceObservation) => void,
    resultBudget: ResultBudget,
  ): Promise<T> {
    const entry = this.#get(source);
    const adapter = entry.adapter;
    this.#checkSource(entry, context.kind);
    this.#checkBreaker(entry);
    const input = snapshot({ parse: (value) => value }, raw, 16384, preparationStructure);
    const lease = await this.#timed(context, "source_queue", () =>
      entry.admission.acquire({
        tenant: context.tenantId,
        // An identity call still carries the placeholder tenant that all of them have in common.
        tenantShare: context.kind !== "identity",
        root: context.kind !== "group" && !preparing(context.kind),
        preparation: preparing(context.kind),
        deadline: context.deadlineAtMs,
        signal: context.signal,
        waitForCapacity: context.kind !== "group" || adapter.optionalAdmission !== "reject_if_busy",
      }),
    );
    let probe = false;
    try {
      context.throwIfExpired();
      this.#checkSource(entry, context.kind);
      this.#checkBreaker(entry);
      if (entry.openUntil) {
        entry.probeInFlight = true;
        probe = true;
      }
    } catch (error) {
      lease.release();
      throw error;
    }
    const done = this.#dispatch(
      entry,
      lease,
      input,
      schema,
      context,
      observe,
      {
        probe,
        epoch: entry.breakerEpoch,
      },
      resultBudget,
    );
    return await done;
  }
  async #dispatch<T>(
    entry: RegisteredSource,
    lease: Lease,
    input: unknown,
    schema: Schema<T>,
    context: CallContext,
    observe: (observation: SourceObservation) => void,
    breakerAttempt: { readonly probe: boolean; readonly epoch: number },
    resultBudget: ResultBudget,
  ): Promise<T> {
    const started = this.clock.now();
    const trace = (phase: SourceTrace["phase"], outcome: SourceTrace["outcome"]) => {
      try {
        this.telemetry?.span?.({
          requestId: context.requestId,
          operationId: context.operationId,
          sourceId: entry.adapter.id,
          kind: context.kind,
          phase,
          outcome,
          elapsedMs: this.clock.now() - started,
        });
      } catch {
        /* Telemetry cannot alter ownership. */
      }
    };
    let receipt: OperationReceipt | undefined;
    let reservation: SourceReservation | undefined;
    let registeredIdentity: Readonly<Record<string, string | number>> | undefined;
    let registeredBegin = false;
    let registeredBindingConfirmed = false;
    let registeredBindingMismatch = false;
    let attempted = false;
    const owned = deferred<ObservedSettlement>();
    observe({
      source: entry.adapter.id,
      operation: context.operationId,
      settlement: owned.promise,
    });
    const releaseReservation = (): boolean => {
      try {
        reservation?.release();
        reservation = undefined;
        return true;
      } catch {
        return false;
      }
    };
    const release = () => {
      if (!releaseReservation()) {
        debt();
        return;
      }

      this.#outcome(entry, undefined, breakerAttempt);
      lease.release();
      owned.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
    };
    const debt = () => {
      this.#chargeUnattributed(entry);
      owned.resolve({ state: "debt", unknownRemoteOutcomes: 0 });
    };

    try {
      context.throwIfExpired();
      this.#checkDispatch(entry, breakerAttempt, context.kind);
      const reserve = entry.adapter.reserve?.bind(entry.adapter);

      if (reserve) {
        reservation = await this.#timed(context, "source_reservation", () => reserve(context));
        context.throwIfExpired();
        this.#checkDispatch(entry, breakerAttempt, context.kind);
      }

      if (reservation?.registeredIdentity !== undefined) {
        registeredIdentity = snapshot(resourceIdentitySchema, reservation.registeredIdentity, 4096);
      }

      attempted = true;
      const beginRegistered = registeredIdentity
        ? this.authority.beginRegistered?.bind(this.authority)
        : undefined;

      if (registeredIdentity && beginRegistered) {
        const identity = registeredIdentity;

        registeredBegin = true;
        receipt = await this.#timed(context, "source_intent_ack", () =>
          beginRegistered(context, entry.adapter.id, identity),
        );
      } else {
        receipt = await this.#timed(context, "source_intent_ack", () =>
          this.authority.begin(context, entry.adapter.id, entry.adapter.intentIdentity?.(context)),
        );
      }
      context.throwIfExpired();
      this.#checkDispatch(entry, breakerAttempt, context.kind);
    } catch (error) {
      if (receipt) {
        const acknowledgedReceipt = receipt;
        try {
          await this.#timed(context, "source_settle_ack", () =>
            this.authority.settle(acknowledgedReceipt, {
              state: "settled",
              unknownRemoteOutcomes: 0,
            }),
          );
          release();
        } catch (settlementError) {
          debt();
          this.#preDispatchDebt(
            context,
            entry.adapter.id,
            "late_begin_settlement_unconfirmed",
            settlementError,
          );
        }
      } else {
        if (
          attempted &&
          !(error instanceof AuthorityError && error.disposition === "not_started")
        ) {
          debt();
          this.#preDispatchDebt(context, entry.adapter.id, "begin_unconfirmed", error);
        } else {
          release();
        }
      }
      throw error;
    }
    const receiptForOperation = receipt;
    let sourceDeadlineAtMs: number;
    let task;
    let operation;
    let acquiredIdentity: SourceSettlement["resourceIdentity"];
    try {
      sourceDeadlineAtMs = Math.min(
        context.deadlineAtMs,
        this.clock.now() + entry.adapter.maxDurationMs,
      );
      task = boundary(this.clock, sourceDeadlineAtMs, context.signal, "UPSTREAM_TIMEOUT");
      this.#phase(
        context,
        "source_dispatch",
        this.clock.now(),
        { outcome: "observed", reason: "none" },
        1,
      );
      const sourceContext = {
        ...context,
        signal: task.signal,
        acquired: async (identity: Readonly<Record<string, string | number>>) => {
          const resourceIdentity = snapshot(resourceIdentitySchema, identity, 4096);
          acquiredIdentity ??= resourceIdentity;

          await this.#timed(context, "source_acquired_ack", async () => {
            if (registeredIdentity && !samePhysicalIdentity(registeredIdentity, resourceIdentity)) {
              registeredBindingMismatch = true;
              throw new TaskFailure("INVALID_RESULT");
            }
            if (!registeredBegin) {
              await this.authority.acquired(receiptForOperation, resourceIdentity);
            }
          });
          registeredBindingConfirmed = true;
          context.throwIfExpired();
        },
      };

      operation = reservation
        ? reservation.start(input, sourceContext)
        : entry.adapter.start(input, sourceContext);
    } catch (error) {
      // An adapter must return an owned operation before dispatching external I/O.
      task?.dispose();
      try {
        await this.#timed(context, "source_settle_ack", () =>
          this.authority.settle(receiptForOperation, {
            state: "settled",
            unknownRemoteOutcomes: 0,
          }),
        );
        release();
      } catch {
        debt();
      }
      throw error;
    }
    const cancel = () => {
      try {
        operation.cancel(new TaskFailure("CANCELLED"));
      } catch {
        /* Settlement still owns a broken cancel adapter. */
      }
    };
    const callSignal = task.signal;
    callSignal.addEventListener("abort", cancel, { once: true });
    if (callSignal.aborted) {
      cancel();
    }
    let healthSample: boolean | undefined;
    let originalResultRejected = false;

    const classifiedResult = operation.result.then(
      (value) => {
        if (registeredBindingMismatch || (registeredBegin && !registeredBindingConfirmed)) {
          throw new TaskFailure("INVALID_RESULT");
        }

        healthSample = false;
        return value;
      },
      (error: unknown) => {
        originalResultRejected = true;

        if (error instanceof SourceFailure) {
          healthSample = error.category === "transport" || error.category === "server";
        } else if (outOfTime(error)) {
          healthSample = true;
        }
        throw error;
      },
    );
    const physical = Promise.allSettled([classifiedResult, operation.settled]).then(
      async (results) => {
        // Completed adapter I/O needs no further cancellation while its ACK remains owned.
        callSignal.removeEventListener("abort", cancel);

        const settlement = results[1];
        const parsed =
          settlement.status === "fulfilled"
            ? sourceOperationSettlementSchema.safeParse(settlement.value)
            : undefined;
        const resourceIdentity = parsed?.success
          ? (parsed.data.resourceIdentity ?? acquiredIdentity)
          : undefined;
        const boundIdentity = registeredIdentity ?? acquiredIdentity;
        const namesAnotherResource =
          boundIdentity !== undefined &&
          parsed?.success === true &&
          parsed.data.resourceIdentity !== undefined &&
          !samePhysicalIdentity(boundIdentity, parsed.data.resourceIdentity);
        // Existing debt carries the adapter's own evidence to the authority for
        // conflict validation. Only a claim of settlement could release this binding.
        const conflictingIdentity = namesAnotherResource && parsed.data.state === "settled";
        const confirmedUnstartedReservation =
          parsed?.success === true &&
          parsed.data.localDispatch !== undefined &&
          entry.adapter.kind === "postgres" &&
          registeredIdentity !== undefined &&
          originalResultRejected &&
          parsed.data.state === "settled" &&
          parsed.data.unknownRemoteOutcomes === 0 &&
          parsed.data.resourceIdentity === undefined &&
          acquiredIdentity === undefined &&
          !registeredBindingConfirmed &&
          !registeredBindingMismatch &&
          samePhysicalIdentity(registeredIdentity, parsed.data.localDispatch.resourceIdentity);
        const validLocalDispatch =
          parsed?.success === true &&
          (parsed.data.localDispatch === undefined || confirmedUnstartedReservation);
        const validRegisteredBinding =
          !registeredBindingMismatch &&
          (!registeredBegin || registeredBindingConfirmed || confirmedUnstartedReservation);
        const validReport =
          parsed?.success === true && validLocalDispatch && validRegisteredBinding;
        const report: SourceSettlement =
          validReport && !conflictingIdentity
            ? {
                // An unknown remote outcome proves at most local settlement.
                state:
                  entry.adapter.capacityScope === "local_and_remote" &&
                  parsed.data.unknownRemoteOutcomes !== 0
                    ? "debt"
                    : parsed.data.state,
                unknownRemoteOutcomes: parsed.data.unknownRemoteOutcomes,
                ...(resourceIdentity ? { resourceIdentity } : {}),
              }
            : {
                state: "debt",
                ...(conflictingIdentity ? { resourceIdentity: boundIdentity } : {}),
                unknownRemoteOutcomes:
                  entry.adapter.kind === "http" ||
                  entry.adapter.kind === "grpc" ||
                  entry.adapter.kind === "redis"
                    ? 1
                    : 0,
              };
        if (report.unknownRemoteOutcomes) {
          entry.unknownRemoteOutcomes = Math.min(
            Number.MAX_SAFE_INTEGER,
            entry.unknownRemoteOutcomes + report.unknownRemoteOutcomes,
          );
          if (entry.adapter.capacityScope === "local_io") {
            this.#phase(
              context,
              "remote_unknown",
              this.clock.now(),
              { outcome: "observed", reason: "remote_unknown" },
              report.unknownRemoteOutcomes,
            );
          }
        }
        try {
          await this.#timed(context, "source_settle_ack", () =>
            this.authority.settle(receiptForOperation, report),
          );
        } catch {
          this.#chargeUnattributed(entry);
          return { ...report, state: "debt" as const };
        }
        if (report.state === "settled") {
          if (!releaseReservation()) {
            this.#chargeUnattributed(entry);
            return { ...report, state: "debt" as const };
          }

          // The signal of this call also ends at its own deadline. The caller has the same one, and
          // its timer may run later.
          this.#outcome(
            entry,
            callSignal.aborted ? interruptedSample(callSignal, healthSample) : healthSample,
            breakerAttempt,
          );
          lease.release();
          return report;
        }
        if (!validReport || namesAnotherResource) {
          this.#chargeUnattributed(entry);
          return report;
        }
        entry.debt++;
        if (!this.#contains(entry)) {
          return report;
        }
        // The lease never returns, so queued calls must not wait for it.
        entry.admission.drain(new TaskFailure("SOURCE_CLOSED"));
        return { ...report, contained: true as const };
      },
    );
    void physical.then(
      (report) => {
        task.dispose();
        trace("physical", report.state);
        owned.resolve(report);
      },
      () => {
        task.dispose();
        trace("physical", "debt");
        debt();
      },
    );
    try {
      const value = await untilAborted(operation.result, callSignal);
      context.throwIfExpired();
      const parsed = snapshot(schema, value, resultBudget.bytes, resultBudget.structure);
      const settlement = await untilAborted(physical, callSignal);
      if (settlement.state !== "settled") {
        throw new TaskFailure("SOURCE_DEBT");
      }
      context.throwIfExpired();
      if (this.clock.now() >= sourceDeadlineAtMs) {
        throw new TaskFailure("UPSTREAM_TIMEOUT");
      }

      trace("logical", "success");
      return parsed;
    } catch (error) {
      trace("logical", "failed");
      throw error;
    }
  }
  #chargeUnattributed(entry: RegisteredSource): void {
    entry.debt++;
    entry.unattributedDebt++;
  }
  #checkBreaker(entry: RegisteredSource): void {
    if (entry.openUntil && (this.clock.now() < entry.openUntil || entry.probeInFlight)) {
      throw new TaskFailure("CIRCUIT_OPEN");
    }
  }
  #checkSource(entry: RegisteredSource, kind: CallContext["kind"]): void {
    if (!this.healthy) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    if (!this.#usable(entry)) {
      throw new TaskFailure("SOURCE_CLOSED");
    }
    if (entry.adapter.featureEnabled && !entry.adapter.featureEnabled(kind)) {
      throw new TaskFailure("FEATURE_DISABLED");
    }
  }
  #checkDispatch(
    entry: RegisteredSource,
    attempt: { readonly probe: boolean; readonly epoch: number },
    kind: CallContext["kind"],
  ): void {
    this.#checkSource(entry, kind);
    if (entry.openUntil && (!attempt.probe || attempt.epoch !== entry.breakerEpoch)) {
      throw new TaskFailure("CIRCUIT_OPEN");
    }
  }
  #breakerState(entry: RegisteredSource): "closed" | "open" | "half_open" {
    if (entry.probeInFlight) {
      return "half_open";
    }
    return entry.openUntil ? "open" : "closed";
  }
  #outcome(
    entry: RegisteredSource,
    failed: boolean | undefined,
    attempt: { readonly probe: boolean; readonly epoch: number },
  ): void {
    const breaker = entry.adapter.breaker;
    if (!breaker || attempt.epoch !== entry.breakerEpoch) {
      return;
    }
    if (attempt.probe) {
      entry.probeInFlight = false;
      if (failed === undefined) {
        return;
      }
      entry.openUntil = failed ? this.clock.now() + breaker.cooldownMs : 0;
      entry.breakerEpoch++;
      entry.failures.length = 0;
      return;
    }
    if (failed === undefined || entry.openUntil) {
      return;
    }
    entry.failures.push(failed);
    if (entry.failures.length > breaker.samples) {
      entry.failures.shift();
    }
    if (
      entry.failures.length === breaker.samples &&
      entry.failures.filter(Boolean).length / breaker.samples >= breaker.failureRatio
    ) {
      entry.openUntil = this.clock.now() + breaker.cooldownMs;
      entry.breakerEpoch++;
      entry.failures.length = 0;
    }
  }
}
