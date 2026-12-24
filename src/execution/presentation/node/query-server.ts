import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ListenerConnections } from "../../../shared/infrastructure/listener-connections.ts";
import { uuidV7 } from "../../../shared/infrastructure/uuid-v7.ts";
import type {
  GenericQueryEngine,
  ExecutionHandle,
  EnrichmentHandle,
} from "../../application/generic-engine.ts";
import type { CallContext, TelemetryPhase } from "../../application/generic-contracts.ts";
import type { ErrorReport } from "../../application/error-report.ts";
import type { TerminalRecord } from "../../application/terminal-record.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import type { QueryExchange } from "./exchange.ts";
import { NodeExchange } from "./node-exchange.ts";
import { publicProblem, problemDocument, accepts } from "./problem.ts";
import { RequestDrain, type DrainOptions } from "./request-drain.ts";
import { referencePolicy } from "../../domain/query-model.ts";
import { validatePublicSnapshot } from "../../../protocol/snapshot.ts";
import type { ProgressiveEvent } from "../../../protocol/progressive.ts";
/** §6.3 success media types and the protocol version header of every successful query response. */
const ndjsonMediaType = "application/x-ndjson; charset=utf-8";
const jsonMediaType = "application/json; charset=utf-8";
const problemMediaType = "application/problem+json";
/** Room for admission and the last write; one second together with the reference preparation. */
const silenceMarginMs = 800;
const protocolHeaders = Object.freeze({ "x-pqe-protocol-version": "1" });
export interface QueryServerOptions extends DrainOptions {
  readonly tls: { readonly cert: string; readonly key: string };
  /**
   * What the identity port receives instead of the `Authorization` header: plain data of at most
   * 8 KiB. It runs inside the preparation deadline of `context`.
   */
  readonly evidence?: (request: IncomingMessage, context: CallContext) => unknown;
  readonly onPhase?: (record: TelemetryPhase) => void;
  /** Overrides the engine's telemetry.terminal for this server, including when this callback throws. */
  readonly onTerminal?: (record: {
    readonly requestId: string;
    readonly route: "stream" | "json" | "enrichment";
    readonly transport: "finished" | "interrupted";
    readonly elapsedMs: number;
    readonly logical: string;
    readonly cleanup: string;
    readonly rootElapsedMs: number | null;
    readonly requestedGroups: number;
  }) => void;
  readonly metrics?: (authorization: string | undefined) => unknown;
  readonly metricsSummary?: (authorization: string | undefined) => unknown;
  readonly prometheus?: (authorization: string | undefined) => string;
}
/** Reject an incomplete event sequence before constructing a JSON response. */
export function publicationBounds(events: readonly ProgressiveEvent[]) {
  const initial = events[0];
  const completion = events.at(-1);
  if (initial?.type !== "initial" || completion?.type !== "complete") {
    throw new TaskFailure("INVALID_PUBLICATION");
  }
  return { initial, completion };
}

/** Public transport has no fixture controls, identity defaults, recovery actions or raw error serialization. */
export class QueryServer {
  readonly server: Server;
  readonly #connections: ListenerConnections;
  readonly #drain: RequestDrain;
  constructor(engine: GenericQueryEngine, options: QueryServerOptions) {
    const frozen = Object.freeze({ ...options });
    this.#drain = new RequestDrain(engine, frozen);
    const requests = new QueryRequestHandler(engine, frozen);
    this.server = createQueryListener(options.tls, (request, response) => {
      this.#drain.own(requests.handle(request, response, this.#drain.draining), response);
    });
    this.#connections = new ListenerConnections(this.server);
  }
  snapshot() {
    return this.#drain.snapshot();
  }
  async listen(host: string, port: number): Promise<void> {
    await listenOn(this.server, host, port);
  }
  close(): Promise<void> {
    return this.#drain.close(this.#connections);
  }
}

/** An HTTPS server whose connections, headers and idle times are bounded; not yet listening. */
export function createQueryListener(
  tls: QueryServerOptions["tls"],
  onRequest: (request: IncomingMessage, response: ServerResponse) => void,
): Server {
  const server = createServer(
    {
      ...tls,
      minVersion: "TLSv1.2",
      handshakeTimeout: 1000,
      maxHeaderSize: 8192,
      highWaterMark: 16384,
      connectionsCheckingInterval: 250,
    },
    onRequest,
  );
  server.maxConnections = 256;
  server.maxRequestsPerSocket = 64;
  server.headersTimeout = 2000;
  server.requestTimeout = 3000;
  server.keepAliveTimeout = 5000;
  server.setTimeout(3000, (socket) => socket.destroy());
  server.on("clientError", (_error, socket) => socket.destroy());
  return server;
}
export async function listenOn(server: Server, host: string, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

type RequestOptions = Omit<QueryServerOptions, "tls" | keyof DrainOptions>;
const queryRoutes: readonly string[] = ["/v1/query/ndjson", "/v1/query/json", "/v1/enrichment"];
export function isQueryRequest(request: {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
}): boolean {
  return request.method === "POST" && queryRoutes.includes(request.url ?? "");
}
/** The query route at the end of an absolute URL without a query string. */
export function queryRouteOf(url: string): string | undefined {
  const { pathname, search } = new URL(url);
  return search ? undefined : queryRoutes.find((route) => pathname.endsWith(route));
}
/** Internal v1 dispatch shared by the TLS listener, the mounted handler and integration tests. */
export class QueryRequestHandler {
  readonly #engine: GenericQueryEngine;
  readonly #options: RequestOptions;
  constructor(engine: GenericQueryEngine, options: RequestOptions = {}) {
    this.#engine = engine;
    this.#options = options;
  }
  /** The engine validates the envelope afterwards; until then an unknown query gets no time. */
  #longestSilence(envelope: unknown): number {
    const { limits, options } = this.#engine;
    const query =
      typeof envelope === "object" && envelope !== null && "query" in envelope
        ? options.registry.values().find(({ id }) => id === envelope.query)
        : undefined;
    return query ? limits.preparationTimeoutMs + query.policy.maxDurationMs + silenceMarginMs : 0;
  }
  #phase(record: TelemetryPhase): void {
    if (!this.#options.onPhase) {
      this.#engine.phase(record);
      return;
    }
    try {
      this.#options.onPhase(Object.freeze(record));
    } catch {
      /* Transport observation cannot change ownership. */
    }
  }
  #terminal(record: TerminalRecord): void {
    try {
      const observer: { terminal?(event: TerminalRecord): unknown } = this.#options.onTerminal
        ? { terminal: this.#options.onTerminal.bind(this.#options) }
        : this.#engine.options.telemetry;
      const result = observer.terminal?.(Object.freeze(record));
      // A stray promise from a synchronous observer must not hold up drain or reject unobserved.
      if (result instanceof Promise) {
        void result.catch(() => undefined);
      }
    } catch {
      /* Transport observation cannot change ownership or trigger a second delivery. */
    }
  }
  handle(request: IncomingMessage, response: ServerResponse, draining: boolean): Promise<void> {
    const { clock } = this.#engine.options;
    const { evidence } = this.#options;
    return this.serve(
      new NodeExchange(request, response, clock, true),
      draining,
      evidence && ((context) => evidence.call(this.#options, request, context)),
    );
  }
  /** `evidence` is what the identity port receives instead of the `Authorization` header. */
  async serve(
    exchange: QueryExchange,
    draining: boolean,
    evidence?: (context: CallContext) => unknown,
  ): Promise<void> {
    const requestId = uuidV7();
    const started = performance.now();
    let queryRequest = false;
    let interruptionRecorded = false;
    const phase = (
      stage: TelemetryPhase["phase"],
      outcome: TelemetryPhase["outcome"],
      reason: TelemetryPhase["reason"],
      since: number,
      amount = 0,
    ) => {
      if (queryRequest) {
        this.#phase({
          requestId,
          operationId: null,
          phase: stage,
          kind: "transport",
          outcome,
          reason,
          elapsedMs: performance.now() - since,
          amount,
        });
      }
    };
    const interrupted = (reason: "client_closed" | "write_failed") => {
      if (!interruptionRecorded && queryRequest) {
        interruptionRecorded = true;
        phase("interruption", "cancelled", reason, started, 1);
      }
    };
    const write = async (bytes: Uint8Array, idleMs: number, initial = false) => {
      const writeStarted = performance.now();
      try {
        await exchange.write(bytes, idleMs, (record) => {
          phase("writer_accepted", "accepted", "none", performance.now(), record.bytes);
          phase("writer_buffer", "observed", "none", performance.now(), record.bufferedBytes);
          if (initial) {
            phase("initial_write", "accepted", "none", started);
          }
        });
        phase("writer_write", "success", "none", writeStarted);
      } catch (error) {
        phase("writer_write", "failed", "write_failed", writeStarted);
        interrupted("write_failed");
        throw error;
      }
    };
    // §6.3: no intermediary may cache, store or transform (compress, buffer) a response.
    exchange.setHeader("cache-control", "private, no-store, no-transform");
    exchange.setHeader("x-content-type-options", "nosniff");
    exchange.setHeader("x-pqe-request-id", requestId);
    const json = async (
      body: unknown,
      status = 200,
      mediaType = jsonMediaType,
      initial = false,
      maximumBytes = 524288,
      headers: Readonly<Record<string, string>> = {},
    ) => {
      const bytes = new TextEncoder().encode(JSON.stringify(body));
      if (bytes.byteLength > maximumBytes) {
        throw new TaskFailure("RESPONSE_LIMIT");
      }
      exchange.start(status, { ...headers, "content-type": mediaType });
      await write(bytes, referencePolicy.writeIdleTimeoutMs, initial);
      await exchange.finish(referencePolicy.terminalWriteGraceMs);
    };
    let handle: ExecutionHandle | EnrichmentHandle | undefined;
    const controller = new AbortController();
    const close = () => {
      if (!exchange.finished) {
        interrupted("client_closed");
      }
      controller.abort(new Error("TRANSPORT_CLOSED"));
      handle?.transportClosed();
    };
    const stopObserving = exchange.onClose(close);
    let route: TerminalRecord["route"] = "stream";
    // The engine reports its own failures. What fails outside of it is reported here.
    let outside: ErrorReport["stage"] | null = "request";
    let queryId: string | null = null;
    let transport: TerminalRecord["transport"] = "interrupted";
    try {
      if (exchange.method === "GET" && exchange.url === "/health/live") {
        await json({ live: true });
        return;
      }
      if (exchange.method === "GET" && exchange.url === "/health/ready") {
        const ready = !draining && this.#engine.ready;
        await json({ ready }, ready ? 200 : 503);
        return;
      }
      if (exchange.method === "GET" && exchange.url === "/metrics" && this.#options.metrics) {
        await json(this.#options.metrics(exchange.header("authorization")));
        return;
      }
      if (
        exchange.method === "GET" &&
        exchange.url === "/metrics/summary" &&
        this.#options.metricsSummary
      ) {
        await json(
          this.#options.metricsSummary(exchange.header("authorization")),
          200,
          jsonMediaType,
          false,
          65536,
        );
        return;
      }
      if (
        exchange.method === "GET" &&
        exchange.url === "/metrics/prometheus" &&
        this.#options.prometheus
      ) {
        const bytes = new TextEncoder().encode(
          this.#options.prometheus(exchange.header("authorization")),
        );
        if (bytes.byteLength > 262144) {
          throw new TaskFailure("RESPONSE_LIMIT");
        }
        exchange.start(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
        await exchange.write(bytes, referencePolicy.writeIdleTimeoutMs);
        await exchange.finish(referencePolicy.terminalWriteGraceMs);
        return;
      }
      if (draining) {
        exchange.endConnection();
        await json(problemDocument("OVERLOADED", requestId), 503, problemMediaType);
        return;
      }
      if (!isQueryRequest(exchange)) {
        // §13: an unknown route is NOT_FOUND; QUERY_NOT_FOUND names an unregistered query.
        await json(problemDocument("NOT_FOUND", requestId), 404, problemMediaType);
        return;
      }
      route =
        exchange.url === "/v1/enrichment"
          ? "enrichment"
          : exchange.url === "/v1/query/json"
            ? "json"
            : "stream";
      queryRequest = true;
      const input = {
        requestId,
        signal: controller.signal,
        deliveryMode: route === "stream" ? ("stream" as const) : ("aggregate" as const),
        readRequest: async (context: CallContext) => {
          const mediaType = route === "stream" ? "application/x-ndjson" : "application/json";
          if (!accepts(exchange.header("accept"), mediaType)) {
            throw new TaskFailure("NOT_ACCEPTABLE");
          }
          const envelope = await exchange.readBody(context);
          exchange.allowSilence(this.#longestSilence(envelope));
          return envelope;
        },
        readIdentity: (context: CallContext) => {
          context.throwIfExpired();
          return Promise.resolve(
            evidence ? evidence(context) : (exchange.header("authorization") ?? null),
          );
        },
      };
      if (route === "enrichment") {
        const enrichment = this.#engine.enrich(input);
        handle = enrichment;
        outside = null;
        const result = await enrichment.result;
        outside = "engine";
        queryId = result.query;
        await json(result, 200, jsonMediaType, false, 524288, protocolHeaders);
      } else {
        const execution = this.#engine.execute(input);
        handle = execution;
        outside = null;
        const events: ProgressiveEvent[] = [];
        let idleMs = referencePolicy.writeIdleTimeoutMs;
        let graceMs = referencePolicy.terminalWriteGraceMs;
        for await (const encoded of execution.events) {
          if (encoded.event.type === "initial") {
            queryId = encoded.event.query;
            const query = this.#engine.options.registry.get(encoded.event.query);
            idleMs = query.policy.writeIdleTimeoutMs;
            graceMs = query.policy.terminalWriteGraceMs;
          }
          if (route === "stream") {
            if (!exchange.started) {
              exchange.start(200, {
                "content-type": ndjsonMediaType,
                "x-accel-buffering": "no",
                ...protocolHeaders,
              });
            }
            await write(encoded.bytes, idleMs, encoded.event.type === "initial");
          } else {
            events.push(encoded.event);
          }
        }
        outside = "engine";
        if (route === "stream") {
          await exchange.finish(graceMs);
        } else {
          const { initial, completion } = publicationBounds(events);
          const query = this.#engine.options.registry.get(initial.query);
          let snapshot;
          try {
            snapshot = validatePublicSnapshot(query.contract, initial.pendingGroups, {
              phase: "complete",
              initial,
              patches: events.filter((event) => event.type === "patch"),
              completion,
            });
          } catch (error) {
            phase("protocol_fault", "failed", "invalid_result", performance.now(), 1);
            throw error;
          }
          await json(snapshot, 200, jsonMediaType, true, 524288, protocolHeaders);
        }
      }
      transport = "finished";
    } catch (error) {
      if (exchange.started && !exchange.finished) {
        interrupted("write_failed");
      }
      // Only a failure after the response started is a write failure (§13 cancel reasons).
      handle?.cancel(exchange.started ? "write_failed" : "internal_error");
      if (!exchange.started && !exchange.closed) {
        if (outside) {
          this.#engine.report({ error, requestId, query: queryId, stage: outside, group: null });
        }
        try {
          const problem = publicProblem(error, requestId);
          if (problem.status === 401) {
            exchange.setHeader("www-authenticate", "Bearer");
          }
          exchange.endConnection();
          await json(problem, problem.status, problemMediaType);
        } catch {
          exchange.destroy();
        }
      } else {
        exchange.destroy();
      }
    } finally {
      handle?.transportClosed();
      stopObserving();
      exchange.releaseRequest();
      if (handle) {
        const [logical, cleanup] = await Promise.all([handle.finished, handle.cleanupDone]);
        this.#terminal({
          requestId,
          route,
          transport,
          elapsedMs: performance.now() - started,
          logical: logical.status,
          cleanup: cleanup.disposition,
          rootElapsedMs: logical.rootElapsedMs,
          requestedGroups: logical.requestedGroups,
        });
      }
    }
  }
}
