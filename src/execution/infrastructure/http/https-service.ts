import { Agent } from "node:https";
import * as z from "zod";
import type {
  CallContext,
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { defaultPreparationCapacity } from "../../application/admission.ts";
import {
  maxServiceCallMs,
  sourcePolicyShape,
  type SourceHost,
  type SourceProfile,
} from "../../application/source-settings.ts";
import { deferred, TaskFailure } from "../../application/task-boundary.ts";
import { boundedHttps, isHttpsNotDispatchedFailure, type HttpsCall } from "./bounded-https.ts";
import { providerOperationId } from "./operation-identity.ts";

const maximumBodyBytes = 65536;
/** Headers that the transport owns or that change how a message is framed. */
const reservedHeaders: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const bearer = z.string().regex(/^[\x21-\x7E]{1,4096}$/u);
const slots = z.number().int().min(1).max(32);
/** The settings of every source for one HTTPS service, without those of its own. */
export const httpsServiceShape = {
  id: z.string().min(1).max(128),
  url: z.url().max(512),
  token: z
    .union([bearer, z.custom<() => string>((value) => typeof value === "function")])
    .optional(),
  headers: z
    .record(z.string().regex(/^[a-z0-9-]{1,64}$/iu), z.string().regex(/^[\x20-\x7E]{1,4096}$/u))
    .optional(),
  ca: z.string().min(64).max(32768).optional(),
  capacity: slots,
  rootReserve: z.number().int().min(0).max(31),
  preparationCapacity: slots.optional(),
  tenantCapacity: slots.optional(),
  maxQueuedTasks: z.number().int().nonnegative().max(128),
  maxDurationMs: z.number().int().min(1).max(maxServiceCallMs),
  failureScope: z.enum(["engine", "source"]).optional(),
  ...sourcePolicyShape,
} as const;
export type HttpsServiceConfig = z.infer<z.ZodObject<typeof httpsServiceShape>>;
/** The arguments of `refine` that keep the shares of a source inside its capacity. */
export const sharesWithinCapacity = [
  ({
    capacity,
    rootReserve,
    preparationCapacity = 1,
    tenantCapacity = 1,
  }: Pick<
    HttpsServiceConfig,
    "capacity" | "rootReserve" | "preparationCapacity" | "tenantCapacity"
  >) => rootReserve < capacity && preparationCapacity <= capacity && tenantCapacity <= capacity,
  "Expected a root reserve below capacity, and preparation and tenant shares within it",
] as const;
/** What every source for one HTTPS service accepts. */
export interface HttpsServiceOptions {
  readonly id: string;
  /** `https:` without credentials, query or fragment. */
  readonly url: string;
  /** Sent as `Authorization: Bearer`. A function is asked before every call and must not wait. */
  readonly token?: string | (() => string);
  /** Fixed headers for another way to authenticate, such as `x-api-key`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Defaults to the public certificate authorities of Node. */
  readonly ca?: string;
  /** Chooses the defaults of everything below; every single field still wins over it. */
  readonly profile?: SourceProfile;
  /** Connections and simultaneous calls: 8, or 2 in the profile `scarce`. */
  readonly capacity?: number;
  /** Slots that optional groups leave to roots: a quarter of `capacity`, or 0 in `scarce`. */
  readonly rootReserve?: number;
  readonly preparationCapacity?: number;
  /** Leases one tenant may hold; defaults to `capacity`. */
  readonly tenantCapacity?: number;
  readonly maxQueuedTasks?: number;
  readonly maxDurationMs?: number;
  /** "source" keeps an unproven settlement from closing the engine; optional groups only. */
  readonly failureScope?: "engine" | "source";
  readonly optionalAdmission?: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
}

/** The loader built a wrong call. The reason goes to the host and holds no value of the call. */
export function refused(reason: string): TaskFailure {
  return new TaskFailure("INVALID_RESULT", { cause: new Error(reason) });
}

/** One request to the service. */
export interface ServiceCall extends Pick<HttpsCall, "url" | "method"> {
  readonly body?: unknown;
  readonly form: "rest" | "graphql";
  /** The registered name or text of the call, for error reasons. */
  readonly label: string;
  /** Turns a complete answer into the result, or throws. */
  readonly read?: (answer: unknown) => unknown;
}

/** One HTTPS service that PQE only reads: its settings, connections and the settlement of calls. */
export abstract class HttpsService implements SourceAdapter {
  readonly kind = "http";
  readonly capacityScope = "local_io";
  readonly cancellation = "local_abort";
  readonly maxBatchSize = 50;
  readonly id: string;
  readonly capacity: number;
  readonly rootReserve: number;
  readonly preparationCapacity: number;
  readonly tenantCapacity: number;
  readonly maxQueuedTasks: number;
  readonly maxDurationMs: number;
  readonly failureScope: "engine" | "source";
  readonly optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
  /** `REST` or `GRAPHQL`, for the codes of refused settings and calls. */
  readonly #protocol: string;
  readonly #config: HttpsServiceConfig;
  readonly #host: Pick<SourceHost, "clock" | "generation">;
  readonly #agent: Agent;
  #active = 0;
  #closing = false;

  protected constructor(
    protocol: string,
    config: HttpsServiceConfig,
    host: Pick<SourceHost, "clock" | "generation">,
  ) {
    const url = new URL(config.url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error(`INVALID_${protocol}_URL`);
    }
    for (const name of Object.keys(config.headers ?? {})) {
      const lower = name.toLowerCase();
      if (reservedHeaders.has(lower) || (config.token && lower === "authorization")) {
        throw new Error(`INVALID_${protocol}_HEADER: ${name}`);
      }
    }
    this.#protocol = protocol;
    this.#config = config;
    this.#host = host;
    this.id = config.id;
    this.capacity = config.capacity;
    this.rootReserve = config.rootReserve;
    this.preparationCapacity =
      config.preparationCapacity ?? defaultPreparationCapacity(config.capacity, config.rootReserve);
    this.tenantCapacity = config.tenantCapacity ?? config.capacity;
    this.maxQueuedTasks = config.maxQueuedTasks;
    this.maxDurationMs = config.maxDurationMs;
    this.failureScope = config.failureScope ?? "engine";
    this.optionalAdmission = config.optionalAdmission ?? "queue";
    if (config.breaker) {
      this.breaker = config.breaker;
    }
    this.#agent = new Agent({
      keepAlive: true,
      maxSockets: config.capacity,
      maxFreeSockets: config.capacity,
      maxTotalSockets: config.capacity,
    });
  }

  healthy(): boolean {
    return !this.#closing;
  }

  snapshot(): Readonly<{ active: number }> {
    return Object.freeze({ active: this.#active });
  }

  intentIdentity(context: CallContext): Readonly<Record<string, string | number>> {
    const { generation } = this.#host;
    return Object.freeze({
      capacityScope: this.capacityScope,
      operationId: providerOperationId(generation, context.operationId),
      generation,
    });
  }

  abstract start(input: unknown, context: SourceContext): SourceOperation;

  /** Admits the call before `prepare` looks at its input. */
  protected send(prepare: () => ServiceCall, context: SourceContext): SourceOperation {
    if (this.#closing || this.#active >= this.capacity) {
      throw new TaskFailure("OVERLOADED");
    }
    context.throwIfExpired();
    const call = prepare();
    const controller = new AbortController();
    const cancel = () => controller.abort(new TaskFailure("CANCELLED"));
    context.signal.addEventListener("abort", cancel, { once: true });
    if (context.signal.aborted) {
      cancel();
    }
    const settlement = deferred<SourceSettlement>();
    let unknownRemoteOutcomes = 0;
    this.#active++;
    const result = this.#read(call, context, controller.signal, () => {
      unknownRemoteOutcomes = 1;
    }).finally(() => {
      context.signal.removeEventListener("abort", cancel);
      this.#active--;
      // `boundedHttps` ends only after its request and response streams have closed.
      settlement.resolve({ state: "settled", unknownRemoteOutcomes });
    });
    return { result, settled: settlement.promise, cancel };
  }

  async #read(
    { url, method, body, form, label, read }: ServiceCall,
    context: SourceContext,
    signal: AbortSignal,
    outcomeUnknown: () => void,
  ): Promise<unknown> {
    const deadline = Math.min(context.deadlineAtMs, context.clock.now() + this.maxDurationMs);
    await context.acquired(this.intentIdentity(context));
    context.throwIfExpired();
    const { ca, headers } = this.#config;
    const token = this.#token();
    let answer: unknown;
    try {
      answer = await boundedHttps({
        url,
        ...(ca === undefined ? {} : { ca }),
        ...(headers === undefined ? {} : { headers }),
        ...(token === undefined ? {} : { token }),
        method,
        ...(body === undefined ? {} : { input: body }),
        service: { form, label },
        maxBytes: maximumBodyBytes,
        signal,
        deadline,
        clock: this.#host.clock,
        agent: this.#agent,
      });
    } catch (error) {
      if (!isHttpsNotDispatchedFailure(error)) {
        outcomeUnknown();
      }
      throw error;
    }
    // The service has answered, so a refusal from here on leaves nothing unknown.
    return read ? read(answer) : answer;
  }

  #token(): string | undefined {
    const { token } = this.#config;
    if (typeof token !== "function") {
      return token;
    }
    // A promise, an empty text or a line break would otherwise fail without a reason.
    const parsed = bearer.safeParse(token());
    if (!parsed.success) {
      throw refused(`${this.#protocol}_TOKEN_NOT_A_HEADER_VALUE`);
    }
    return parsed.data;
  }

  close(): void {
    if (this.#active) {
      throw new Error(`${this.#protocol}_OPERATIONS_STILL_OWNED`);
    }
    this.#closing = true;
    this.#agent.destroy();
  }
}
