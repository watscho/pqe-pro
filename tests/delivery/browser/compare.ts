import { fetchTransport } from "../../../src/browser/fetch-transport.ts";
import { twoRequestTransport } from "../../../src/browser/comparison-transport.ts";
import { TransportInterruption, TransportRejection } from "../../../src/browser/store.ts";
import { parseNdjson } from "../../../src/protocol/byte-parser.ts";
import { deliveryContract, deliveryInput, deliveryReducer, type Batch } from "../protocol.ts";
import { deliverySchema, type Product } from "../../../src/catalog/domain/public-model.ts";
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
  const ready = new Set<string>();
  const send: typeof fetch = async (path, options) => {
    result.httpRequests++;
    const response = await fetch(path, options);
    if (response.headers.get("x-pqe-proxy") !== "nginx") {
      await response.body?.cancel();
      throw new Error("NGINX_ROUTE_REQUIRED");
    }
    return response;
  };
  const transport =
    variant === "D"
      ? twoRequestTransport(deliveryContract, {
          rootEndpoint: "/v1/query/json",
          enrichmentEndpoint: "/v1/enrichment",
          fetch: send,
        })
      : fetchTransport(deliveryContract, {
          endpoint: variant === "C" ? "/v1/query/ndjson" : "/v1/query/json",
          format: variant === "C" ? "ndjson" : "json",
          fetch: send,
        });
  try {
    const response = await transport.open(
      { query: deliveryContract.id, input: deliveryInput, defer: ["delivery"] },
      controller.signal,
    );
    try {
      const reducer = deliveryReducer(true, response.requestId);
      for await (const raw of parseNdjson(response.chunks, {
        maxEventBytes: deliveryContract.limits.maxEventBytes,
        maxResponseBytes: deliveryContract.limits.maxResponseBytes,
        maxEvents: 3,
      })) {
        const event = reducer.accept(raw);
        result.events.push({ type: event.type, atMs: clock() });
        if (event.type === "initial") {
          result.initialParsedMs = clock();
          page = event.page.items;
          observer.root(page);
          result.firstCardsCommitMs = clock();
          observer.phase("Waiting for delivery");
        } else {
          const rows = reducer.group("delivery", deliverySchema);
          if (event.type === "patch" || event.pendingResolution.length) {
            observer.delivery(rows);
            for (const row of rows) {
              ready.add(row.id);
            }
          }
          if (event.type === "complete") {
            result.completeParsedMs = clock();
            result.status = event.status;
            observer.phase(event.status === "full" ? "Complete" : "Partial result");
          }
        }
      }
      reducer.end();
    } finally {
      await response.close();
    }
  } catch (error) {
    const timedOut =
      controller.signal.reason instanceof Error &&
      controller.signal.reason.message === "CLIENT_TIMEOUT";
    const protocol =
      !controller.signal.aborted &&
      !(
        error instanceof TransportInterruption ||
        error instanceof TransportRejection ||
        error instanceof TypeError ||
        (error instanceof Error && error.message === "MISSING_COMPLETE")
      );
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
