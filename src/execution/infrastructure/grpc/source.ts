import * as z from "zod";
import { AdmissionError } from "../../application/admission.ts";
import type {
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { SourceFailure } from "../../application/source-failure.ts";
import {
  maxServiceCallMs,
  sourcePolicyShape,
  withSourceDefaults,
  type WithDefaults,
} from "../../application/source-settings.ts";
import {
  boundary,
  deferred,
  errorOf,
  TaskFailure,
  untilAborted,
} from "../../application/task-boundary.ts";
import { identifier, snapshot, type Schema } from "../../domain/query-model.ts";
import { grpcRequestBytes, grpcResponseBytes, unary } from "./unary.ts";

export const grpcSourceConfigSchema = z
  .strictObject({
    id: identifier,
    endpoint: z
      .url({ protocol: /^https$/u })
      .max(512)
      .refine((value) => {
        try {
          const url = new URL(value);
          return !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
        } catch {
          return false;
        }
      }),
    ca: z.string().min(64).max(32768),
    authorization: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^[\x20-\x7E]+$/u)
      .optional(),
    capacity: z.number().int().min(1).max(6),
    rootReserve: z.number().int().min(0).max(5),
    /** "source" keeps an unproven settlement from closing the engine; optional groups only. */
    failureScope: z.enum(["engine", "source"]).optional(),
    /** Leases one tenant may hold; defaults to `capacity`. The reserve and queue scale with it. */
    tenantCapacity: z.number().int().min(1).max(6).optional(),
    maxQueuedTasks: z.number().int().nonnegative().max(128),
    maxDurationMs: z.number().int().min(1).max(maxServiceCallMs),
    ...sourcePolicyShape,
  })
  .refine(
    ({ rootReserve, capacity, tenantCapacity = capacity }) =>
      rootReserve < capacity && tenantCapacity <= capacity,
  );
export type GrpcSourceConfig = z.infer<typeof grpcSourceConfigSchema>;

export interface GrpcMethod {
  readonly id: string;
  readonly path: string;
  readonly request: Schema<unknown>;
  readonly response: Schema<unknown>;
  encode(input: unknown): Uint8Array;
  decode(message: Uint8Array): unknown;
}

/** Statuses about the request of the host. Every other one speaks about the service. */
const hostMistakes: ReadonlyMap<number, string> = new Map([
  [3, "INVALID_ARGUMENT"],
  [7, "PERMISSION_DENIED"],
  [12, "UNIMPLEMENTED"],
  [16, "UNAUTHENTICATED"],
]);
const invocation = z.strictObject({ method: identifier, input: z.unknown() });
const methodPath =
  /^\/(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*\/[A-Za-z_][A-Za-z0-9_]*$/u;

export class GrpcSource implements SourceAdapter {
  readonly kind = "grpc";
  readonly capacityScope = "local_io";
  readonly cancellation = "local_abort";
  readonly maxBatchSize = 50;
  readonly id: string;
  readonly capacity: number;
  readonly rootReserve: number;
  readonly failureScope: "engine" | "source";
  readonly tenantCapacity: number;
  readonly maxQueuedTasks: number;
  readonly maxDurationMs: number;
  readonly optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
  readonly #config: GrpcSourceConfig;
  readonly #methods = new Map<string, GrpcMethod>();
  #active = 0;
  #debt = 0;

  constructor(config: WithDefaults<GrpcSourceConfig>, methods: readonly GrpcMethod[]) {
    this.#config = grpcSourceConfigSchema.parse(withSourceDefaults(config, { capacity: 6 }));
    this.id = this.#config.id;
    this.capacity = this.#config.capacity;
    this.rootReserve = this.#config.rootReserve;
    this.failureScope = this.#config.failureScope ?? "engine";
    this.tenantCapacity = this.#config.tenantCapacity ?? this.#config.capacity;
    this.maxQueuedTasks = this.#config.maxQueuedTasks;
    this.maxDurationMs = this.#config.maxDurationMs;
    this.optionalAdmission = this.#config.optionalAdmission ?? "queue";
    if (this.#config.breaker) {
      this.breaker = this.#config.breaker;
    }
    for (const method of methods) {
      identifier.parse(method.id);
      if (
        this.#methods.has(method.id) ||
        method.path.length > 256 ||
        !methodPath.test(method.path)
      ) {
        throw new Error("INVALID_GRPC_METHOD");
      }
      this.#methods.set(method.id, Object.freeze({ ...method }));
    }
  }

  healthy(): boolean {
    return this.#debt === 0;
  }

  start(raw: unknown, context: SourceContext): SourceOperation {
    context.throwIfExpired();
    const deadline = Math.min(context.deadlineAtMs, context.clock.now() + this.maxDurationMs);
    if (!this.healthy()) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    if (this.#active >= this.capacity) {
      throw new AdmissionError("OVERLOADED");
    }
    const parsed = invocation.safeParse(raw);
    const method = parsed.success ? this.#methods.get(parsed.data.method) : undefined;
    if (!parsed.success || !method) {
      const cause = parsed.error ?? new Error("UNREGISTERED_GRPC_METHOD");
      throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
    }
    let request: Uint8Array;
    try {
      request = method.encode(snapshot(method.request, parsed.data.input, grpcRequestBytes));
    } catch (cause) {
      throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
    }
    if (!(request instanceof Uint8Array) || request.length > grpcRequestBytes) {
      throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
    }
    const ownedRequest = Buffer.from(request);
    const task = boundary(context.clock, deadline, context.signal, "UPSTREAM_TIMEOUT");
    const settlement = deferred<SourceSettlement>();
    this.#active++;
    const result = Promise.resolve().then(async () => {
      let exchange: ReturnType<typeof unary> | undefined;
      let terminalStatus = false;
      let provenClosed = true;
      let value: unknown;
      try {
        task.signal.throwIfAborted();
        context.throwIfExpired();
        if (context.clock.now() >= deadline) {
          throw new TaskFailure("UPSTREAM_TIMEOUT");
        }
        exchange = unary(
          this.#config.endpoint,
          this.#config.ca,
          method.path,
          ownedRequest,
          () => deadline - context.clock.now(),
          this.#config.authorization,
        );
        const response = await untilAborted(exchange.response, task.signal);
        terminalStatus = true;
        if (response.status === 4) {
          throw new SourceFailure("server", "UPSTREAM_TIMEOUT");
        }
        const mistake = hostMistakes.get(response.status);
        if (mistake) {
          // The message of the service can quote the request, so only the status goes on.
          const cause = new Error(`gRPC ${mistake}: ${method.path}`);
          throw new SourceFailure("rejected", "UPSTREAM_ERROR", { cause });
        }
        if (response.status !== 0 || !response.payload) {
          throw new SourceFailure("server", "UPSTREAM_ERROR");
        }
        try {
          value = snapshot(method.response, method.decode(response.payload), grpcResponseBytes);
        } catch (cause) {
          throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
        }
      } finally {
        if (exchange) {
          if (!terminalStatus) {
            exchange.cancel(errorOf(task.signal));
          }
          const cleanup = boundary(
            context.clock,
            context.clock.now() + 1000,
            new AbortController().signal,
            "UPSTREAM_TIMEOUT",
          );
          try {
            await untilAborted(exchange.closed, cleanup.signal);
          } catch {
            provenClosed = false;
          } finally {
            cleanup.dispose();
          }
        }
        task.dispose();
        if (provenClosed) {
          this.#active--;
        } else {
          this.#debt++;
        }
        settlement.resolve({
          state: provenClosed ? "settled" : "debt",
          unknownRemoteOutcomes: exchange?.dispatched() && !terminalStatus ? 1 : 0,
        });
      }
      if (!provenClosed) {
        throw new TaskFailure("SOURCE_DEBT");
      }
      if (context.clock.now() >= deadline) {
        throw new TaskFailure("UPSTREAM_TIMEOUT");
      }
      return value;
    });
    return {
      result: untilAborted(result, task.signal),
      settled: settlement.promise,
      cancel: (reason) => task.cancel(reason),
    };
  }
}
