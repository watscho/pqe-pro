import { Agent } from "node:https";
import * as z from "zod";
import type {
  CallContext,
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { boundary, deferred, TaskFailure } from "../../application/task-boundary.ts";
import { defaultPreparationCapacity, FairAdmission } from "../../application/admission.ts";
import {
  maxServiceCallMs,
  sourcePolicyShape,
  withSourceDefaults,
  type SourceHost,
  type WithDefaults,
} from "../../application/source-settings.ts";
import { boundedHttps, isHttpsNotDispatchedFailure } from "./bounded-https.ts";
import { providerOperationId } from "./operation-identity.ts";
import type { Clock } from "../../application/ports.ts";
import { plainBytes } from "../../domain/query-model.ts";
const common = {
  id: z.string().min(1).max(128),
  generation: z.uuid(),
  endpoint: z.url(),
  ca: z.string().min(64).max(32768),
  servername: z.string().min(1).max(253).optional(),
  token: z.string().min(32).max(256),
  capacity: z.number().int().min(1).max(32),
  rootReserve: z.number().int().min(0).max(31),
  /** "source" keeps an unproven settlement from closing the engine; optional groups only. */
  failureScope: z.enum(["engine", "source"]).optional(),
  /** Concurrent identity/authorization leases; defaults to `max(1, capacity - rootReserve)`. */
  preparationCapacity: z.number().int().min(1).max(32).optional(),
  /** Leases one tenant may hold; defaults to `capacity`. The reserve and queue scale with it. */
  tenantCapacity: z.number().int().min(1).max(32).optional(),
  maxQueuedTasks: z.number().int().nonnegative().max(128),
  maxBodyBytes: z.number().int().min(128).max(65536),
  ...sourcePolicyShape,
};
export const httpSourceConfigSchema = z
  .discriminatedUnion("capacityScope", [
    z.strictObject({
      ...common,
      capacityScope: z.literal("local_io"),
      maxDurationMs: z.number().int().min(1).max(maxServiceCallMs),
    }),
    z.strictObject({
      ...common,
      capacityScope: z.literal("local_and_remote"),
      // The provider contract bounds its operations the same way.
      maxDurationMs: z.number().int().min(1).max(1500),
      providerId: z.uuid(),
      conformanceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
      remoteDurationMs: z.number().int().min(1).max(1500),
      guardMs: z.number().int().min(1).max(500),
    }),
  ])
  .superRefine((config, issue) => {
    for (const field of ["preparationCapacity", "tenantCapacity"] as const) {
      if ((config[field] ?? 0) > config.capacity) {
        issue.addIssue({ code: "custom", path: [field], message: "exceeds capacity" });
      }
    }
  });
export type HttpSourceConfig = z.infer<typeof httpSourceConfigSchema>;
/**
 * `capacityScope` defaults to `local_io`. `generation` comes from the host of `createPqe`; next to a
 * plain clock it is required.
 */
export type HttpSourceOptions =
  | WithDefaults<HttpSourceConfig, "generation" | "maxBodyBytes">
  | WithDefaults<
      Extract<HttpSourceConfig, { capacityScope: "local_io" }>,
      "generation" | "maxBodyBytes" | "capacityScope"
    >;
const receipt = z.strictObject({
  providerId: z.uuid(),
  operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  revision: z.number().int().positive(),
});
/** Provider status as the worker accepts it; exported for its schema tests. */
export const statusSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("settled"),
    receipt,
    outcome: z.enum(["ready", "cancelled", "rejected"]),
    value: z.unknown(),
  }),
  z.strictObject({
    state: z.enum(["running", "unknown"]),
    operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
]);
export class HttpSource implements SourceAdapter {
  readonly kind = "http";
  readonly cancellation = "local_abort";
  readonly maxBatchSize = 50;
  readonly id: string;
  readonly capacity: number;
  readonly rootReserve: number;
  readonly failureScope: "engine" | "source";
  readonly preparationCapacity: number;
  readonly tenantCapacity: number;
  readonly maxQueuedTasks: number;
  readonly maxDurationMs: number;
  readonly optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
  readonly capacityScope: "local_io" | "local_and_remote";
  readonly remoteSettlement?: {
    readonly verified: true;
    readonly maxDurationMs: number;
    readonly guardMs: number;
  };
  #config: HttpSourceConfig;
  #codec: { encode(value: unknown): unknown; decode(value: unknown): unknown };
  #business: Agent;
  #cancel: Agent;
  #probe: Agent;
  #probes: FairAdmission;
  #clock: Clock;
  #active = 0;
  #businessRequests = 0;
  #debt = 0;
  #closing = false;
  #verified = false;
  constructor(
    raw: HttpSourceOptions,
    host: Clock | Pick<SourceHost, "clock" | "generation">,
    codec: { encode(value: unknown): unknown; decode(value: unknown): unknown } = {
      encode: (value) => value,
      decode: (value) => value,
    },
  ) {
    this.#codec = Object.freeze({
      encode: codec.encode.bind(codec),
      decode: codec.decode.bind(codec),
    });
    const { clock, generation } = "clock" in host ? host : { clock: host, generation: undefined };
    const config = httpSourceConfigSchema.parse(
      withSourceDefaults(raw, {
        capacity: 8,
        capacityScope: "local_io",
        maxBodyBytes: 65536,
        ...(generation === undefined ? {} : { generation }),
      }),
    );
    const endpoint = new URL(config.endpoint);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.search ||
      config.rootReserve >= config.capacity
    ) {
      throw new Error("INVALID_HTTP_ENDPOINT_OR_RESERVE");
    }
    this.#config = Object.freeze(config);
    this.#clock = clock;
    this.id = config.id;
    this.capacity = config.capacity;
    this.rootReserve = config.rootReserve;
    this.failureScope = config.failureScope ?? "engine";
    this.preparationCapacity =
      config.preparationCapacity ?? defaultPreparationCapacity(config.capacity, config.rootReserve);
    this.tenantCapacity = config.tenantCapacity ?? config.capacity;
    this.maxQueuedTasks = config.maxQueuedTasks;
    this.maxDurationMs = config.maxDurationMs;
    this.optionalAdmission = config.optionalAdmission ?? "queue";
    if (config.breaker) {
      this.breaker = config.breaker;
    }
    this.capacityScope = config.capacityScope;
    if (config.capacityScope === "local_and_remote") {
      this.remoteSettlement = Object.freeze({
        verified: true,
        maxDurationMs: config.remoteDurationMs,
        guardMs: config.guardMs,
      });
    }
    this.#business = new Agent({
      keepAlive: true,
      maxSockets: config.capacity,
      maxFreeSockets: config.capacity,
      maxTotalSockets: config.capacity,
    });
    this.#cancel = new Agent({
      keepAlive: true,
      maxSockets: config.capacity,
      maxFreeSockets: config.capacity,
      maxTotalSockets: config.capacity,
    });
    this.#probe = new Agent({
      keepAlive: true,
      maxSockets: 1,
      maxFreeSockets: 1,
      maxTotalSockets: 1,
    });
    this.#probes = new FairAdmission(1, config.capacity, 0, clock);
  }
  intentIdentity(context: CallContext): Readonly<Record<string, string | number>> {
    const config = this.#config;
    const operationId = providerOperationId(config.generation, context.operationId);
    return Object.freeze({
      capacityScope: config.capacityScope,
      ...(config.capacityScope === "local_and_remote" ? { providerId: config.providerId } : {}),
      operationId,
      generation: config.generation,
    });
  }
  start(input: unknown, context: SourceContext): SourceOperation {
    if (!this.#verified || this.#closing || this.#debt || this.#active >= this.capacity) {
      throw new TaskFailure("OVERLOADED");
    }
    // The server builds this input: an oversized one is a definition defect, never client load.
    if (plainBytes(input) > 16384) {
      throw new TaskFailure("INTERNAL_ERROR");
    }
    context.throwIfExpired();
    input = this.#codec.encode(input);
    if (plainBytes(input) > 15360) {
      throw new TaskFailure("INTERNAL_ERROR");
    }
    this.#active++;
    const controller = new AbortController();
    const settlement = deferred<SourceSettlement>();
    const cancel = () => controller.abort(new TaskFailure("CANCELLED"));
    const abort = () => cancel();
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) {
      cancel();
    }
    const physical: { report: SourceSettlement } = {
      report: { state: "settled", unknownRemoteOutcomes: 0 },
    };
    const response = this.#run(input, context, controller.signal, physical).finally(() => {
      context.signal.removeEventListener("abort", abort);
      this.#active--;
      // Observers can close the source or borrow its slot as soon as settlement is visible.
      if (physical.report.state === "debt") {
        this.#debt++;
      }
      settlement.resolve(physical.report);
    });
    const result = response.then((value) => this.#codec.decode(value));
    return { result, settled: settlement.promise, cancel };
  }
  async #run(
    input: unknown,
    context: SourceContext,
    signal: AbortSignal,
    physical: { report: SourceSettlement },
  ): Promise<unknown> {
    const config = this.#config;
    const started = this.#clock.now();
    const operationId = providerOperationId(config.generation, context.operationId);
    let businessCall: Promise<unknown> | undefined;
    let counted = false;
    let remoteProven = false;
    let result: unknown;
    const markDispatched = () => {
      if (!counted) {
        counted = true;
        this.#businessRequests++;
      }
    };
    const url = (path: string) =>
      new URL(
        config.capacityScope === "local_io"
          ? config.endpoint
          : `${config.endpoint.replace(/\/$/u, "")}/v1/operations/${operationId}${path}`,
      );
    const call = (
      target: URL,
      method: "GET" | "POST",
      input: unknown,
      agent: Agent,
      callSignal: AbortSignal,
      deadline: number,
      onDispatchAttempt?: () => void,
    ) =>
      boundedHttps({
        url: target,
        ca: config.ca,
        ...(config.servername ? { servername: config.servername } : {}),
        token: config.token,
        method,
        ...(input === undefined ? {} : { input }),
        ...(onDispatchAttempt ? { onDispatchAttempt } : {}),
        maxBytes: config.maxBodyBytes,
        signal: callSignal,
        deadline,
        clock: this.#clock,
        agent,
      });
    try {
      await context.acquired(this.intentIdentity(context));
      context.throwIfExpired();
      businessCall = call(
        url(""),
        "POST",
        config.capacityScope === "local_io"
          ? input
          : {
              operationId,
              generation: config.generation,
              expiresAt: Date.now() + Math.max(1, Math.floor(context.remainingMs())),
              input,
            },
        this.#business,
        signal,
        context.deadlineAtMs,
        markDispatched,
      );
      result = await businessCall;
      if (config.capacityScope === "local_and_remote") {
        const status = statusSchema.parse(result);
        if (
          status.state !== "settled" ||
          status.receipt.providerId !== config.providerId ||
          status.receipt.operationId !== operationId
        ) {
          throw new TaskFailure("UNCONFIRMED_REMOTE_OUTCOME");
        }
        remoteProven = true;
        result = status.value;
        if (status.outcome !== "ready") {
          throw new TaskFailure("UPSTREAM_ERROR");
        }
      }
    } catch (error) {
      // An unclassified transport failure is still charged unless we can prove no emission.
      const dispatched = businessCall !== undefined && !isHttpsNotDispatchedFailure(error);
      if (dispatched) {
        markDispatched();
      }
      if (dispatched && config.capacityScope === "local_io") {
        physical.report = { state: "settled", unknownRemoteOutcomes: 1 };
      }
      if (dispatched && !remoteProven && config.capacityScope === "local_and_remote") {
        physical.report = {
          state: "debt",
          unknownRemoteOutcomes: 1,
          resourceIdentity: this.intentIdentity(context),
        };
        const deadline =
          Math.max(started, context.deadlineAtMs) + config.remoteDurationMs + config.guardMs;
        const cleanup = boundary(
          this.#clock,
          deadline,
          new AbortController().signal,
          "REMOTE_SETTLEMENT_TIMEOUT",
        );
        try {
          await call(
            url("/cancel"),
            "POST",
            { operationId, generation: config.generation },
            this.#cancel,
            cleanup.signal,
            Math.min(deadline, this.#clock.now() + 250),
          ).catch(() => undefined);
          while (this.#clock.now() < deadline && !cleanup.signal.aborted) {
            const lease = await this.#probes.acquire({
              tenant: context.tenantId,
              root: true,
              signal: cleanup.signal,
              deadline,
            });
            let status;
            try {
              status = statusSchema.parse(
                await call(
                  url(""),
                  "GET",
                  undefined,
                  this.#probe,
                  cleanup.signal,
                  Math.min(deadline, this.#clock.now() + 250),
                ),
              );
            } finally {
              lease.release();
            }
            if (
              status.state === "settled" &&
              status.receipt.providerId === config.providerId &&
              status.receipt.operationId === operationId
            ) {
              physical.report = {
                state: "settled",
                unknownRemoteOutcomes: 0,
                resourceIdentity: this.intentIdentity(context),
              };
              break;
            }
            await new Promise<void>((resolve, reject) => {
              const abort = () => {
                stop();
                cleanup.signal.removeEventListener("abort", abort);
                reject(new TaskFailure("REMOTE_SETTLEMENT_TIMEOUT"));
              };
              const stop = this.#clock.schedule(() => {
                cleanup.signal.removeEventListener("abort", abort);
                resolve();
              }, 20);
              cleanup.signal.addEventListener("abort", abort, { once: true });
            });
          }
        } catch {
          /* No positive durable settlement proof: retain charged debt. */
        } finally {
          cleanup.dispose();
        }
      }
      throw error instanceof Error ? error : new TaskFailure("UPSTREAM_ERROR");
    }
    return result;
  }
  healthy(): boolean {
    return this.#verified && !this.#closing && this.#debt === 0;
  }
  snapshot() {
    return Object.freeze({
      active: this.#active,
      businessRequests: this.#businessRequests,
      debt: this.#debt,
      verified: this.#verified,
      capacityScope: this.capacityScope,
    });
  }
  async verify(): Promise<void> {
    const config = this.#config;
    if (config.capacityScope === "local_io") {
      this.#verified = true;
      return;
    }
    const capabilities = z
      .strictObject({
        providerId: z.uuid(),
        protocolVersion: z.literal(1),
        conformanceDigest: z.string(),
        maxDurationMs: z.number().int().positive(),
        durableTombstones: z.literal(true),
      })
      .parse(
        await boundedHttps({
          url: new URL(`${config.endpoint.replace(/\/$/u, "")}/v1/capabilities`),
          ca: config.ca,
          ...(config.servername ? { servername: config.servername } : {}),
          token: config.token,
          method: "GET",
          maxBytes: 2048,
          signal: new AbortController().signal,
          clock: this.#clock,
          deadline: this.#clock.now() + 250,
          agent: this.#probe,
        }),
      );
    if (
      capabilities.providerId !== config.providerId ||
      capabilities.conformanceDigest !== config.conformanceDigest ||
      capabilities.maxDurationMs > config.remoteDurationMs
    ) {
      throw new Error("REMOTE_CONTRACT_MISMATCH");
    }
    this.#verified = true;
  }
  close(): void {
    if (this.#active || this.#debt) {
      throw new Error("HTTP_OPERATIONS_STILL_OWNED");
    }
    this.#closing = true;
    this.#probes.drain();
    this.#business.destroy();
    this.#cancel.destroy();
    this.#probe.destroy();
  }
}
