import * as z from "zod";
import { telemetryFailure, type TelemetryPhase } from "./generic-contracts.ts";
import { AuthorityError } from "./authority-error.ts";
import {
  QueryPublication,
  plainBytes,
  snapshot,
  referenceLimits,
  patchByteBudget,
  type Failure,
} from "../domain/query-model.ts";
import {
  ProgressiveReducer,
  summarize,
  type Complete,
  type ProgressiveEvent,
} from "../../protocol/progressive.ts";
import { validateEnrichment, type EnrichmentResponse } from "../../protocol/enrichment.ts";
import type { Lease } from "./ports.ts";
import type { CallContext, RuntimeQuery, LoaderResult } from "./generic-contracts.ts";
import type {
  GenericQueryEngine,
  ExecutionInput,
  ExecutionHandle,
  EnrichmentHandle,
  LogicalOutcome,
  CleanupReport,
} from "./generic-engine.ts";
import { AdmissionError, type MemoryReservation } from "./admission.ts";
import { GroupScheduler } from "./group-scheduler.ts";
import { executionMemoryAllowance, preparationMemoryAllowance } from "./memory-plan.ts";
import { preparationStructure } from "../domain/json-structure.ts";
import { BoundedEventChannel, type EventReservation } from "./bounded-event-channel.ts";
import {
  boundary,
  callContext,
  CancellationFailure,
  deferred,
  errorOf,
  TaskFailure,
  untilAborted,
} from "./task-boundary.ts";
import { QueryRejection } from "./query-rejection.ts";
import type { ObservedSettlement, SourceObservation } from "./source-facade.ts";
import { observeTrace, type ExecutionTrace } from "./execution-tracing.ts";
import type { ErrorReport } from "./error-report.ts";

const envelopeSchema = z.strictObject({
  protocolVersion: z.literal(1),
  query: z.string().min(1).max(128),
  input: z.unknown(),
  defer: z.array(z.string().min(1).max(32)).max(4).optional(),
});
const identitySchema = z.strictObject({
  tenantId: z.string().min(1).max(128),
  principalId: z.string().min(1).max(128).nullable(),
  authScopeVersion: z.string().min(1).max(128),
  context: z.unknown(),
});
const enrichmentEnvelopeSchema = envelopeSchema.extend({
  ids: z.array(z.string()).min(1).max(50),
  defer: z.array(z.string().min(1).max(32)).min(1).max(4),
});
export class ExecutionOwner {
  #controller = new AbortController();
  #channel: BoundedEventChannel<ProgressiveEvent>;
  #finished = deferred<LogicalOutcome>();
  #cleanup = deferred<CleanupReport>();
  #transport = deferred<undefined>();
  #closed = false;
  #preparation: Lease | undefined;
  #execution: Lease | undefined;
  #memory: MemoryReservation | undefined;
  #scope: Lease | undefined;
  #started: number | null = null;
  #initial = false;
  #rootElapsed: number | null = null;
  #requestedGroups = 0;
  #query: RuntimeQuery | undefined;
  #physical: SourceObservation[] = [];
  #settlements = new Map<string, ObservedSettlement>();
  #terminalFailure: (() => void) | undefined;
  #work: Promise<unknown>[] = [];
  #cleanupStarted = false;
  #released = false;
  #createdAt: number;
  #cancelledAt: number | null = null;
  #cleanupAt: number | null = null;
  #encodedBytes = 0;
  #rootRows = 0;
  #preparationObserved = false;
  #trace: ExecutionTrace | undefined;
  #stage: ErrorReport["stage"] = "request";
  readonly handle: ExecutionHandle;
  readonly enrichmentHandle: EnrichmentHandle;
  readonly enrichment: boolean;
  #result = deferred<{ readonly value: EnrichmentResponse } | { readonly error: Error }>();
  private readonly quarantine: () => () => void;
  private readonly retire: () => void;
  private readonly input: ExecutionInput;
  private readonly engine: GenericQueryEngine;
  constructor(
    engine: GenericQueryEngine,
    input: ExecutionInput,
    retire: () => void,
    quarantine: () => () => void,
    enrichment: boolean,
  ) {
    this.engine = engine;
    this.#createdAt = engine.options.clock.now();
    this.enrichment = enrichment;
    this.#channel = new BoundedEventChannel(
      {
        encode: (event) => {
          const encoded = engine.options.encoder.encode(event);
          this.#encodedBytes = encoded.byteLength;
          return encoded;
        },
      },
      engine.options.clock,
      referenceLimits,
      () => this.cancel("consumer_closed"),
    );
    this.input = input;
    this.retire = retire;
    this.quarantine = quarantine;
    this.handle = Object.freeze({
      events: this.#channel,
      finished: this.#finished.promise,
      cleanupDone: this.#cleanup.promise,
      cancel: this.cancel.bind(this),
      transportClosed: this.transportClosed.bind(this),
    });
    const result = this.#result.promise.then((outcome) => {
      if ("error" in outcome) {
        throw outcome.error;
      }
      return outcome.value;
    });
    void result.catch(() => undefined);
    this.enrichmentHandle = Object.freeze({
      result,
      finished: this.#finished.promise,
      cleanupDone: this.#cleanup.promise,
      cancel: this.cancel.bind(this),
      transportClosed: this.transportClosed.bind(this),
    });
  }
  start(): void {
    void this.#run();
  }
  cancel(reason: Parameters<ExecutionHandle["cancel"]>[0]): void {
    if (!this.#controller.signal.aborted) {
      this.#cancelledAt = this.engine.options.clock.now();
    }
    this.#controller.abort(
      reason === "deadline"
        ? new TaskFailure("DEADLINE_EXCEEDED")
        : reason === "server_shutdown"
          ? new TaskFailure("SERVER_SHUTDOWN")
          : new CancellationFailure(
              reason === "write_failed" || reason === "internal_error" ? reason : "client_closed",
            ),
    );
  }
  transportClosed(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    if (!this.#cleanupStarted) {
      this.cancel("client_disconnected");
    }
    this.#channel.discard();
    this.#transport.resolve(undefined);
  }
  #phase(
    phase: TelemetryPhase["phase"],
    kind: TelemetryPhase["kind"],
    started: number,
    result: Pick<TelemetryPhase, "outcome" | "reason">,
    amount = 0,
  ): void {
    if (phase === "preparation") {
      this.#preparationObserved = true;
    }
    this.engine.phase({
      requestId: this.input.requestId,
      operationId: null,
      phase,
      kind,
      elapsedMs: this.engine.options.clock.now() - started,
      amount,
      ...result,
    });
  }
  async #timed<T>(
    phase: TelemetryPhase["phase"],
    kind: TelemetryPhase["kind"],
    work: () => Promise<T>,
  ): Promise<T> {
    const started = phase === "preparation" ? this.#createdAt : this.engine.options.clock.now();
    try {
      const value = await work();
      this.#phase(phase, kind, started, { outcome: "success", reason: "none" });
      return value;
    } catch (error) {
      this.#phase(phase, kind, started, telemetryFailure(error));
      throw error;
    }
  }
  #report(error: unknown, stage: ErrorReport["stage"], group: string | null): void {
    this.engine.report({
      error,
      requestId: this.input.requestId,
      query: this.#query?.id ?? null,
      stage,
      group,
    });
  }
  #cells(items: readonly { readonly result: LoaderResult<unknown> }[]): void {
    const counts = new Map<
      string,
      { outcome: TelemetryPhase["outcome"]; reason: TelemetryPhase["reason"]; amount: number }
    >();
    for (const { result } of items) {
      let reason: TelemetryPhase["reason"] = "none";
      if (result.status === "skipped" || result.status === "unavailable") {
        reason = result.reason;
      }
      if (result.status === "error") {
        reason = telemetryFailure(new TaskFailure(result.code)).reason;
      }
      const key = `${result.status}:${reason}`;
      const previous = counts.get(key);
      counts.set(key, { outcome: result.status, reason, amount: (previous?.amount ?? 0) + 1 });
    }
    for (const record of counts.values()) {
      this.#phase("cell_outcome", "group", this.engine.options.clock.now(), record, record.amount);
    }
    const incomplete = [...counts.values()].find(
      (record) => record.outcome === "error" || record.outcome === "skipped",
    );
    this.#phase(
      "group_outcome",
      "group",
      this.engine.options.clock.now(),
      { outcome: incomplete ? "failed" : "success", reason: incomplete?.reason ?? "none" },
      1,
    );
  }
  #published(event: ProgressiveEvent, started: number): void {
    this.#phase(
      "publication",
      "request",
      started,
      { outcome: "accepted", reason: "none" },
      this.#encodedBytes,
    );
    if (event.type === "initial") {
      this.#rootRows = event.page.items.length;
      this.#phase("initial_enqueue", "root", this.#createdAt, {
        outcome: "accepted",
        reason: "none",
      });
    }
    if (event.type === "patch") {
      this.#cells(event.items);
    }
    if (event.type === "complete") {
      for (const group of event.pendingResolution) {
        this.#cells(Array.from({ length: this.#rootRows }, () => ({ result: group.result })));
      }
    }
  }
  #observe = (observation: SourceObservation) => {
    this.#physical.push(observation);
    void observation.settlement.then((report) => {
      this.#settlements.set(observation.operation, report);
    });
  };
  #trackCall = (promise: Promise<unknown>): void => {
    void this.#track(promise);
  };
  /** Also tells the scheduler that the group has asked its source for a place. */
  #trackCallOf(called: () => void): (promise: Promise<unknown>) => void {
    return (promise) => {
      called();
      this.#trackCall(promise);
    };
  }
  /** Whether the source of a group has a place left after those that running groups will take. */
  #sourceHasRoom(
    query: RuntimeQuery,
    tenantId: string,
    name: string,
    uncalled: ReadonlySet<string>,
  ): boolean {
    const source = query.groups[name]?.source;
    if (source === undefined) {
      return false;
    }
    const expected = [...uncalled].filter((other) => query.groups[other]?.source === source);
    return this.engine.sources.optionalRoom(source, tenantId) > expected.length;
  }
  #track<T>(promise: Promise<T>): Promise<T> {
    this.#work.push(
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return promise;
  }
  #context(
    kind: CallContext["kind"],
    tenantId: string,
    deadlineAtMs: number,
    signal: AbortSignal,
    suffix: string,
  ): CallContext {
    const context = callContext({
      kind,
      tenantId,
      requestId: this.input.requestId,
      operationId: `${this.input.requestId}:${suffix}`,
      deadlineAtMs,
      signal,
      clock: this.engine.options.clock,
    });
    if (kind !== "identity" && kind !== "authorization") {
      return context;
    }
    return Object.freeze({
      ...context,
      throwIfExpired: () => {
        if (signal.aborted) {
          context.throwIfExpired();
        }
        if (context.clock.now() >= deadlineAtMs) {
          throw new TaskFailure("PREPARATION_TIMEOUT");
        }
      },
    });
  }
  async #settleWork(): Promise<ObservedSettlement[]> {
    // A queued call can acquire a physical observation while we wait for its logical owner.
    await Promise.allSettled(this.#work);
    return await Promise.all(this.#physical.map((item) => item.settlement));
  }
  async #prepareRequest(preparationContext: CallContext) {
    const { identity, registry } = this.engine.options;
    preparationContext.throwIfExpired();
    const raw = await this.#timed("preparation_envelope", "request", () =>
      untilAborted(
        this.#track(this.input.readRequest(preparationContext)),
        preparationContext.signal,
      ),
    );
    let requestBytes: number;
    try {
      requestBytes = plainBytes(raw, preparationStructure);
    } catch {
      // §6.2: depth, node, key and property limits of the decoded body are request errors.
      throw new QueryRejection("INVALID_REQUEST");
    }
    if (requestBytes > 16384) {
      throw new TaskFailure("REQUEST_TOO_LARGE");
    }
    if (
      raw &&
      typeof raw === "object" &&
      Object.hasOwn(raw, "protocolVersion") &&
      Reflect.get(raw, "protocolVersion") !== 1
    ) {
      throw new QueryRejection("UNSUPPORTED_PROTOCOL");
    }
    const parsed = (this.enrichment ? enrichmentEnvelopeSchema : envelopeSchema).safeParse(raw);
    if (!parsed.success) {
      throw new QueryRejection("INVALID_REQUEST");
    }
    if (
      !this.#memory?.transfer(
        preparationMemoryAllowance(
          this.engine.limits.materializationOverheadFactor,
          "authorization",
        ),
      )
    ) {
      throw new AdmissionError("OVERLOADED");
    }
    const request = parsed.data;
    const ids = this.enrichment ? enrichmentEnvelopeSchema.parse(request).ids : undefined;
    const query = registry.get(request.query);
    if (!query.root && !this.enrichment) {
      throw new QueryRejection("QUERY_NOT_FOUND");
    }
    try {
      snapshot(query.contract.input, request.input, 16384);
    } catch {
      throw new QueryRejection("INVALID_REQUEST");
    }
    this.#query = query;
    this.#channel.configure(query.contract.limits);
    const names = request.defer ?? [];
    this.#requestedGroups = names.length;
    if (
      new Set(names).size !== names.length ||
      names.some((name) => !Object.hasOwn(query.groups, name))
    ) {
      throw new TaskFailure("INVALID_GROUPS");
    }
    const provisional = Object.freeze({
      tenantId: "preparation",
      principalId: null,
      authScopeVersion: "unresolved",
      context: null,
    });
    const identityContext = this.engine.sources.context(
      preparationContext,
      provisional,
      null,
      identity.sources,
      identity.maxBusinessCalls,
      this.#observe,
      this.#trace,
      this.#trackCall,
    );
    let verified: z.infer<typeof identitySchema>;

    this.#stage = "identity";
    try {
      verified = await this.#timed("preparation_identity", "request", async () => {
        const evidence = this.input.readIdentity
          ? await untilAborted(
              this.#track(this.input.readIdentity(preparationContext)),
              preparationContext.signal,
            )
          : null;

        if (plainBytes(evidence, preparationStructure) > 8192) {
          throw new TaskFailure("IDENTITY_EVIDENCE_LIMIT");
        }

        const resolved = await untilAborted(
          this.#track(identity.resolve(identityContext, evidence, query.id)),
          preparationContext.signal,
        );

        try {
          return snapshot(identitySchema, resolved, 8192, preparationStructure);
        } catch (cause) {
          throw new QueryRejection("INVALID_IDENTITY_RESULT", { cause });
        }
      });
    } finally {
      this.engine.sources.close(identityContext);
    }
    // §10.2: the place is taken before any further call and held until this execution is released.
    this.#scope = this.engine.scopes.acquire(verified);
    if (!this.#scope) {
      throw new TaskFailure("RATE_LIMITED");
    }
    const authContext = this.engine.sources.context(
      this.#context(
        "authorization",
        verified.tenantId,
        preparationContext.deadlineAtMs,
        preparationContext.signal,
        "authorization",
      ),
      verified,
      null,
      query.authorizationSources,
      query.authorizationMaxBusinessCalls,
      this.#observe,
      this.#trace,
      this.#trackCall,
    );
    let prepared;
    this.#stage = "authorization";
    try {
      prepared = await untilAborted(
        this.#track(query.prepare(request.input, names, verified, authContext, ids)),
        preparationContext.signal,
      );
    } finally {
      this.engine.sources.close(authContext);
    }
    this.#stage = "engine";
    // Both scopes are closed. A host decision can win a race with a dispatched call.
    preparationContext.throwIfExpired();
    const reports = await untilAborted(this.#settleWork(), preparationContext.signal);
    preparationContext.throwIfExpired();
    if (reports.some((report) => report.state === "debt")) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    return { query, ids, names, verified, prepared };
  }
  /** §10.2: a queued preparation that outlives its admission timeout is 503 OVERLOADED. */
  async #admitPreparation(preparationDeadline: number, preparationSignal: AbortSignal) {
    const timeout = this.engine.limits.preparationAdmissionTimeoutMs;
    const admissionDeadline =
      timeout === undefined
        ? preparationDeadline
        : Math.min(preparationDeadline, this.engine.options.clock.now() + timeout);
    try {
      return await this.engine.preparations.acquire({
        tenant: "preparation",
        root: true,
        deadline: admissionDeadline,
        signal: preparationSignal,
      });
    } catch (error) {
      if (
        error instanceof AdmissionError &&
        error.code === "DEADLINE_EXCEEDED" &&
        admissionDeadline < preparationDeadline
      ) {
        throw new AdmissionError("OVERLOADED");
      }
      throw error;
    }
  }
  /**
   * §10.2: an execution-admission wait that outlives the admission timeout is 503 OVERLOADED.
   * §9.3: the preparation deadline reached during that wait stays 504 PREPARATION_TIMEOUT.
   */
  async #admitExecution(
    tenant: string,
    admissionDeadline: number,
    preparationDeadline: number,
    preparationSignal: AbortSignal,
  ) {
    try {
      return await this.engine.executions.acquire({
        tenant,
        root: true,
        deadline: Math.min(admissionDeadline, preparationDeadline),
        signal: preparationSignal,
      });
    } catch (error) {
      if (!(error instanceof AdmissionError)) {
        throw error;
      }
      const reason: unknown = preparationSignal.reason;
      const preparationExpired =
        (reason instanceof TaskFailure && reason.code === "PREPARATION_TIMEOUT") ||
        (!preparationSignal.aborted && this.engine.options.clock.now() >= preparationDeadline);
      if (
        (error.code === "CANCELLED" || error.code === "DEADLINE_EXCEEDED") &&
        preparationExpired
      ) {
        throw new TaskFailure("PREPARATION_TIMEOUT");
      }
      if (error.code === "DEADLINE_EXCEEDED") {
        throw new AdmissionError("OVERLOADED");
      }
      throw error;
    }
  }
  async #run(): Promise<void> {
    const { clock } = this.engine.options;
    const signal = this.#controller.signal;
    const parentAbort = () => this.cancel("client_disconnected");
    if (this.input.signal?.aborted) {
      parentAbort();
    } else {
      this.input.signal?.addEventListener("abort", parentAbort, { once: true });
    }
    const preparationDeadline = clock.now() + this.engine.limits.preparationTimeoutMs;
    const preparation = boundary(clock, preparationDeadline, signal, "PREPARATION_TIMEOUT");
    let logical: LogicalOutcome["status"] = "preinitial_failed";
    try {
      const tracing = this.engine.options.tracing;
      if (tracing) {
        const mode = this.enrichment
          ? "enrichment"
          : this.input.deliveryMode === "aggregate"
            ? "aggregate"
            : "stream";
        this.#trace = observeTrace(() => tracing.start(mode));
      }
      if (!this.engine.ready) {
        throw new AdmissionError("DRAINING");
      }
      this.#preparation = await this.#timed("preparation_admission", "request", () =>
        this.#admitPreparation(preparationDeadline, preparation.signal),
      );
      this.#memory = this.engine.memory.reserve(
        preparationMemoryAllowance(this.engine.limits.materializationOverheadFactor, "envelope"),
      );
      if (!this.#memory) {
        throw new AdmissionError("OVERLOADED");
      }
      const preparationContext = this.#context(
        "identity",
        "preparation",
        preparationDeadline,
        preparation.signal,
        "preparation",
      );
      const { query, ids, names, verified, prepared } = await this.#timed(
        "preparation",
        "request",
        () => this.#prepareRequest(preparationContext),
      );
      preparationContext.throwIfExpired();
      this.#started = clock.now();
      const admissionDeadline = this.#started + query.policy.admissionTimeoutMs;
      this.#execution = await this.#timed("execution_admission", "request", () =>
        this.#admitExecution(
          verified.tenantId,
          admissionDeadline,
          preparationDeadline,
          preparation.signal,
        ),
      );
      // Own the grant before checking for cancellation or expiry during the handoff.
      preparationContext.throwIfExpired();
      const requiredBytes = executionMemoryAllowance(
        query.contract.limits,
        prepared.pageSize,
        names.length,
        this.input.deliveryMode === "aggregate",
        this.engine.limits.materializationOverheadFactor,
      );
      if (!this.#memory.transfer(requiredBytes)) {
        throw new AdmissionError("OVERLOADED");
      }
      this.#preparation.release();
      this.#preparation = undefined;
      preparation.dispose();
      const totalDeadline = this.#started + query.policy.maxDurationMs;
      const execution = boundary(clock, totalDeadline, signal, "DEADLINE_EXCEEDED");
      try {
        if (this.enrichment && ids) {
          const response = await this.#runEnrichment(query, prepared, names, ids, execution.signal);
          logical = response.status;
          this.#result.resolve({ value: response });
          this.#channel.close();
          return;
        }
        const { root } = query;
        if (!root) {
          throw new QueryRejection("QUERY_NOT_FOUND");
        }
        const rootDeadline = Math.min(
          this.#started + query.policy.requiredDeadlineMs,
          clock.now() + root.timeoutMs,
        );
        const rootBoundary = boundary(clock, rootDeadline, execution.signal, "DEADLINE_EXCEEDED");
        const rootContext = this.engine.sources.context(
          this.#context("root", verified.tenantId, rootDeadline, rootBoundary.signal, "root"),
          prepared.identity,
          prepared.authorized,
          [root.source],
          1,
          this.#observe,
          this.#trace,
          this.#trackCall,
        );
        let page;
        this.#stage = "root";
        try {
          page = await this.#timed("loader", "root", () =>
            untilAborted(
              this.#track(query.loadRoot(prepared.input, rootContext)),
              rootBoundary.signal,
            ),
          );
          rootContext.throwIfExpired();
        } catch (error) {
          // §9.4: adapters keep seeing DEADLINE_EXCEEDED, the abort code they classify. When the root
          // deadline is earlier than the total deadline and only it has passed, the outcome is the
          // root's own timeout; when both coincide, DEADLINE_EXCEEDED keeps priority.
          if (
            error instanceof TaskFailure &&
            error.code === "DEADLINE_EXCEEDED" &&
            !execution.signal.aborted &&
            clock.now() >= rootDeadline &&
            clock.now() < totalDeadline
          ) {
            throw new TaskFailure("ROOT_TIMEOUT");
          }
          throw error;
        } finally {
          this.engine.sources.close(rootContext);
          rootBoundary.dispose();
        }
        this.#stage = "engine";
        const groups = page.items.length ? names : [];
        const publication = new QueryPublication();
        const reducer = new ProgressiveReducer(query.contract, groups, this.input.requestId);
        const publish = (
          event: ProgressiveEvent,
          terminal = false,
          reservation?: EventReservation,
          deadlineCheck?: () => void,
        ) => {
          const publicationStarted = clock.now();
          this.#channel.publish(
            event,
            terminal,
            () => {
              deadlineCheck?.();
              try {
                reducer.accept(event);
              } catch (error) {
                this.#phase(
                  "protocol_fault",
                  "request",
                  clock.now(),
                  { outcome: "failed", reason: "invalid_result" },
                  1,
                );
                throw error;
              }
            },
            reservation,
          );
          this.#published(event, publicationStarted);
        };
        const meta = () => ({
          protocolVersion: 1 as const,
          requestId: this.input.requestId,
          seq: publication.nextSeq,
        });
        publish(
          { ...meta(), type: "initial", query: query.id, page, pendingGroups: groups },
          false,
          undefined,
          () => {
            if (execution.signal.aborted) {
              throw errorOf(execution.signal);
            }
            const now = clock.now();
            if (now >= totalDeadline) {
              throw new TaskFailure("DEADLINE_EXCEEDED");
            }
            if (now >= rootDeadline) {
              throw new TaskFailure("ROOT_TIMEOUT");
            }
          },
        );
        publication.initial(
          page.items.map((item) => item.id),
          groups,
        );
        this.#initial = true;
        this.#rootElapsed = clock.now() - this.#started;
        this.#terminalFailure = () => {
          const pendingResolution = publication.pending.map((group) => ({
            group,
            result: { status: "error" as const, code: "INTERNAL_ERROR" as const },
          }));
          const cells = reducer.snapshot.patches.flatMap((patch) =>
            patch.items.map((row) => row.result),
          );
          for (const entry of pendingResolution) {
            cells.push(...page.items.map(() => entry.result));
          }
          publish(
            {
              ...meta(),
              type: "complete",
              status: "failed",
              reason: "internal_error",
              pendingResolution,
              summary: summarize(page.items.length, groups.length, cells),
              elapsedMs: clock.now() - (this.#started ?? clock.now()),
            },
            true,
          );
          publication.complete();
          this.#channel.close();
        };
        const pendingFailures = new Map<string, Failure>();
        const deadlines = new Map(
          groups.map((name) => [
            name,
            Math.min(totalDeadline, clock.now() + (query.groups[name]?.timeoutMs ?? 0)),
          ]),
        );
        const patchBytes = patchByteBudget(query.contract.limits, page.items.length);
        const runGroup = async (name: string, called: () => void) => {
          const group = query.groups[name];
          if (!group) {
            throw new TaskFailure("INVALID_GROUPS");
          }
          const deadline = deadlines.get(name) ?? clock.now();
          const task = boundary(clock, deadline, execution.signal, "GROUP_TIMEOUT");
          const context = this.engine.sources.context(
            this.#context("group", verified.tenantId, deadline, task.signal, name),
            prepared.identity,
            prepared.authorized,
            [group.source],
            1,
            this.#observe,
            this.#trace,
            this.#trackCallOf(called),
          );
          let items: readonly { readonly id: string; readonly result: LoaderResult<unknown> }[];
          let reservation: EventReservation | undefined;
          try {
            context.throwIfExpired();
            reservation = await this.#channel.reserve(patchBytes, deadline, task.signal);
            context.throwIfExpired();
            items = await this.#timed("loader", "group", () =>
              untilAborted(
                this.#track(
                  query.loadGroup(
                    name,
                    {
                      mode: "query",
                      input: prepared.input,
                      items: page.items,
                      ids: page.items.map((item) => item.id),
                    },
                    context,
                  ),
                ),
                task.signal,
              ),
            );
            context.throwIfExpired();
          } catch (error) {
            items = page.items.map((item) => ({ id: item.id, result: failureFor(error) }));
            pendingFailures.set(name, failureFor(error));
            this.#report(error, "group", name);
          } finally {
            this.engine.sources.close(context);
          }
          try {
            if (!execution.signal.aborted && reservation) {
              const checkPublication = () => {
                if (execution.signal.aborted) {
                  throw errorOf(execution.signal);
                }
                const now = clock.now();
                if (now >= totalDeadline) {
                  throw new TaskFailure("DEADLINE_EXCEEDED");
                }
                if (now >= deadline || task.signal.aborted) {
                  throw new TaskFailure("GROUP_TIMEOUT");
                }
              };
              try {
                checkPublication();
                publish(
                  { ...meta(), type: "patch", group: name, items },
                  false,
                  reservation,
                  checkPublication,
                );
              } catch (error) {
                if (
                  !(error instanceof TaskFailure) ||
                  (error.code !== "GROUP_TIMEOUT" && error.code !== "DEADLINE_EXCEEDED")
                ) {
                  throw error;
                }
                items = page.items.map((item) => ({ id: item.id, result: failureFor(error) }));
                publish({ ...meta(), type: "patch", group: name, items }, false, reservation);
              }
              publication.patch(
                name,
                items.map((item) => item.id),
              );
            }
          } finally {
            task.dispose();
            reservation?.release();
          }
        };
        // Every deadline already runs, so the start order decides whether a short group gets its turn.
        const scheduler = new GroupScheduler({
          order: query.startOrder(groups),
          policy: query.policy,
          hasRoom: (name, uncalled) =>
            this.#channel.hasRoom(patchBytes) &&
            this.#sourceHasRoom(query, verified.tenantId, name, uncalled),
          stopped: () => execution.signal.aborted,
          run: runGroup,
        });
        this.#channel.onTaken(() => scheduler.check());
        await scheduler.start();
        if (
          signal.aborted &&
          !(signal.reason instanceof TaskFailure && signal.reason.code === "SERVER_SHUTDOWN")
        ) {
          throw new TaskFailure("CANCELLED");
        }
        const pendingResolution = publication.pending.map((group) => ({
          group,
          result: pendingFailures.get(group) ?? failureFor(execution.signal.reason),
        }));
        const cells = reducer.snapshot.patches.flatMap((patch) =>
          patch.items.map((row) => row.result),
        );
        for (const resolution of pendingResolution) {
          cells.push(...page.items.map(() => resolution.result));
        }
        const summary = summarize(page.items.length, groups.length, cells);
        const status = summary.error + summary.skipped ? "partial" : "full";
        const complete: Complete = {
          ...meta(),
          type: "complete",
          status,
          reason: execution.signal.aborted
            ? signal.aborted
              ? "server_shutdown"
              : "deadline"
            : "finished",
          pendingResolution,
          summary,
          elapsedMs: clock.now() - this.#started,
        };
        publish(complete, true);
        publication.complete();
        this.#terminalFailure = undefined;
        logical = status;
        this.#channel.close();
      } finally {
        execution.dispose();
      }
    } catch (error) {
      if (!this.#preparationObserved) {
        this.#phase("preparation", "request", this.#createdAt, telemetryFailure(error));
      }
      this.#report(error, this.#stage, null);
      this.#result.resolve({
        error: error instanceof Error ? error : new TaskFailure("INTERNAL_ERROR"),
      });
      logical = signal.aborted ? "cancelled" : this.#initial ? "failed" : "preinitial_failed";
      this.#controller.abort(error instanceof Error ? error : new TaskFailure("INTERNAL_ERROR"));
      if (this.#initial && logical === "failed" && this.#terminalFailure) {
        try {
          this.#terminalFailure();
        } catch {
          this.#channel.close(error);
        }
      } else {
        this.#channel.close(error);
      }
    } finally {
      preparation.dispose();
      this.input.signal?.removeEventListener("abort", parentAbort);
      this.#cleanupStarted = true;
      this.#finished.resolve(
        Object.freeze({
          requestId: this.input.requestId,
          status: logical,
          initialAccepted: this.#initial,
          executionElapsedMs: this.#started === null ? null : clock.now() - this.#started,
          rootElapsedMs: this.#rootElapsed,
          requestedGroups: this.#requestedGroups,
        }),
      );
      try {
        this.engine.options.telemetry.emit({
          name: "execution_terminal",
          value: 1,
          labels: { query: this.#query?.id ?? "unregistered", status: logical },
        });
      } catch {
        /* Telemetry cannot abandon owned resources. */
      }
      await this.#clean(logical);
    }
  }
  async #runEnrichment(
    query: RuntimeQuery,
    prepared: Awaited<ReturnType<RuntimeQuery["prepare"]>>,
    names: readonly string[],
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<EnrichmentResponse> {
    const clock = this.engine.options.clock;
    const started = this.#started ?? clock.now();
    const results = new Map<
      string,
      readonly { readonly id: string; readonly result: LoaderResult<unknown> }[]
    >();
    const deadlines = new Map(
      names.map((name) => [
        name,
        Math.min(
          started + query.policy.maxDurationMs,
          clock.now() + (query.groups[name]?.timeoutMs ?? 0),
        ),
      ]),
    );
    const { tenantId } = prepared.identity;
    const runGroup = async (name: string, called: () => void) => {
      const group = query.groups[name];
      if (!group) {
        throw new TaskFailure("INVALID_GROUPS");
      }
      const deadline = deadlines.get(name) ?? clock.now();
      const task = boundary(clock, deadline, signal, "GROUP_TIMEOUT");
      const context = this.engine.sources.context(
        this.#context("group", tenantId, deadline, task.signal, name),
        prepared.identity,
        prepared.authorized,
        [group.source],
        1,
        this.#observe,
        this.#trace,
        this.#trackCallOf(called),
      );
      try {
        context.throwIfExpired();
        const items = await this.#timed("loader", "group", () =>
          untilAborted(
            this.#track(
              query.loadGroup(name, { mode: "enrichment", input: prepared.input, ids }, context),
            ),
            task.signal,
          ),
        );
        context.throwIfExpired();
        results.set(name, items);
      } catch (error) {
        results.set(
          name,
          ids.map((id) => ({ id, result: failureFor(error) })),
        );
        this.#report(error, "group", name);
      } finally {
        this.engine.sources.close(context);
        task.dispose();
      }
    };
    await new GroupScheduler({
      order: query.startOrder(names),
      policy: query.policy,
      hasRoom: (name, uncalled) => this.#sourceHasRoom(query, tenantId, name, uncalled),
      // A cancelled request still resolves each of its groups.
      stopped: () => false,
      run: runGroup,
    }).start();
    if (this.#controller.signal.aborted) {
      throw new TaskFailure("CANCELLED");
    }
    const groups = names.map((name) => ({
      group: name,
      items:
        results.get(name) ??
        ids.map((id) => ({ id, result: failureFor(new TaskFailure("GROUP_TIMEOUT")) })),
    }));
    const summary = summarize(
      ids.length,
      names.length,
      groups.flatMap((group) => group.items.map((row) => row.result)),
    );
    const response = validateEnrichment(
      query.contract,
      {
        protocolVersion: 1,
        requestId: this.input.requestId,
        query: query.id,
        status: summary.error + summary.skipped ? "partial" : "full",
        groups,
        summary,
        elapsedMs: clock.now() - started,
      },
      names,
      ids,
      this.input.requestId,
    );
    for (const group of response.groups) {
      this.#cells(group.items);
    }
    return response;
  }
  async #clean(logical: LogicalOutcome["status"]): Promise<void> {
    const clock = this.engine.options.clock;
    this.#cleanupAt = clock.now();
    const allOwnership = Promise.all([this.#settleWork(), this.#transport.promise]);
    const timeout = boundary(
      clock,
      clock.now() + (this.#query?.policy.cleanupGraceMs ?? 1000),
      new AbortController().signal,
      "CLEANUP_TIMEOUT",
    );
    let unquarantine: (() => void) | undefined;
    try {
      const values = await untilAborted(allOwnership, timeout.signal);
      if (values[0].some(holdsExecution)) {
        unquarantine = this.quarantine();
      } else {
        this.#release();
      }
    } catch {
      unquarantine = this.quarantine();
    } finally {
      timeout.dispose();
    }
    const reports = [...this.#settlements.values()];
    let cleanupReason: TelemetryPhase["reason"] = "none";
    if (!this.#released) {
      cleanupReason = this.#closed ? "physical_debt" : "transport_missing";
    }
    const cleanupOutcome = {
      outcome: this.#released ? ("released" as const) : ("quarantined" as const),
      reason: cleanupReason,
    };
    this.#phase("cleanup", "cleanup", this.#cleanupAt, cleanupOutcome);
    if (this.#cancelledAt !== null) {
      this.#phase("cancellation_cleanup", "cleanup", this.#cancelledAt, cleanupOutcome);
    }
    const trace = this.#trace;
    this.#trace = undefined;
    if (trace) {
      observeTrace(() =>
        trace.end(this.#query?.id ?? "unregistered", logical, cleanupOutcome.outcome),
      );
    }
    this.#cleanup.resolve(
      Object.freeze({
        requestId: this.input.requestId,
        disposition: this.#released ? "released" : "quarantined",
        cancellationDebt:
          reports.filter((report) => report.state === "debt").length +
          this.#physical.length -
          this.#settlements.size,
        unknownRemoteOutcomes: reports.reduce(
          (sum, report) => sum + report.unknownRemoteOutcomes,
          0,
        ),
        transportAcknowledged: this.#closed,
      }),
    );
    if (!this.#released) {
      void allOwnership.then(
        ([settlements]) => {
          if (!settlements.some(holdsExecution)) {
            this.#release();
            this.#phase("late_cleanup", "cleanup", this.#cleanupAt ?? clock.now(), {
              outcome: "released",
              reason: "none",
            });
            unquarantine?.();
          }
        },
        () => {
          /* Authority retains uncertain source ownership. */
        },
      );
    }
  }
  #release(): void {
    if (this.#released) {
      return;
    }
    this.#released = true;
    this.#preparation?.release();
    this.#execution?.release();
    this.#memory?.release();
    this.#scope?.release();
    this.retire();
  }
}
/** A contained debt already belongs to its closed source alone (§10.6). */
function holdsExecution(report: ObservedSettlement): boolean {
  return report.state === "debt" && report.contained !== true;
}
function failureFor(error: unknown): Failure {
  if (error instanceof AuthorityError && error.code === "OVERLOADED") {
    return { status: "skipped", reason: "overloaded" };
  }
  if (
    error instanceof AdmissionError &&
    (error.code === "OVERLOADED" || error.code === "DRAINING")
  ) {
    return { status: "skipped", reason: "overloaded" };
  }
  if (error instanceof TaskFailure && error.code === "FEATURE_DISABLED") {
    return { status: "skipped", reason: "feature_disabled" };
  }
  if (
    error instanceof TaskFailure &&
    (error.code === "CIRCUIT_OPEN" || error.code === "SOURCE_CLOSED")
  ) {
    return { status: "skipped", reason: "circuit_open" };
  }
  const code = error instanceof TaskFailure ? error.code : "INVALID_RESULT";
  return {
    status: "error",
    code:
      code === "GROUP_TIMEOUT" ||
      code === "DEADLINE_EXCEEDED" ||
      code === "UPSTREAM_TIMEOUT" ||
      code === "SERVER_SHUTDOWN" ||
      code === "UPSTREAM_ERROR" ||
      code === "RESPONSE_LIMIT" ||
      code === "INTERNAL_ERROR"
        ? code
        : "INVALID_RESULT",
  };
}
