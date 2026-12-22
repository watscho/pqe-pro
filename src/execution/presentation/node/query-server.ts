import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { uuidV7 } from "../../../shared/infrastructure/uuid-v7.ts";
import type {
  GenericQueryEngine,
  ExecutionHandle,
  EnrichmentHandle,
} from "../../application/generic-engine.ts";
import type { CallContext, TelemetryPhase } from "../../application/generic-contracts.ts";
import type { TerminalRecord } from "../../application/terminal-record.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import type { Clock } from "../../application/ports.ts";
import { systemClock } from "../../infrastructure/clock.ts";
import { publicProblem, problemDocument, accepts } from "./problem.ts";
import { referencePolicy } from "../../domain/query-model.ts";
import { preparationStructure } from "../../domain/json-structure.ts";
import { validatePublicSnapshot } from "../../../protocol/snapshot.ts";
import type { ProgressiveEvent } from "../../../protocol/progressive.ts";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
/** §6.3 success media types and the protocol version header of every successful query response. */
const ndjsonMediaType = "application/x-ndjson; charset=utf-8";
const jsonMediaType = "application/json; charset=utf-8";
const problemMediaType = "application/problem+json";
const protocolHeaders = Object.freeze({ "x-pqe-protocol-version": "1" });
export async function readRequestBody(
  request: IncomingMessage,
  context: CallContext,
): Promise<unknown> {
  context.throwIfExpired();
  if (
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
    request.headers["content-encoding"]
  ) {
    throw new TaskFailure("INVALID_CONTENT_TYPE");
  }
  const length = request.headers["content-length"];
  if (length !== undefined && (!/^[0-9]{1,8}$/u.test(length) || Number(length) > 16384)) {
    throw new TaskFailure("REQUEST_LIMIT");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  const abort = () => request.destroy();
  context.signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const raw of request) {
      const chunk: unknown = raw;
      if (!Buffer.isBuffer(chunk)) {
        throw new TaskFailure("INVALID_REQUEST");
      }
      bytes += chunk.byteLength;
      if (bytes > 16384) {
        throw new TaskFailure("REQUEST_LIMIT");
      }
      chunks.push(chunk);
    }
    context.throwIfExpired();
    const body = Buffer.concat(chunks, bytes);
    if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) {
      throw new TaskFailure("INVALID_REQUEST");
    }
    try {
      // §6.2: JSON depth at most 8; the node bound matches the preparation structure check.
      return parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(body), {
        maxDepth: preparationStructure.maxDepth,
        maxKeys: 256,
        maxArrayItems: 50,
        maxNodes: preparationStructure.maxNodes,
      });
    } catch {
      throw new TaskFailure("INVALID_REQUEST");
    }
  } finally {
    context.signal.removeEventListener("abort", abort);
  }
}
export async function writeBounded(
  response: ServerResponse,
  bytes: Uint8Array,
  idleMs: number,
  accepted?: (record: { readonly bytes: number; readonly bufferedBytes: number }) => void,
  clock: Pick<Clock, "schedule"> = systemClock,
): Promise<void> {
  if (response.destroyed || response.writableEnded || bytes.byteLength > 524288) {
    throw new TaskFailure("WRITE_FAILED");
  }
  const immediate = response.write(bytes);
  try {
    accepted?.(Object.freeze({ bytes: bytes.byteLength, bufferedBytes: response.writableLength }));
  } catch {
    /* Writer observation cannot change backpressure ownership. */
  }
  if (immediate) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const dispose = () => {
      stopTimer();
      response.off("drain", drain);
      response.off("close", failed);
      response.off("error", failed);
    };
    const drain = () => {
      dispose();
      resolve();
    };
    const failed = () => {
      dispose();
      response.destroy();
      reject(new TaskFailure("WRITE_FAILED"));
    };
    const stopTimer = clock.schedule(failed, idleMs);
    response.once("drain", drain);
    response.once("close", failed);
    response.once("error", failed);
    if (response.destroyed) {
      failed();
    }
  });
}
async function finish(
  response: ServerResponse,
  graceMs: number,
  clock: Pick<Clock, "schedule">,
): Promise<void> {
  if (response.destroyed) {
    throw new TaskFailure("WRITE_FAILED");
  }
  if (response.writableFinished) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const dispose = () => {
      stopTimer();
      response.off("finish", finished);
      response.off("close", failed);
      response.off("error", failed);
    };
    const finished = () => {
      dispose();
      resolve();
    };
    const failed = () => {
      dispose();
      response.destroy();
      reject(new TaskFailure("WRITE_FAILED"));
    };
    const stopTimer = clock.schedule(failed, graceMs);
    response.once("finish", finished);
    response.once("close", failed);
    response.once("error", failed);
    response.end();
  });
}
export interface QueryServerOptions {
  readonly tls: { readonly cert: string; readonly key: string };
  readonly drainMs: number;
  readonly hardCutoffMs: number;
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
  readonly onDrain?: (record: {
    readonly phase: "started" | "grace_expired" | "hard_cutoff" | "released" | "quarantined";
    readonly handlers: number;
    readonly owned: number;
    readonly hardCutoff: boolean;
  }) => void;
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
  #engine: GenericQueryEngine;
  #options: QueryServerOptions;
  #handlers = new Set<Promise<void>>();
  #draining = false;
  #closing: Promise<void> | undefined;
  #hardCutoff = false;
  constructor(engine: GenericQueryEngine, options: QueryServerOptions) {
    if (
      !Number.isSafeInteger(options.drainMs) ||
      !Number.isSafeInteger(options.hardCutoffMs) ||
      options.drainMs < 0 ||
      options.hardCutoffMs <= options.drainMs ||
      options.hardCutoffMs > 10000
    ) {
      throw new Error("INVALID_DRAIN_POLICY");
    }
    this.#engine = engine;
    this.#options = Object.freeze({ ...options });
    const requests = new QueryRequestHandler(engine, this.#options);
    this.server = createServer(
      {
        ...options.tls,
        minVersion: "TLSv1.2",
        handshakeTimeout: 1000,
        maxHeaderSize: 8192,
        highWaterMark: 16384,
        connectionsCheckingInterval: 250,
      },
      (request, response) => {
        const handler = requests.handle(request, response, this.#draining);
        this.#handlers.add(handler);
        void handler.then(
          () => {
            this.#handlers.delete(handler);
          },
          () => {
            this.#handlers.delete(handler);
            response.destroy();
          },
        );
      },
    );
    this.server.maxConnections = 256;
    this.server.maxRequestsPerSocket = 64;
    this.server.headersTimeout = 2000;
    this.server.requestTimeout = 3000;
    this.server.keepAliveTimeout = 5000;
    this.server.setTimeout(3000, (socket) => socket.destroy());
    this.server.on("clientError", (_error, socket) => socket.destroy());
  }
  snapshot() {
    return Object.freeze({
      handlers: this.#handlers.size,
      draining: this.#draining,
      hardCutoff: this.#hardCutoff,
    });
  }
  #drainRecord(
    phase: "started" | "grace_expired" | "hard_cutoff" | "released" | "quarantined",
  ): void {
    try {
      this.#options.onDrain?.(
        Object.freeze({
          phase,
          handlers: this.#handlers.size,
          owned: this.#engine.owned,
          hardCutoff: this.#hardCutoff,
        }),
      );
    } catch {
      /* An observer cannot acknowledge or release shutdown ownership. */
    }
  }
  async listen(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
  }
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#draining = true;
      this.#engine.drain(false);
      this.#drainRecord("started");
      const closed = new Promise<void>((resolve, reject) =>
        this.server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }),
      );
      this.server.closeIdleConnections();
      const clock = this.#engine.options.clock;
      const cutoff = clock.schedule(() => {
        this.#engine.drain();
        this.#drainRecord("grace_expired");
      }, this.#options.drainMs);
      const hard = clock.schedule(() => {
        this.#hardCutoff = true;
        this.#engine.drain();
        this.server.closeAllConnections();
        this.#drainRecord("hard_cutoff");
      }, this.#options.hardCutoffMs);
      try {
        await closed;
        await Promise.all([...this.#handlers]);
        if (this.#engine.owned) {
          this.#drainRecord("quarantined");
          throw new Error("DRAIN_OWNERSHIP_UNCONFIRMED");
        }
        this.#drainRecord("released");
      } finally {
        cutoff();
        hard();
      }
    })());
  }
}

type RequestOptions = Omit<QueryServerOptions, "tls" | "drainMs" | "hardCutoffMs" | "onDrain">;
/** Internal v1 dispatch shared by the TLS listener and isolated integration tests. */
export class QueryRequestHandler {
  readonly #engine: GenericQueryEngine;
  readonly #options: RequestOptions;
  constructor(engine: GenericQueryEngine, options: RequestOptions = {}) {
    this.#engine = engine;
    this.#options = options;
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
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    draining: boolean,
  ): Promise<void> {
    const requestId = uuidV7();
    const started = performance.now();
    const clock = this.#engine.options.clock;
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
        await writeBounded(
          response,
          bytes,
          idleMs,
          (record) => {
            phase("writer_accepted", "accepted", "none", performance.now(), record.bytes);
            phase("writer_buffer", "observed", "none", performance.now(), record.bufferedBytes);
            if (initial) {
              phase("initial_write", "accepted", "none", started);
            }
          },
          clock,
        );
        phase("writer_write", "success", "none", writeStarted);
      } catch (error) {
        phase("writer_write", "failed", "write_failed", writeStarted);
        interrupted("write_failed");
        throw error;
      }
    };
    // §6.3: no intermediary may cache, store or transform (compress, buffer) a response.
    response.setHeader("cache-control", "private, no-store, no-transform");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("x-pqe-request-id", requestId);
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
      response.writeHead(status, { ...headers, "content-type": mediaType });
      await write(bytes, referencePolicy.writeIdleTimeoutMs, initial);
      await finish(response, referencePolicy.terminalWriteGraceMs, clock);
    };
    let handle: ExecutionHandle | EnrichmentHandle | undefined;
    const controller = new AbortController();
    const close = () => {
      if (!response.writableFinished) {
        interrupted("client_closed");
      }
      controller.abort(new Error("TRANSPORT_CLOSED"));
      handle?.transportClosed();
    };
    request.once("aborted", close);
    response.once("close", close);
    let route: TerminalRecord["route"] = "stream";
    let transport: TerminalRecord["transport"] = "interrupted";
    try {
      if (request.method === "GET" && request.url === "/health/live") {
        await json({ live: true });
        return;
      }
      if (request.method === "GET" && request.url === "/health/ready") {
        const ready = !draining && this.#engine.ready;
        await json({ ready }, ready ? 200 : 503);
        return;
      }
      if (request.method === "GET" && request.url === "/metrics" && this.#options.metrics) {
        await json(this.#options.metrics(request.headers.authorization));
        return;
      }
      if (
        request.method === "GET" &&
        request.url === "/metrics/summary" &&
        this.#options.metricsSummary
      ) {
        await json(
          this.#options.metricsSummary(request.headers.authorization),
          200,
          jsonMediaType,
          false,
          65536,
        );
        return;
      }
      if (
        request.method === "GET" &&
        request.url === "/metrics/prometheus" &&
        this.#options.prometheus
      ) {
        const bytes = new TextEncoder().encode(
          this.#options.prometheus(request.headers.authorization),
        );
        if (bytes.byteLength > 262144) {
          throw new TaskFailure("RESPONSE_LIMIT");
        }
        response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
        await writeBounded(response, bytes, referencePolicy.writeIdleTimeoutMs, undefined, clock);
        await finish(response, referencePolicy.terminalWriteGraceMs, clock);
        return;
      }
      if (draining) {
        response.setHeader("connection", "close");
        await json(problemDocument("OVERLOADED", requestId), 503, problemMediaType);
        return;
      }
      if (
        request.method !== "POST" ||
        !["/v1/query/ndjson", "/v1/query/json", "/v1/enrichment"].includes(request.url ?? "")
      ) {
        // §13: an unknown route is NOT_FOUND; QUERY_NOT_FOUND names an unregistered query.
        await json(problemDocument("NOT_FOUND", requestId), 404, problemMediaType);
        return;
      }
      route =
        request.url === "/v1/enrichment"
          ? "enrichment"
          : request.url === "/v1/query/json"
            ? "json"
            : "stream";
      queryRequest = true;
      const input = {
        requestId,
        signal: controller.signal,
        deliveryMode: route === "stream" ? ("stream" as const) : ("aggregate" as const),
        readRequest: async (context: CallContext) => {
          const mediaType = route === "stream" ? "application/x-ndjson" : "application/json";
          if (!accepts(request.headers.accept, mediaType)) {
            throw new TaskFailure("NOT_ACCEPTABLE");
          }
          return await readRequestBody(request, context);
        },
        readIdentity: (context: CallContext) => {
          context.throwIfExpired();
          return Promise.resolve(request.headers.authorization ?? null);
        },
      };
      if (route === "enrichment") {
        const enrichment = this.#engine.enrich(input);
        handle = enrichment;
        await json(await enrichment.result, 200, jsonMediaType, false, 524288, protocolHeaders);
      } else {
        const execution = this.#engine.execute(input);
        handle = execution;
        const events: ProgressiveEvent[] = [];
        let idleMs = referencePolicy.writeIdleTimeoutMs;
        let graceMs = referencePolicy.terminalWriteGraceMs;
        for await (const encoded of execution.events) {
          if (encoded.event.type === "initial") {
            const query = this.#engine.options.registry.get(encoded.event.query);
            idleMs = query.policy.writeIdleTimeoutMs;
            graceMs = query.policy.terminalWriteGraceMs;
          }
          if (route === "stream") {
            if (!response.headersSent) {
              response.writeHead(200, {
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
        if (route === "stream") {
          await finish(response, graceMs, clock);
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
      if (response.headersSent && !response.writableFinished) {
        interrupted("write_failed");
      }
      // Only a failure after the response started is a write failure (§13 cancel reasons).
      handle?.cancel(response.headersSent ? "write_failed" : "internal_error");
      if (!response.headersSent && !response.destroyed) {
        try {
          const problem = publicProblem(error, requestId);
          if (problem.status === 401) {
            response.setHeader("www-authenticate", "Bearer");
          }
          response.setHeader("connection", "close");
          await json(problem, problem.status, problemMediaType);
        } catch {
          response.destroy();
        }
      } else {
        response.destroy();
      }
    } finally {
      handle?.transportClosed();
      request.off("aborted", close);
      response.off("close", close);
      if (!request.complete) {
        request.destroy();
      }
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
