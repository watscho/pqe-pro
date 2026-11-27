import {
  aggregatedSchema,
  enrichmentSchema,
  validateBatch,
  type Batch,
  type Cell,
  type QueryEvent,
} from "../protocol/catalog.ts";
import { ProtocolError, ProtocolReducer } from "../protocol/reducer.ts";
import { parseNdjson } from "../protocol/byte-parser.ts";
import { parseBoundedJson } from "../shared/application/bounded-json.ts";
import type { Product } from "../catalog/domain/model.ts";
import { ZodError } from "zod";
import { PqeFramingError } from "../protocol/byte-parser.ts";

export type Variant = "B" | "C" | "D";
export interface RunResult {
  readonly variant: Variant;
  firstCardsCommitMs: number | null;
  initialParsedMs: number | null;
  completeParsedMs: number | null;
  totalMs: number;
  status: "full" | "partial" | "failed" | "interrupted" | "protocol_error";
  httpRequests: number;
  error: string | null;
  events: { type: string; atMs: number }[];
}
export interface Observer {
  root(items: readonly Product[]): void;
  delivery(items: Batch): void;
  phase(value: string): void;
  interrupted(
    ids: readonly string[],
    code: "CLIENT_TIMEOUT" | "CLIENT_INTERRUPTED" | "PROTOCOL_ERROR",
  ): void;
}
const request = (delivery: boolean) => ({
  protocolVersion: 1,
  query: "products.list.v1",
  input: {
    categoryId: "chairs",
    pageSize: 18,
    sort: "newest",
    ...(delivery ? { deliveryContextId: "demo-home" } : {}),
  },
  defer: delivery ? ["delivery"] : [],
});

async function readJson(response: Response, limit = 524_288): Promise<unknown> {
  if (!response.body) {
    throw new ProtocolError("MISSING_BODY");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let count = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      count += chunk.value.byteLength;
      if (count > limit) {
        throw new ProtocolError("RESPONSE_TOO_LARGE");
      }
      chunks.push(chunk.value);
    }
    const all = new Uint8Array(count);
    let offset = 0;
    for (const chunk of chunks) {
      all.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(all), {
      maxDepth: 12,
      maxKeys: 4096,
      maxArrayItems: 200,
    });
  } finally {
    await reader.cancel().catch(() => {
      /* Explicit no-op: this callback has no owned work. */
    });
    reader.releaseLock();
  }
}

export async function runQuery(
  variant: Variant,
  signal: AbortSignal,
  observer: Observer,
): Promise<RunResult> {
  const started = performance.now();
  const clock = () => performance.now() - started;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) {
    abort();
  }
  const timeout = setTimeout(() => controller.abort(new Error("CLIENT_TIMEOUT")), 1500);
  const result: RunResult = {
    variant,
    firstCardsCommitMs: null,
    initialParsedMs: null,
    completeParsedMs: null,
    totalMs: 0,
    status: "interrupted",
    httpRequests: 0,
    error: null,
    events: [],
  };
  let page: readonly Product[] = [];
  const ready = new Map<string, Cell>();
  const fetchJson = async (path: string, body: unknown, ndjson = false): Promise<Response> => {
    result.httpRequests++;
    const response = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ndjson ? "application/x-ndjson" : "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      const problem = await readJson(response, 4096);
      throw new Error(`HTTP_${response.status}: ${JSON.stringify(problem)}`);
    }
    if (
      !response.headers
        .get("content-type")
        ?.startsWith(ndjson ? "application/x-ndjson" : "application/json") ||
      response.headers.get("x-pqe-protocol-version") !== "1"
    ) {
      throw new ProtocolError("INVALID_HEADERS");
    }
    if (response.headers.get("x-pqe-proxy") !== "nginx") {
      throw new ProtocolError("NGINX_ROUTE_REQUIRED");
    }
    return response;
  };
  const apply = (event: QueryEvent, reducer: ProtocolReducer) => {
    result.events.push({ type: event.type, atMs: clock() });
    if (event.type === "initial") {
      result.initialParsedMs = clock();
      page = event.page.items;
      observer.root(page);
      result.firstCardsCommitMs = clock();
      observer.phase("Waiting for delivery");
    } else if (event.type === "patch") {
      for (const item of event.items) {
        ready.set(item.id, item.result);
      }
      observer.delivery(event.items);
    } else {
      result.completeParsedMs = clock();
      result.status = event.status;
      for (const [id, cell] of reducer.snapshot.cells) {
        ready.set(id, cell);
      }
      observer.delivery([...reducer.snapshot.cells].map(([id, value]) => ({ id, result: value })));
      observer.phase(event.status === "full" ? "Complete" : "Partial result");
    }
  };
  try {
    if (variant === "C") {
      const response = await fetchJson("/api/pqe/v1/query", request(true), true);

      if (!response.body) {
        throw new ProtocolError("MISSING_BODY");
      }
      const reducer = new ProtocolReducer(true, response.headers.get("x-request-id") ?? "");
      const reader = response.body.getReader();
      async function* bytes(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) {
              break;
            }
            yield chunk.value;
          }
        } finally {
          await reader.cancel().catch(() => {
            /* Explicit no-op: this callback has no owned work. */
          });
          reader.releaseLock();
        }
      }
      for await (const raw of parseNdjson(bytes(), {
        maxEventBytes: 65_536,
        maxResponseBytes: 524_288,
        maxEvents: 3,
      })) {
        apply(reducer.accept(raw), reducer);
      }
      reducer.end();
    } else {
      const response = await fetchJson("/api/pqe/v1/query-json", request(variant === "B"));
      const body = aggregatedSchema.parse(await readJson(response));
      const reducer = new ProtocolReducer(
        variant === "B",
        response.headers.get("x-request-id") ?? "",
      );
      for (const raw of [body.initial, ...body.patches, body.complete]) {
        const event = reducer.accept(raw);
        if (variant === "B" || event.type === "initial") {
          apply(event, reducer);
        }
      }
      reducer.end();
      if (variant === "D" && page.length) {
        const enrichment = await fetchJson("/api/lab/enrich", {
          ids: page.map((item) => item.id),
          deliveryContextId: "demo-home",
        });
        const supplement = enrichmentSchema.parse(await readJson(enrichment));
        if (supplement.requestId !== enrichment.headers.get("x-request-id")) {
          throw new ProtocolError("INVALID_REQUEST_ID");
        }
        const batch = validateBatch(
          supplement.items,
          page.map((item) => item.id),
        );
        const partial = batch.some(
          (item) => item.result.status === "error" || item.result.status === "skipped",
        );
        if (supplement.status !== (partial ? "partial" : "full")) {
          throw new ProtocolError("INVALID_SUMMARY");
        }
        observer.delivery(batch);
        result.events.push({ type: "enrichment", atMs: clock() });
        result.completeParsedMs = clock();
        result.status = supplement.status;
        observer.phase(partial ? "Partial result" : "Complete");
      } else if (variant === "D") {
        result.completeParsedMs = clock();
        result.status = "full";
        observer.phase("Complete");
      }
    }
  } catch (error) {
    const timedOut =
      controller.signal.reason instanceof Error &&
      controller.signal.reason.message === "CLIENT_TIMEOUT";
    const protocol =
      (error instanceof ProtocolError && error.message !== "MISSING_COMPLETE") ||
      error instanceof PqeFramingError ||
      error instanceof ZodError;
    controller.abort();
    result.status = protocol ? "protocol_error" : "interrupted";
    result.error = signal.aborted
      ? "Cancelled"
      : timedOut
        ? "CLIENT_TIMEOUT"
        : error instanceof Error
          ? error.message
          : "Request interrupted";
    observer.phase(result.status === "protocol_error" ? "Protocol error" : "Interrupted");
    observer.interrupted(
      page.filter((item) => !ready.has(item.id)).map((item) => item.id),
      protocol ? "PROTOCOL_ERROR" : timedOut ? "CLIENT_TIMEOUT" : "CLIENT_INTERRUPTED",
    );
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    result.totalMs = clock();
  }
  return result;
}
