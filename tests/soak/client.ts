import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { parseNdjson } from "../../src/protocol/byte-parser.ts";
import { ProtocolReducer } from "../../src/protocol/reducer.ts";
import { aggregatedSchema, enrichmentSchema, validateBatch } from "../../src/protocol/catalog.ts";
import { parseBoundedJson } from "../../src/shared/application/bounded-json.ts";
import { profile, type RequestResult, type Variant } from "./contracts.ts";

const base = "http://127.0.0.1:9580";
const body = {
  protocolVersion: 1,
  query: "products.list.v1",
  input: { categoryId: "chairs", sort: "newest", deliveryContextId: "demo-home" },
  defer: ["delivery"],
};
async function* chunks(response: Response): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader();
  assert.ok(reader);
  let finished = false;
  try {
    while (true) {
      const value = await reader.read();
      if (value.done) {
        finished = true;
        return;
      }
      yield value.value;
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {
        /* Explicit no-op: this callback has no owned work. */
      });
    }
    reader.releaseLock();
  }
}
async function json(response: Response): Promise<unknown> {
  const buffers: Uint8Array[] = [];
  let size = 0;
  for await (const value of chunks(response)) {
    size += value.byteLength;
    if (size > 524_288) {
      throw new Error("BODY_LIMIT");
    }
    buffers.push(value);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const value of buffers) {
    data.set(value, offset);
    offset += value.byteLength;
  }
  return parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(data), {
    maxDepth: 12,
    maxKeys: 4096,
    maxArrayItems: 200,
  });
}
export async function request(
  variant: Variant,
  plannedCancel: boolean,
  startLagMs: number,
): Promise<RequestResult> {
  const start = performance.now();
  const controller = new AbortController();
  let calls = 0;
  let status = 0;
  let cancelFired = false;
  let kind: "planned" | "deadline" | null = null;
  const cancel = plannedCancel
    ? setTimeout(() => {
        kind = "planned";
        cancelFired = true;
        controller.abort(new Error("SOAK_PLANNED_CANCEL"));
      }, profile.cancelAfterMs)
    : undefined;
  const deadline = setTimeout(() => {
    kind = "deadline";
    controller.abort(new Error("SOAK_CLIENT_DEADLINE"));
  }, profile.clientBudgetMs);
  const result = (outcome: RequestResult["outcome"], code = ""): RequestResult => ({
    variant,
    plannedCancel,
    cancelFired,
    outcome,
    httpCalls: calls,
    status,
    durationMs: performance.now() - start,
    startLagMs,
    code,
  });
  const send = async (path: string, value: unknown, accept: string) => {
    calls++;
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { accept, "content-type": "application/json" },
      body: JSON.stringify(value),
      signal: controller.signal,
    });
    status = response.status;
    assert.equal(response.headers.get("x-pqe-proxy"), "nginx");
    return response;
  };
  try {
    const response = await send(
      variant === "C" ? "/api/pqe/v1/query" : "/api/pqe/v1/query-json",
      variant === "D" ? { ...body, defer: [] } : body,
      variant === "C" ? "application/x-ndjson" : "application/json",
    );
    if (!response.ok) {
      await json(response);
      return result("rejected", `HTTP_${response.status}`);
    }
    const id = response.headers.get("x-request-id");
    assert.ok(id);
    const reducer = new ProtocolReducer(variant !== "D", id);
    if (variant === "C") {
      for await (const event of parseNdjson(chunks(response), {
        maxEventBytes: 65_536,
        maxResponseBytes: 524_288,
        maxEvents: 6,
      })) {
        reducer.accept(event);
      }
    } else {
      const value = aggregatedSchema.parse(await json(response));
      reducer.accept(value.initial);
      value.patches.forEach((patch) => reducer.accept(patch));
      reducer.accept(value.complete);
    }
    reducer.end();
    const completion = reducer.snapshot.completion;
    assert.ok(completion);
    assert.equal(completion.summary.entities, 18);
    assert.equal(completion.summary.error, 0);
    if (completion.status === "failed") {
      return result("unexpected_error", "FAILED_COMPLETION");
    }
    if (variant !== "D") {
      if (performance.now() - start >= profile.clientBudgetMs) {
        return result("unexpected_error", "LATE_COMPLETION");
      }
      return result(completion.status);
    }
    const ids = reducer.snapshot.initial?.page.items.map((item) => item.id);
    assert.ok(ids);
    const extra = await send(
      "/api/lab/enrich",
      { ids, deliveryContextId: "demo-home" },
      "application/json",
    );
    if (!extra.ok) {
      await json(extra);
      return result("rejected", `HTTP_${extra.status}`);
    }
    const value = enrichmentSchema.parse(await json(extra));
    validateBatch(value.items, ids);
    assert.ok(value.items.every((item) => item.result.status !== "error"));
    if (performance.now() - start >= profile.clientBudgetMs) {
      return result("unexpected_error", "LATE_COMPLETION");
    }
    return result(value.status);
  } catch (error) {
    const aborted =
      error === controller.signal.reason ||
      (error instanceof Error && (error.name === "AbortError" || error.name === "TypeError"));
    if (controller.signal.aborted && kind === "planned" && aborted) {
      return result("cancelled");
    }
    return result(
      "unexpected_error",
      kind === "deadline" ? "CLIENT_DEADLINE" : error instanceof Error ? error.name : "UNKNOWN",
    );
  } finally {
    clearTimeout(cancel);
    clearTimeout(deadline);
  }
}
