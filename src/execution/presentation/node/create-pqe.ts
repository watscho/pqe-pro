import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Server } from "node:https";
import type { AddressInfo } from "node:net";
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
import type { Clock } from "../../application/ports.ts";
import { QueryRegistry } from "../../application/query-definition.ts";
import { explainQueries, type QueryExplanation } from "../../application/query-explanation.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { systemClock } from "../../infrastructure/clock.ts";
import { ndjsonEncoder } from "../protocol/ndjson.ts";
import { errorLog } from "./error-log.ts";
import { problemDocument, type ProblemCode } from "./problem.ts";
import {
  createQueryListener,
  isQueryRequest,
  listenOn,
  QueryRequestHandler,
} from "./query-server.ts";
import { RequestDrain, type DrainOptions } from "./request-drain.ts";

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

/** What source constructors take from the engine that will own them. */
export interface SourceHost {
  readonly clock: Clock;
  readonly generation: string;
  readonly authority: OperationAuthority;
}
/** A source that `createPqe` verifies before the start and closes at the end. */
export interface OwnedSource extends SourceAdapter {
  verify?(): Promise<unknown>;
  close?(): void | Promise<void>;
}
/**
 * The verified user of a request, or null for 401. It must settle: one that never does keeps its
 * place, and four of them make the engine unready. Pass `context.signal` to every call it makes.
 */
export type RequestIdentity<R extends IncomingMessage = IncomingMessage> = (
  request: R,
  context: CallContext,
) => VerifiedIdentity | null | Promise<VerifiedIdentity | null>;

export interface PqeOptions<R extends IncomingMessage = IncomingMessage> {
  readonly queries: readonly RuntimeQuery[];
  readonly sources: (host: SourceHost) => readonly OwnedSource[];
  /** A function of the request, or a port that receives the `Authorization` header. */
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
export interface Pqe<R extends IncomingMessage = IncomingMessage> {
  /** The raw level, for example for server rendering. */
  readonly engine: GenericQueryEngine;
  /** For the host's own health route. */
  readonly ready: boolean;
  /**
   * Answers the three `/v1` query routes in the host's server. Every other request goes to `next`,
   * or gets 404 without one. It must run before any parser that reads the body.
   */
  readonly handler: (
    request: R,
    response: ServerResponse,
    next?: (error?: unknown) => void,
  ) => void;
  /** Starts an own HTTPS server, once. Its requests are plain Node requests. */
  listen(this: Pqe, address: PqeAddress): Promise<AddressInfo>;
  /** Drains the requests, then closes the server and the sources. Repeated calls share one result. */
  close(): Promise<void>;
  /** The effective settings. Plain data without secrets. */
  explain(): PqeExplanation;
}

function identityPort<R extends IncomingMessage>(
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
export async function createPqe<R extends IncomingMessage = IncomingMessage>(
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

  const requests = new QueryRequestHandler(
    engine,
    typeof identity === "function"
      ? {
          // `handler` and `listen` accept only requests of the type that `identity` expects.
          evidence: (request, context) => identity(request as R, context),
        }
      : {},
  );
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    drain.own(requests.handle(request, response, drain.draining), response);
  };
  let listener: Server | undefined;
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
        // The bounded parser needs the original text, not what another parser made of it.
        const error = new Error("REQUEST_BODY_ALREADY_READ");
        if (next) {
          next(error);
        } else {
          const requestId = uuidV7();
          engine.report({ error, requestId, query: null, stage: "request", group: null });
          sendProblem(response, "INTERNAL_ERROR", requestId);
        }
        return;
      }
      serve(request, response);
    },
    async listen({ host, port, tls }) {
      if (listener || closing) {
        throw new Error("LISTEN_NOT_AVAILABLE");
      }
      const server = createQueryListener(tls, serve);
      listener = server;
      listening = listenOn(server, host, port);
      try {
        await listening;
      } catch (error) {
        listener = undefined;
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
        await drain.close(listener);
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
