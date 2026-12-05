import {
  TransportInterruption,
  TransportRejection,
  type BrowserTransport,
  type BrowserRequest,
  type BrowserResponse,
} from "./store.ts";
import { parseBoundedJson } from "../shared/application/bounded-json.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { validatePublicSnapshot } from "../protocol/snapshot.ts";
import { publicEnvelopeStructure } from "../execution/domain/json-structure.ts";
import {
  publicProblemMaxBytes,
  publicProblemSchema,
  publicProblemStructure,
} from "../protocol/problem.ts";
export interface FetchTransportOptions {
  readonly endpoint: string;
  readonly format: "ndjson" | "json";
  readonly headers?: () => Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
}
/**
 * §17.1: a pre-initial problem body is read with a cap and a strict schema. Anything else, or a
 * body over the cap, is a transport error; the caller's close() cancels what was not read.
 */
export async function readProblem(
  response: Response,
  chunks: AsyncIterable<Uint8Array>,
): Promise<Error> {
  if (response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/problem+json") {
    return new Error("INVALID_QUERY_RESPONSE");
  }

  const parts: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.byteLength;
    if (bytes > publicProblemMaxBytes) {
      return new Error("PROBLEM_LIMIT");
    }
    parts.push(chunk);
  }

  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  const problem = publicProblemSchema.safeParse(
    parseBoundedJson(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(joined),
      publicProblemStructure,
    ),
  );
  if (
    !problem.success ||
    problem.data.status !== response.status ||
    problem.data.requestId !== response.headers.get("x-pqe-request-id")
  ) {
    return new Error("INVALID_PROBLEM");
  }

  return new TransportRejection(problem.data.status, problem.data.code);
}
export function fetchTransport<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  options: FetchTransportOptions,
): BrowserTransport<I> {
  if (
    !options.endpoint ||
    options.endpoint.length > 2048 ||
    !/^(\/[^/]|https:\/\/)/u.test(options.endpoint)
  ) {
    throw new Error("INVALID_QUERY_ENDPOINT");
  }
  const send = options.fetch ?? globalThis.fetch;
  const endpoint = options.endpoint;
  const format = options.format;
  const headersOf = options.headers;
  return Object.freeze({
    async open(request: BrowserRequest<I>, signal: AbortSignal): Promise<BrowserResponse> {
      const headers = {
        ...headersOf?.(),
        "content-type": "application/json",
        accept: format === "ndjson" ? "application/x-ndjson" : "application/json",
      };
      const response = await send(endpoint, {
        method: "POST",
        body: JSON.stringify({ protocolVersion: 1, ...request }),
        signal,
        headers,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });
      const body = response.body;
      if (!body) {
        throw new Error("MISSING_RESPONSE_BODY");
      }
      const reader = body.getReader();
      let ended = false;
      let closed: Promise<void> | undefined;
      const close = () =>
        (closed ??= (async () => {
          try {
            if (!ended) {
              await reader.cancel();
            }
          } finally {
            reader.releaseLock();
          }
        })());
      const read = async function* (): AsyncGenerator<Uint8Array, void, unknown> {
        try {
          for (;;) {
            const value = await reader.read().catch((error: unknown) => {
              // A rejected read leaves the stream errored: it is settled and has nothing to cancel.
              ended = true;
              throw new TransportInterruption(error);
            });
            if (value.done) {
              ended = true;
              break;
            }
            const chunk: unknown = value.value;
            if (!(chunk instanceof Uint8Array)) {
              throw new Error("INVALID_RESPONSE_CHUNK");
            }
            yield chunk;
          }
        } finally {
          await close();
        }
      };
      try {
        if (!response.ok) {
          throw await readProblem(response, read());
        }
        if (
          response.headers.get("content-type")?.split(";")[0] !==
          (format === "ndjson" ? "application/x-ndjson" : "application/json")
        ) {
          throw new Error("INVALID_QUERY_RESPONSE");
        }
        // A successful answer from anything but a protocol v1 server is refused before its body is
        // read; problem documents carry no version header and are judged by readProblem.
        if (response.headers.get("x-pqe-protocol-version") !== "1") {
          throw new Error("UNSUPPORTED_PROTOCOL_VERSION");
        }
        const requestId = response.headers.get("x-pqe-request-id") ?? "";
        const chunks =
          format === "ndjson"
            ? read()
            : (async function* () {
                const chunks: Uint8Array[] = [];
                let bytes = 0;
                for await (const chunk of read()) {
                  bytes += chunk.byteLength;
                  if (bytes > contract.limits.maxResponseBytes) {
                    throw new Error("RESPONSE_LIMIT");
                  }
                  chunks.push(chunk);
                }
                const joined = new Uint8Array(bytes);
                let offset = 0;
                for (const chunk of chunks) {
                  joined.set(chunk, offset);
                  offset += chunk.byteLength;
                }
                const raw = parseBoundedJson(
                  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(joined),
                  publicEnvelopeStructure(
                    contract.limits.maxPageSize,
                    request.defer.length,
                    "snapshot",
                  ),
                );
                const value = validatePublicSnapshot(contract, request.defer, raw);
                if (value.initial?.requestId !== requestId) {
                  throw new Error("RESPONSE_ID_MISMATCH");
                }
                for (const event of [value.initial, ...value.patches, value.completion]) {
                  yield new TextEncoder().encode(JSON.stringify(event) + "\n");
                }
              })();
        return { requestId, chunks, close };
      } catch (error) {
        await close();
        throw error;
      }
    },
  });
}
