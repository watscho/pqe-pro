import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ListenerConnections } from "../../../shared/infrastructure/listener-connections.ts";
import { uuidV7 } from "../../../shared/infrastructure/uuid-v7.ts";
import type {
  CallContext,
  OperationAuthority,
  RuntimeQuery,
  SourceAdapter,
  Telemetry,
  VerifiedIdentity,
} from "../../application/generic-contracts.ts";
import {
  GenericQueryEngine,
  referenceEngineLimits,
  type EngineLimits,
  type IdentityPort,
} from "../../application/generic-engine.ts";
import type { ErrorObserver } from "../../application/error-report.ts";
import { QueryRegistry } from "../../application/query-definition.ts";
import { explainQueries, type QueryExplanation } from "../../application/query-explanation.ts";
import type { SourceHost } from "../../application/source-settings.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { systemClock } from "../../infrastructure/clock.ts";
import { ndjsonEncoder } from "../protocol/ndjson.ts";
import { errorLog } from "./error-log.ts";
import type { QueryExchange } from "./exchange.ts";
import { NodeExchange } from "./node-exchange.ts";
import { problemDocument, type ProblemCode } from "./problem.ts";
import {
  createQueryListener,
  isQueryRequest,
  listenOn,
  QueryRequestHandler,
  queryRouteOf,
} from "./query-server.ts";
import { RequestDrain, type DrainOptions } from "./request-drain.ts";
import { WebExchange, webProblem } from "./web-exchange.ts";

/**
 * Admits operations of this process only and remembers nothing. Limits count per process, and a
 * restart forgets unproven work; `@pqe-pro/coordination` provides an authority between processes.
 */
export function processAuthority(generation: string): OperationAuthority {
  return Object.freeze({
    healthy: () => true,
    begin: (context: CallContext, sourceId: string) =>
      Promise.resolve({ operationId: context.operationId, sourceId, generation }),
    acquired: () => Promise.resolve(),
    settle: () => Promise.resolve(),
  });
}

/** A source that `createPqe` verifies before the start and closes at the end. */
export interface OwnedSource extends SourceAdapter {
  verify?(): Promise<unknown>;
  close?(): void | Promise<void>;
}
/** What a server hands over: a request of Node, or a Web request, as in Next.js. */
export type HostRequest = IncomingMessage | Request;
/**
 * The verified user of a request, or null for 401. It must settle: one that never does keeps its
 * place, and four of them make the engine unready. Pass `context.signal` to every call it makes.
 */
export type RequestIdentity<R extends HostRequest = IncomingMessage> = (
  request: R,
  context: CallContext,
) => VerifiedIdentity | null | Promise<VerifiedIdentity | null>;

export interface PqeOptions<R extends HostRequest = IncomingMessage> {
  readonly queries: readonly RuntimeQuery[];
  readonly sources: (host: SourceHost) => readonly OwnedSource[];
  /**
   * A function of the request, or a port that receives the `Authorization` header. The type of its
   * request decides how the instance is mounted: `handler` for Node, `fetch` for Web requests.
   */
  readonly identity: RequestIdentity<R> | IdentityPort;
  /** The memory that all running requests may reserve together. */
  readonly memoryBytes: number;
  readonly limits?: Readonly<Partial<Omit<EngineLimits, "memoryBytes">>>;
  /** Defaults to `processAuthority`. */
  readonly authority?: OperationAuthority;
  readonly telemetry?: Telemetry;
  /**
   * Receives errors of host code and other defects, once per request or failed group. By default
   * their messages and stacks go to `console.error`, at most three per place in ten seconds.
   */
  readonly onError?: ErrorObserver;
  /** Defaults to 2 seconds of draining and a hard cutoff after 5. */
  readonly shutdown?: DrainOptions;
}
export interface PqeAddress {
  readonly host: string;
  readonly port: number;
  readonly tls: { readonly cert: string; readonly key: string };
}
export interface PqeExplanation {
  readonly memoryBytes: number;
  readonly queries: readonly QueryExplanation[];
  readonly sources: readonly Pick<
    SourceAdapter,
    "id" | "kind" | "capacity" | "rootReserve" | "maxQueuedTasks" | "maxDurationMs"
  >[];
}
export interface Pqe<R extends HostRequest = IncomingMessage> {
  /** The raw level, for example for server rendering. */
  readonly engine: GenericQueryEngine;
  /** For the host's own health route. */
  readonly ready: boolean;
  /**
   * Answers the three `/v1` query routes in the host's server. Every other request goes to `next`,
   * or gets 404 without one. It must run before any parser that reads the body.
   */
  readonly handler: (
    request: Extract<R, IncomingMessage>,
    response: ServerResponse,
    next?: (error?: unknown) => void,
  ) => void;
  /**
   * The same three routes for a host with Web requests; what stands before `/v1` in the path is the
   * host's prefix. Every other request gets 404. The host must return the response at once: one that
   * nobody reads is interrupted after the write limit of its query.
   */
  readonly fetch: (request: Extract<R, Request>) => Promise<Response>;
  /** Starts an own HTTPS server, once. Its requests are plain Node requests. */
  listen(this: Pqe, address: PqeAddress): Promise<AddressInfo>;
  /** Drains the requests, then closes the server and the sources. Repeated calls share one result. */
  close(): Promise<void>;
  /** The effective settings. Plain data without secrets. */
  explain(): PqeExplanation;
}

function identityPort<R extends HostRequest>(
  identity: RequestIdentity<R> | IdentityPort,
): IdentityPort {
  if (typeof identity !== "function") {
    return identity;
  }
  return {
    sources: [],
    maxBusinessCalls: 0,
    // The evidence is what the host's function returned; the engine checks its shape afterwards.
    resolve: (_context, evidence) =>
      evidence === null
        ? Promise.reject(new TaskFailure("AUTHENTICATION_FAILED"))
        : Promise.resolve(evidence as VerifiedIdentity),
  };
}

/** Closes every source, also after one fails, and reports all failures together. */
async function closeSources(sources: readonly OwnedSource[], cause?: Error): Promise<void> {
  const results = await Promise.allSettled(sources.map(async (source) => source.close?.()));
  const failures: unknown[] = results
    .filter((result) => result.status === "rejected")
    .map((result): unknown => result.reason);
  if (failures.length) {
    throw new AggregateError(cause ? [cause, ...failures] : failures, "SOURCE_CLOSE_FAILED");
  }
}

async function verifySources(sources: readonly OwnedSource[]): Promise<void> {
  // Every verification settles first, so that no source closes in the middle of its own.
  const results = await Promise.allSettled(sources.map(async (source) => source.verify?.()));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
}

/** The bounded parser needs the original text, not what another parser made of it. */
function bodyAlreadyRead(): Error {
  return new Error("REQUEST_BODY_ALREADY_READ");
}

function sendProblem(
  response: ServerResponse,
  code: ProblemCode,
  requestId: string = uuidV7(),
): void {
  const problem = problemDocument(code, requestId);
  response.writeHead(problem.status, {
    "content-type": "application/problem+json",
    "cache-control": "private, no-store, no-transform",
  });
  response.end(JSON.stringify(problem));
}

/** Builds the engine with its sources, verifies them, and owns both until `close()`. */
export async function createPqe<R extends HostRequest = IncomingMessage>(
  options: PqeOptions<R>,
): Promise<Pqe<R>> {
  const { identity } = options;
  const generation = randomUUID();
  const authority = options.authority ?? processAuthority(generation);
  const registry = new QueryRegistry(options.queries);
  const sources = Object.freeze([
    ...options.sources(Object.freeze({ clock: systemClock, generation, authority })),
  ]);

  let engine: GenericQueryEngine;
  let drain: RequestDrain;
  try {
    engine = new GenericQueryEngine({
      registry,
      sources,
      authority,
      clock: systemClock,
      encoder: ndjsonEncoder(),
      identity: identityPort(identity),
      telemetry: options.telemetry ?? { emit: () => undefined },
      onError: options.onError?.bind(options) ?? errorLog(),
      limits: { ...referenceEngineLimits, ...options.limits, memoryBytes: options.memoryBytes },
    });
    drain = new RequestDrain(engine, options.shutdown ?? { drainMs: 2000, hardCutoffMs: 5000 });
    await verifySources(sources);
  } catch (error) {
    const cause = error instanceof Error ? error : new Error("SOURCE_VERIFICATION_FAILED");
    await closeSources(sources, cause);
    throw cause;
  }

  const requests = new QueryRequestHandler(engine);
  const serve = (
    exchange: QueryExchange,
    request: HostRequest,
    response: { destroy(): unknown },
  ) => {
    const evidence =
      typeof identity === "function"
        ? // `handler`, `fetch` and `listen` accept only requests of the type that `identity` expects.
          (context: CallContext) => identity(request as R, context)
        : undefined;
    drain.own(requests.serve(exchange, drain.draining, evidence), response);
  };
  const serveNode = (request: IncomingMessage, response: ServerResponse, ownListener: boolean) => {
    serve(new NodeExchange(request, response, systemClock, ownListener), request, response);
  };
  const reportRequest = (error: Error) => {
    const requestId = uuidV7();
    engine.report({ error, requestId, query: null, stage: "request", group: null });
    return requestId;
  };
  let connections: ListenerConnections | undefined;
  let listening: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  return Object.freeze<Pqe<R>>({
    engine,
    get ready() {
      return engine.ready;
    },
    handler(request, response, next) {
      if (!isQueryRequest(request)) {
        if (next) {
          next();
        } else {
          sendProblem(response, "NOT_FOUND");
        }
        return;
      }
      if (request.readableDidRead || request.readableEnded) {
        const error = bodyAlreadyRead();
        if (next) {
          next(error);
        } else {
          sendProblem(response, "INTERNAL_ERROR", reportRequest(error));
        }
        return;
      }
      serveNode(request, response, false);
    },
    fetch(request) {
      const route = request.method === "POST" ? queryRouteOf(request.url) : undefined;
      if (!route) {
        return Promise.resolve(webProblem("NOT_FOUND"));
      }
      if (request.bodyUsed || request.body?.locked) {
        return Promise.resolve(webProblem("INTERNAL_ERROR", reportRequest(bodyAlreadyRead())));
      }
      const exchange = new WebExchange(request, route, systemClock);
      serve(exchange, request, exchange);
      return exchange.response;
    },
    async listen({ host, port, tls }) {
      if (connections || closing) {
        throw new Error("LISTEN_NOT_AVAILABLE");
      }
      const server = createQueryListener(tls, (request, response) => {
        serveNode(request, response, true);
      });
      connections = new ListenerConnections(server);
      listening = listenOn(server, host, port);
      try {
        await listening;
      } catch (error) {
        connections = undefined;
        throw error;
      }
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("LISTEN_NOT_AVAILABLE");
      }
      return address;
    },
    close() {
      return (closing ??= (async () => {
        engine.drain(false);
        // A server that is still starting cannot be closed yet; one that failed is not ours.
        await listening?.catch(() => undefined);
        await drain.close(connections);
        await closeSources(sources);
      })());
    },
    explain() {
      return Object.freeze({
        memoryBytes: engine.limits.memoryBytes,
        queries: explainQueries(engine),
        sources: Object.freeze(
          sources.map((source) =>
            Object.freeze({
              id: source.id,
              kind: source.kind,
              capacity: source.capacity,
              rootReserve: source.rootReserve,
              maxQueuedTasks: source.maxQueuedTasks,
              maxDurationMs: source.maxDurationMs,
            }),
          ),
        ),
      });
    },
  });
}
