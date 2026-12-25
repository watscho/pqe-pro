import { request, type Agent } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { TLSSocket } from "node:tls";
import { createGunzip } from "node:zlib";
import type { Readable } from "node:stream";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
import { sourceAnswerStructure } from "../../domain/json-structure.ts";
import type { Clock } from "../../application/ports.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { certificateFailure, SourceFailure } from "../../application/source-failure.ts";
import type { HttpsMilestones } from "./https-milestones.ts";
export interface HttpsCall {
  readonly url: URL;
  /** Defaults to the public certificate authorities of Node. */
  readonly ca?: string;
  readonly servername?: string;
  /** Sent as `Authorization: Bearer`. */
  readonly token?: string;
  /**
   * An ordinary service, whose `application/*+json` answers are JSON too. The label is the
   * registered name of the call, for error reasons.
   *
   * - `rest`: 404 is the value `null`.
   * - `graphql`: the body tells whether the call succeeded, so every 2xx is read. A 4xx is read only
   *   with the media type of GraphQL; otherwise it can come from a proxy.
   */
  readonly service?: { readonly form: "rest" | "graphql"; readonly label: string };
  readonly method: "GET" | "POST";
  readonly input?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Trusted headers computed after TLS authorization, immediately before HTTP emission. */
  readonly headersAtDispatch?: () => Readonly<Record<string, string>>;
  /** Called just before the transport attempts to emit the request on the authorized socket. */
  readonly onDispatchAttempt?: () => void;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly deadline: number;
  /** After the request is flushed, an earlier dispatch cutoff permits bounded response observation. */
  readonly dispatchDeadline?: number;
  readonly clock: Clock;
  readonly agent: Agent;
  readonly milestones?: HttpsMilestones;
}

const plainJson = /^application\/json(?:;|$)/iu;
// The engine counts the values of an answer itself; the parser would call too many of them invalid.
const { maxDepth, maxKeys, maxArrayItems } = sourceAnswerStructure;
const answerLimits = { maxDepth, maxKeys, maxArrayItems };
const answerLimitCodes = ["JSON_ARRAY_LIMIT", "JSON_KEY_LIMIT"] as const;
const graphqlJson = /^application\/graphql-response\+json(?:;|$)/iu;
const structuredJson = /^application\/(?:[\w.-]+\+)?json(?:;|$)/iu;

/** 408, 429 and 5xx speak about the service; every other status about the request of the host. */
function serviceAtFault(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

function readable(status: number, contentType: string, graphql: boolean): boolean {
  return graphql
    ? (status >= 200 && status < 300) ||
        (status >= 400 && !serviceAtFault(status) && graphqlJson.test(contentType))
    : status === 200;
}

function statusFailure(status: number, label: string | undefined): SourceFailure {
  if (serviceAtFault(status)) {
    return new SourceFailure("server", "UPSTREAM_ERROR");
  }
  const cause = new Error(`HTTP ${String(status)}${label === undefined ? "" : `: ${label}`}`);
  return new SourceFailure("rejected", "UPSTREAM_ERROR", { cause });
}

const notDispatchedFailures = new WeakSet<Error>();

function notDispatched(error: Error): Error {
  notDispatchedFailures.add(error);

  return error;
}

/** Positive local proof: HTTP emission was never attempted and owned streams have closed. */
export function isHttpsNotDispatchedFailure(error: unknown): error is Error {
  return error instanceof Error && notDispatchedFailures.has(error);
}

/** One request, no redirect/retry. Result settles only after owned response/request streams close. */
export function boundedHttps(options: HttpsCall): Promise<unknown> {
  const dispatchDeadline = options.dispatchDeadline ?? options.deadline;
  const { service } = options;
  const graphql = service?.form === "graphql";

  if (
    options.url.protocol !== "https:" ||
    options.url.username ||
    options.url.password ||
    options.url.hash ||
    !Number.isFinite(options.deadline) ||
    !Number.isFinite(dispatchDeadline) ||
    dispatchDeadline > options.deadline ||
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes < 1 ||
    options.maxBytes > 65536 ||
    Object.keys(options.headers ?? {}).some((name) => name.toLowerCase() === "expect")
  ) {
    return Promise.reject(notDispatched(new TaskFailure("UPSTREAM_ERROR")));
  }

  if (options.signal.aborted) {
    return Promise.reject(notDispatched(new TaskFailure("CANCELLED")));
  }

  if (options.clock.now() >= dispatchDeadline) {
    return Promise.reject(notDispatched(new SourceFailure("transport", "UPSTREAM_TIMEOUT")));
  }
  let body: Buffer | undefined;

  try {
    body = options.input === undefined ? undefined : Buffer.from(JSON.stringify(options.input));
  } catch {
    return Promise.reject(notDispatched(new TaskFailure("UPSTREAM_ERROR")));
  }

  if (body && body.byteLength > 16384) {
    return Promise.reject(notDispatched(new TaskFailure("REQUEST_TOO_LARGE")));
  }

  if (options.clock.now() >= dispatchDeadline) {
    return Promise.reject(notDispatched(new SourceFailure("transport", "UPSTREAM_TIMEOUT")));
  }

  return new Promise<unknown>((resolve, reject) => {
    let response: Readable | undefined;
    let decoded: Readable | undefined;
    let bytes = 0;
    let value: unknown;
    let failure: Error | undefined;
    let ended = false;
    let requestClosed = false;
    let finalized = false;
    let dispatchStarted = false;
    let socket: TLSSocket | undefined;
    const chunks: Buffer[] = [];
    let req: ClientRequest;

    try {
      req = request(options.url, {
        method: options.method,
        ...(options.ca === undefined ? {} : { ca: options.ca }),
        ...(options.servername ? { servername: options.servername } : {}),
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        maxHeaderSize: 8192,
        agent: options.agent,
        headers: {
          ...options.headers,
          ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
          accept: graphql
            ? "application/graphql-response+json, application/json;q=0.9"
            : "application/json",
          "accept-encoding": "identity",
          ...(body
            ? { "content-type": "application/json", "content-length": body.byteLength }
            : {}),
        },
      });
    } catch {
      reject(notDispatched(new TaskFailure("UPSTREAM_ERROR")));

      return;
    }
    options.milestones?.mark("requestCreatedMs");

    const requestFinished = () => options.milestones?.mark("requestFinishedMs");
    req.once("finish", requestFinished);

    const fail = () => {
      failure ??= new SourceFailure("transport", "UPSTREAM_ERROR");
      decoded?.destroy();
      response?.destroy();
      req.destroy();
      finalize();
    };
    const finalize = () => {
      if (finalized || !requestClosed || (!failure && !ended)) {
        return;
      }
      finalized = true;
      stop();
      stopDispatch();
      options.signal.removeEventListener("abort", abort);
      req.removeListener("socket", assignSocket);
      req.removeListener("finish", requestFinished);
      socket?.removeListener("secureConnect", dispatch);
      decoded?.destroy();
      response?.destroy();
      chunks.length = 0;
      if (failure) {
        reject(dispatchStarted || req.headersSent ? failure : notDispatched(failure));
      } else {
        resolve(value);
      }
    };
    const stop = options.clock.schedule(() => {
      options.milestones?.mark("responseExpiryCallbackMs");
      failure = new SourceFailure("transport", "UPSTREAM_TIMEOUT");
      fail();
    }, options.deadline - options.clock.now());
    let stopDispatch: () => void = () => undefined;

    if (dispatchDeadline < options.deadline) {
      stopDispatch = options.clock.schedule(() => {
        if (!req.writableFinished) {
          options.milestones?.mark("dispatchExpiryCallbackMs");
          failure = new SourceFailure("transport", "UPSTREAM_TIMEOUT");
          fail();
        }
      }, dispatchDeadline - options.clock.now());
      req.once("finish", () => stopDispatch());
    }

    const abort = () => {
      failure = new TaskFailure("CANCELLED");
      fail();
    };
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) {
      abort();
    }
    req.once("response", (res) => {
      options.milestones?.mark("responseHeadersMs");
      response = res;
      const status = res.statusCode ?? 0;
      const contentType = res.headers["content-type"] ?? "";
      if (status === 404 && service?.form === "rest") {
        readMissing(res);
        return;
      }
      if (!readable(status, contentType, graphql)) {
        failure = statusFailure(status, service?.label);
        fail();
        return;
      }
      const json = service ? structuredJson : plainJson;
      if (
        !json.test(contentType) ||
        ![undefined, "identity", "gzip"].includes(res.headers["content-encoding"])
      ) {
        failure = new SourceFailure("invalid_response", "INVALID_RESULT", {
          cause: new Error("UNEXPECTED_CONTENT_TYPE_OR_ENCODING"),
        });
        fail();
        return;
      }
      decoded =
        res.headers["content-encoding"] === "gzip"
          ? res.pipe(createGunzip({ chunkSize: 16384 }))
          : res;
      decoded.on("data", (chunk: unknown) => {
        if (!Buffer.isBuffer(chunk)) {
          fail();
          return;
        }
        bytes += chunk.byteLength;
        if (bytes > options.maxBytes) {
          failure = new SourceFailure("invalid_response", "RESPONSE_LIMIT");
          fail();
          return;
        }
        chunks.push(chunk);
      });
      decoded.once("error", fail);
      res.once("error", fail);
      decoded.once("end", () => {
        options.milestones?.mark("decodedBodyEndedMs");
        if (failure) {
          // The last chunk was already refused; what came before it is not the answer.
          finalize();
          return;
        }
        try {
          value = parseBoundedJson(
            new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)),
            answerLimits,
          );
          ended = true;
        } catch (error) {
          // The parser's own message can quote the body, so only the fact goes on.
          const limit = answerLimitCodes.find(
            (code) => error instanceof Error && error.message === code,
          );
          failure = new SourceFailure("invalid_response", "INVALID_RESULT", {
            cause: new Error(limit ?? "INVALID_JSON"),
          });
        }
        finalize();
      });
      res.once("close", () => {
        if (!ended && !res.complete) {
          fail();
        }
      });
    });
    req.once("error", (error) => {
      failure ??= certificateFailure(error);
      fail();
    });
    req.once("close", () => {
      options.milestones?.mark("requestClosedMs");
      requestClosed = true;
      if (!response) {
        failure ??= new SourceFailure("transport", "UPSTREAM_ERROR");
      }
      finalize();
    });

    /** The body says nothing more, but reading it keeps the connection for the next call. */
    function readMissing(res: IncomingMessage) {
      value = null;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > options.maxBytes) {
          ended = true;
          res.destroy();
        }
      });
      res.once("end", () => {
        ended = true;
        finalize();
      });
      const interrupted = () => {
        if (!ended) {
          fail();
        }
      };
      res.once("error", interrupted);
      res.once("close", interrupted);
    }

    function dispatchUnavailable(): boolean {
      return dispatchStarted || failure !== undefined || req.destroyed || options.signal.aborted;
    }

    function dispatch() {
      if (dispatchUnavailable()) {
        return;
      }

      if (options.clock.now() >= dispatchDeadline) {
        failure = new SourceFailure("transport", "UPSTREAM_TIMEOUT");
        fail();

        return;
      }

      if (!socket?.authorized) {
        failure = new SourceFailure("transport", "UPSTREAM_ERROR");
        fail();

        return;
      }

      options.milestones?.mark("tlsReadyMs");

      try {
        for (const [name, value] of Object.entries(options.headersAtDispatch?.() ?? {})) {
          req.setHeader(name, value);
        }
      } catch {
        failure = new TaskFailure("UPSTREAM_ERROR");
        fail();

        return;
      }

      if (dispatchUnavailable()) {
        return;
      }

      if (options.clock.now() >= dispatchDeadline) {
        failure = new SourceFailure("transport", "UPSTREAM_TIMEOUT");
        fail();

        return;
      }

      // Once end is attempted, even a partial write requires remote-outcome observation.
      dispatchStarted = true;
      options.milestones?.mark("dispatchAttemptedMs");

      try {
        options.onDispatchAttempt?.();
        req.end(body);
      } catch {
        failure = new SourceFailure("transport", "UPSTREAM_ERROR");
        fail();
      }
    }

    function assignSocket(assigned: unknown) {
      if (failure || finalized || req.destroyed) {
        return;
      }

      if (!(assigned instanceof TLSSocket)) {
        failure = new SourceFailure("transport", "UPSTREAM_ERROR");
        fail();

        return;
      }

      socket = assigned;
      options.milestones?.socket(req.reusedSocket);

      if (socket.authorized && !socket.connecting) {
        dispatch();
      } else {
        socket.once("secureConnect", dispatch);
      }
    }

    req.once("socket", assignSocket);
  });
}
