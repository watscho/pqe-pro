import type { BrowserTransport, BrowserRequest, BrowserResponse } from "./store.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { ProgressiveReducer } from "../protocol/progressive.ts";
import { parseNdjson } from "../protocol/byte-parser.ts";
import { validateEnrichment } from "../protocol/enrichment.ts";
import { parseBoundedJson, type JsonLimits } from "../shared/application/bounded-json.ts";
import { publicEnvelopeStructure } from "../execution/domain/json-structure.ts";
import { fetchTransport } from "./fetch-transport.ts";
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
  let ended = false;
  try {
    if (
      !response.ok ||
      response.headers.get("content-type")?.split(";")[0] !== "application/json"
    ) {
      throw new Error("ENRICHMENT_REJECTED");
    }
    for (;;) {
      const value = await reader.read();
      if (value.done) {
        ended = true;
        break;
      }
      const chunk: unknown = value.value;
      if (!(chunk instanceof Uint8Array)) {
        throw new Error("INVALID_ENRICHMENT_CHUNK");
      }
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
      if (!ended) {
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
      const started = performance.now();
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
          reducer.end();
          const initial = reducer.snapshot.initial;
          if (!initial || reducer.snapshot.completion?.status !== "full") {
            throw new Error("D_ROOT_REJECTED");
          }
          const ids = initial.page.items.map((item) => item.id);
          const groups = ids.length ? request.defer : [];
          const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\n");
          yield encode({ ...initial, pendingGroups: groups });
          if (!groups.length) {
            yield encode(reducer.snapshot.completion);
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
            elapsedMs: performance.now() - started,
          });
        } finally {
          await response.close();
        }
      })();
      return { requestId: response.requestId, chunks, close: () => response.close() };
    },
  });
}
