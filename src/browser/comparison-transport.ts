import {
  TransportInterruption,
  type BrowserTransport,
  type BrowserRequest,
  type BrowserResponse,
} from "./store.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { ProgressiveReducer } from "../protocol/progressive.ts";
import { parseNdjson } from "../protocol/byte-parser.ts";
import { validateEnrichment } from "../protocol/enrichment.ts";
import { parseBoundedJson, type JsonLimits } from "../shared/application/bounded-json.ts";
import { publicEnvelopeStructure } from "../execution/domain/json-structure.ts";
import { fetchTransport, readProblem } from "./fetch-transport.ts";
async function boundedJson(
  response: Response,
  maxBytes: number,
  structure: JsonLimits,
): Promise<unknown> {
  if (!response.body) {
    throw new Error("MISSING_ENRICHMENT_BODY");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Set from the reader closure; an object keeps the flow analysis from pinning it to false.
  const reading = { ended: false };
  const read = async function* (): AsyncGenerator<Uint8Array, void, unknown> {
    for (;;) {
      const value = await reader.read().catch((error: unknown) => {
        // A rejected read leaves the stream errored: it is settled and has nothing to cancel.
        reading.ended = true;
        throw new TransportInterruption(error);
      });
      if (value.done) {
        reading.ended = true;
        return;
      }
      const chunk: unknown = value.value;
      if (!(chunk instanceof Uint8Array)) {
        throw new Error("INVALID_ENRICHMENT_CHUNK");
      }
      yield chunk;
    }
  };
  try {
    if (!response.ok) {
      throw await readProblem(response, read());
    }
    if (response.headers.get("content-type")?.split(";")[0] !== "application/json") {
      throw new Error("ENRICHMENT_REJECTED");
    }
    for await (const chunk of read()) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        throw new Error("ENRICHMENT_BYTE_LIMIT");
      }
      chunks.push(chunk);
    }
    const joined = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return parseBoundedJson(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(joined),
      structure,
    );
  } finally {
    try {
      if (!reading.ended) {
        await reader.cancel();
      }
    } finally {
      reader.releaseLock();
    }
  }
}
/** Benchmark/reference control D. Both requests share the caller's original AbortSignal and budget. */
export function twoRequestTransport<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  options: {
    readonly rootEndpoint: string;
    readonly enrichmentEndpoint: string;
    readonly headers?: () => Readonly<Record<string, string>>;
    readonly fetch?: typeof fetch;
  },
): BrowserTransport<I> {
  const root = fetchTransport(contract, {
    endpoint: options.rootEndpoint,
    format: "json",
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const send = options.fetch ?? globalThis.fetch;
  const endpoint = options.enrichmentEndpoint;
  const headersOf = options.headers;
  if (!/^(\/[^/]|https:\/\/)/u.test(endpoint) || endpoint.length > 2048) {
    throw new Error("INVALID_ENRICHMENT_ENDPOINT");
  }
  return Object.freeze({
    async open(request: BrowserRequest<I>, signal: AbortSignal): Promise<BrowserResponse> {
      const response = await root.open({ ...request, defer: [] }, signal);
      const chunks = (async function* () {
        const reducer = new ProgressiveReducer(contract, [], response.requestId);
        try {
          for await (const event of parseNdjson(response.chunks, {
            maxEventBytes: contract.limits.maxEventBytes,
            maxResponseBytes: contract.limits.maxResponseBytes,
            maxEvents: 2,
          })) {
            reducer.accept(event);
          }
          if (reducer.snapshot.phase !== "complete") {
            // §17.3: the end of the root body without complete is an interruption.
            throw new TransportInterruption(new Error("MISSING_COMPLETE"));
          }
          const initial = reducer.snapshot.initial;
          const rootCompletion = reducer.snapshot.completion;
          if (!initial || rootCompletion?.status !== "full") {
            throw new Error("D_ROOT_REJECTED");
          }
          const ids = initial.page.items.map((item) => item.id);
          const groups = ids.length ? request.defer : [];
          const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\n");
          yield encode({ ...initial, pendingGroups: groups });
          if (!groups.length) {
            yield encode(rootCompletion);
            return;
          }
          const second = await send(endpoint, {
            method: "POST",
            headers: {
              ...headersOf?.(),
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify({ protocolVersion: 1, ...request, ids }),
            signal,
            cache: "no-store",
            credentials: "same-origin",
            redirect: "error",
          }).catch((error: unknown) => {
            // The initial is already published: a failed second request interrupts the run.
            throw new TransportInterruption(error);
          });
          const result = validateEnrichment(
            contract,
            await boundedJson(
              second,
              contract.limits.maxResponseBytes,
              publicEnvelopeStructure(contract.limits.maxPageSize, groups.length, "enrichment"),
            ),
            groups,
            ids,
            second.headers.get("x-pqe-request-id") ?? "",
          );
          let seq = 1;
          for (const group of result.groups) {
            yield encode({
              protocolVersion: 1,
              requestId: response.requestId,
              seq: seq++,
              type: "patch",
              ...group,
            });
          }
          yield encode({
            protocolVersion: 1,
            requestId: response.requestId,
            seq,
            type: "complete",
            status: result.status,
            reason: "finished",
            pendingResolution: [],
            summary: result.summary,
            // Server time of both answers, never client time: the two request boundaries are the
            // cost this control measures, and the client clock is not the server's.
            elapsedMs: rootCompletion.elapsedMs + result.elapsedMs,
          });
        } finally {
          await response.close();
        }
      })();
      return { requestId: response.requestId, chunks, close: () => response.close() };
    },
  });
}
