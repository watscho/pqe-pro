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
  withSourceDefaults,
  type SourceHost,
  type SourceProfile,
} from "../../application/source-settings.ts";
import { deferred, TaskFailure } from "../../application/task-boundary.ts";
import { identifier } from "../../domain/query-model.ts";
import { boundedHttps, isHttpsNotDispatchedFailure } from "./bounded-https.ts";
import { providerOperationId } from "./operation-identity.ts";

const maximumBodyBytes = 65536;
const maximumUrlLength = 8192;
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
const settingsSchema = z
  .strictObject({
    id: z.string().min(1).max(128),
    url: z.url().max(512),
    token: z
      .union([bearer, z.custom<() => string>((value) => typeof value === "function")])
      .optional(),
    headers: z
      .record(z.string().regex(/^[a-z0-9-]{1,64}$/iu), z.string().regex(/^[\x20-\x7E]{1,4096}$/u))
      .optional(),
    ca: z.string().min(64).max(32768).optional(),
    routes: z.record(identifier, z.string().max(512)),
    capacity: slots,
    rootReserve: z.number().int().min(0).max(31),
    preparationCapacity: slots.optional(),
    tenantCapacity: slots.optional(),
    maxQueuedTasks: z.number().int().nonnegative().max(128),
    maxDurationMs: z.number().int().min(1).max(maxServiceCallMs),
    failureScope: z.enum(["engine", "source"]).optional(),
    ...sourcePolicyShape,
  })
  .refine(
    ({ capacity, rootReserve, preparationCapacity = 1, tenantCapacity = 1 }) =>
      rootReserve < capacity && preparationCapacity <= capacity && tenantCapacity <= capacity,
    "Expected a root reserve below capacity, and preparation and tenant shares within it",
  );
export interface RestSourceOptions {
  readonly id: string;
  /** `https:` with an optional path in front of every route. */
  readonly url: string;
  /** `product: "GET /products/{id}"`. Only `GET` and `POST`; the text is fixed at startup. */
  readonly routes: Readonly<Record<string, string>>;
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
/** The input of `context.call` for a `RestSource`. */
export interface RestCall {
  readonly route: string;
  /** One value for each `{name}` of the route. */
  readonly path?: Readonly<Record<string, string | number>>;
  /** A list repeats its name; `null` leaves the name out. */
  readonly query?: Readonly<
    Record<string, string | number | boolean | null | readonly (string | number | boolean)[]>
  >;
  /** JSON, only for `POST`. */
  readonly body?: unknown;
}
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const callSchema = z.strictObject({
  route: identifier,
  path: z.record(z.string(), z.union([z.string().min(1), z.number()])).default({}),
  query: z.record(z.string(), z.union([scalar, z.array(scalar), z.null()])).default({}),
  body: z.unknown().optional(),
});

interface Route {
  readonly text: string;
  readonly method: "GET" | "POST";
  /** Literal text and names of places, alternating: `["/products/", "id", ""]`. */
  readonly parts: readonly string[];
}
interface RestTarget {
  readonly route: Route;
  readonly url: URL;
  readonly body: unknown;
}
function parseRoute(text: string): Route {
  const [, method, path] = /^(GET|POST) (\/[\w/.~{}:@!$&'()*+,;=-]*)$/u.exec(text) ?? [];
  const parts = path?.split(/\{([A-Za-z][A-Za-z0-9_]*)\}/u) ?? [];
  const names = parts.filter((_, index) => index % 2 === 1);
  const literal = parts.filter((_, index) => index % 2 === 0).join("0");
  if (
    (method !== "GET" && method !== "POST") ||
    /[{}]/u.test(literal) ||
    new Set(names).size !== names.length ||
    // `.` and `..` segments would make the address differ from the registered text.
    new URL(literal, "https://route.invalid").pathname !== literal
  ) {
    throw new Error(`INVALID_REST_ROUTE: ${text}`);
  }
  return Object.freeze({ text, method, parts: Object.freeze(parts) });
}
/** The loader built a wrong call. The reason goes to the host and holds no value of the call. */
function refused(reason: string): TaskFailure {
  return new TaskFailure("INVALID_RESULT", { cause: new Error(reason) });
}

/** Reads JSON from one HTTPS service through registered routes. */
export class RestSource implements SourceAdapter {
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
  readonly #config: z.infer<typeof settingsSchema>;
  readonly #host: Pick<SourceHost, "clock" | "generation">;
  /** Origin and path in front of every route, without a trailing slash. */
  readonly #base: string;
  readonly #routes: ReadonlyMap<string, Route>;
  readonly #agent: Agent;
  #active = 0;
  #closing = false;

  constructor(options: RestSourceOptions, host: Pick<SourceHost, "clock" | "generation">) {
    const config = settingsSchema.parse(withSourceDefaults(options, { capacity: 8 }));
    const base = new URL(config.url);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
      throw new Error("INVALID_REST_URL");
    }
    for (const name of Object.keys(config.headers ?? {})) {
      const lower = name.toLowerCase();
      if (reservedHeaders.has(lower) || (config.token && lower === "authorization")) {
        throw new Error(`INVALID_REST_HEADER: ${name}`);
      }
    }
    this.#config = config;
    this.#host = host;
    this.#base = base.origin + base.pathname.replace(/\/+$/u, "");
    this.#routes = new Map(
      Object.entries(config.routes).map(([id, text]) => [id, parseRoute(text)]),
    );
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

  start(input: unknown, context: SourceContext): SourceOperation {
    if (this.#closing || this.#active >= this.capacity) {
      throw new TaskFailure("OVERLOADED");
    }
    context.throwIfExpired();
    const target = this.#target(input);
    const controller = new AbortController();
    const cancel = () => controller.abort(new TaskFailure("CANCELLED"));
    context.signal.addEventListener("abort", cancel, { once: true });
    if (context.signal.aborted) {
      cancel();
    }
    const settlement = deferred<SourceSettlement>();
    let unknownRemoteOutcomes = 0;
    this.#active++;
    const result = this.#read(target, context, controller.signal, () => {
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
    { route, url, body }: RestTarget,
    context: SourceContext,
    signal: AbortSignal,
    outcomeUnknown: () => void,
  ): Promise<unknown> {
    const deadline = Math.min(context.deadlineAtMs, context.clock.now() + this.maxDurationMs);
    await context.acquired(this.intentIdentity(context));
    context.throwIfExpired();
    const { ca, headers } = this.#config;
    const token = this.#token();
    try {
      return await boundedHttps({
        url,
        ...(ca === undefined ? {} : { ca }),
        ...(headers === undefined ? {} : { headers }),
        ...(token === undefined ? {} : { token }),
        method: route.method,
        ...(route.method === "POST" ? { input: body ?? {} } : {}),
        route: route.text,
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
  }

  #token(): string | undefined {
    const { token } = this.#config;
    if (typeof token !== "function") {
      return token;
    }
    // A promise, an empty text or a line break would otherwise fail without a reason.
    const parsed = bearer.safeParse(token());
    if (!parsed.success) {
      throw refused("REST_TOKEN_NOT_A_HEADER_VALUE");
    }
    return parsed.data;
  }

  #target(input: unknown): RestTarget {
    const parsed = callSchema.safeParse(input);
    if (!parsed.success) {
      throw new TaskFailure("INVALID_RESULT", { cause: parsed.error });
    }
    const { path, query, body } = parsed.data;
    const route = this.#routes.get(parsed.data.route);
    if (!route) {
      throw refused(`UNREGISTERED_REST_ROUTE: ${parsed.data.route}`);
    }
    if (body !== undefined && route.method === "GET") {
      throw refused(`REST_BODY_WITHOUT_POST: ${route.text}`);
    }
    const url = new URL(this.#base + this.#pathname(route, new Map(Object.entries(path))));
    for (const [name, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== null) {
          url.searchParams.append(name, String(item));
        }
      }
    }
    if (url.href.length > maximumUrlLength) {
      throw refused(`REST_URL_TOO_LONG: ${route.text}`);
    }
    return { route, url, body };
  }

  /** A value fills its place in the route and never changes the route. */
  #pathname(route: Route, values: ReadonlyMap<string, string | number>): string {
    const names = route.parts.filter((_, index) => index % 2 === 1);
    if (values.size !== names.length || !names.every((name) => values.has(name))) {
      throw refused(`REST_PATH_VALUES_DIFFER: ${route.text}`);
    }
    const changed = () => refused(`REST_PATH_VALUE_CHANGES_ROUTE: ${route.text}`);
    const pathname = route.parts
      .map((part, index) => {
        if (index % 2 === 0) {
          return part;
        }
        const value = String(values.get(part));
        // A service that decodes `%2F` before it routes would resolve these segments itself.
        if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(value) || /\p{Surrogate}/u.test(value)) {
          throw changed();
        }
        return encodeURIComponent(value);
      })
      .join("");
    // Encoding keeps dots, so two values, or a value and the text around it, can still form `..`.
    if (new URL(pathname, this.#base).pathname !== pathname) {
      throw changed();
    }
    return pathname;
  }

  close(): void {
    if (this.#active) {
      throw new Error("REST_OPERATIONS_STILL_OWNED");
    }
    this.#closing = true;
    this.#agent.destroy();
  }
}
