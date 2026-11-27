import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { parseNdjson } from "../../src/protocol/byte-parser.ts";
import { ProtocolReducer } from "../../src/protocol/reducer.ts";
import {
  aggregatedSchema,
  enrichmentSchema,
  initialSchema,
  validateBatch,
} from "../../src/protocol/catalog.ts";

export const base = "http://127.0.0.1:9680";
export const input = {
  protocolVersion: 1,
  query: "products.list.v1",
  input: { categoryId: "chairs", sort: "newest", deliveryContextId: "demo-home" },
  defer: ["delivery"],
};
export const workerBase = (slot: number) => `${base}/w/${slot}`;
async function* chunks(response: Response): AsyncGenerator<Uint8Array<ArrayBuffer>, void, unknown> {
  const reader = response.body?.getReader();
  assert.ok(reader);
  let done = false;
  try {
    while (true) {
      const value = await reader.read();
      if (value.done) {
        done = true;
        return;
      }
      yield value.value;
    }
  } finally {
    if (!done) {
      await reader.cancel().catch(() => {
        /* Explicit no-op: this callback has no owned work. */
      });
    }
    reader.releaseLock();
  }
}
async function boundedJson(response: Response): Promise<unknown> {
  let length = 0;
  const data: Uint8Array[] = [];
  for await (const chunk of chunks(response)) {
    length += chunk.byteLength;
    if (length > 524288) {
      throw new Error("BODY_LIMIT");
    }
    data.push(chunk);
  }
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of data) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(joined));
}
export async function query(variant: "B" | "C" | "D", url = base) {
  const signal = AbortSignal.timeout(1500);
  const start = performance.now();
  const upstreams: string[] = [];
  let calls = 0;
  const send = async (path: string, body: unknown, accept: string) => {
    calls++;
    const response = await fetch(url + path, {
      method: "POST",
      headers: { accept, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    assert.equal(response.headers.get("x-pqe-proxy"), "nginx");
    upstreams.push(response.headers.get("x-pqe-upstream") ?? "");
    assert.equal(response.status, 200);
    return response;
  };
  const response = await send(
    variant === "C" ? "/api/pqe/v1/query" : "/api/pqe/v1/query-json",
    variant === "D" ? { ...input, defer: [] } : input,
    variant === "C" ? "application/x-ndjson" : "application/json",
  );
  const id = response.headers.get("x-request-id");
  assert.ok(id);
  const reducer = new ProtocolReducer(variant !== "D", id);
  if (variant === "C") {
    for await (const event of parseNdjson(chunks(response), {
      maxEventBytes: 65536,
      maxResponseBytes: 524288,
      maxEvents: 6,
    })) {
      reducer.accept(event);
    }
  } else {
    const value = aggregatedSchema.parse(await boundedJson(response));
    reducer.accept(value.initial);
    value.patches.forEach((item) => reducer.accept(item));
    reducer.accept(value.complete);
  }
  reducer.end();
  assert.equal(reducer.snapshot.initial?.page.items[0]?.name, "Aeris chair");
  assert.equal(reducer.snapshot.completion?.status, "full");
  if (variant === "D") {
    const ids = reducer.snapshot.initial?.page.items.map((item) => item.id);
    assert.ok(ids);
    const extra = await send(
      "/api/lab/enrich",
      { ids, deliveryContextId: "demo-home" },
      "application/json",
    );
    const result = enrichmentSchema.parse(await boundedJson(extra));
    validateBatch(result.items, ids);
    assert.equal(result.status, "full");
  }
  return { variant, status: "full", calls, durationMs: performance.now() - start, upstreams };
}
export async function cohort(count: number, rate: number) {
  const started = performance.now();
  const pending = new Set<Promise<void>>();
  const results: Awaited<ReturnType<typeof query>>[] = [];
  const errors: unknown[] = [];
  let peak = 0;
  let lag = 0;
  for (let index = 0; index < count; index++) {
    const due = started + (index * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    lag = Math.max(lag, performance.now() - due);
    assert.ok(pending.size < 64);
    const variant = (["B", "C", "D"] as const)[index % 3];
    assert.ok(variant);
    const task = query(variant)
      .then((value) => {
        results.push(value);
      })
      .catch((error: unknown) => {
        errors.push(error);
      })
      .finally(() => pending.delete(task));
    pending.add(task);
    peak = Math.max(peak, pending.size);
  }
  await Promise.all(pending);
  if (errors.length) {
    throw new AggregateError(errors, "FLEET_HTTP_FAILURE");
  }
  assert.equal(results.length, count);
  return {
    offered: count,
    rate,
    elapsedMs: performance.now() - started,
    peakInFlight: peak,
    maxStartLagMs: lag,
    results,
  };
}
export async function stream(slot: number) {
  const controller = new AbortController();
  const response = await fetch(workerBase(slot) + "/api/pqe/v1/query", {
    method: "POST",
    headers: { accept: "application/x-ndjson", "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const id = response.headers.get("x-request-id");
  assert.ok(id);
  const reducer = new ProtocolReducer(true, id);
  const iterator = parseNdjson(chunks(response), {
    maxEventBytes: 65536,
    maxResponseBytes: 524288,
    maxEvents: 6,
  });
  const first = await iterator.next();
  assert.equal(first.done, false);
  reducer.accept(initialSchema.parse(first.value));
  let finished = false;
  return {
    async finish() {
      try {
        for await (const event of iterator) {
          reducer.accept(event);
        }
        reducer.end();
        finished = true;
        return reducer.snapshot;
      } finally {
        if (!finished) {
          controller.abort();
        }
        await iterator.return();
      }
    },
    async cancel() {
      controller.abort();
      await iterator.return().catch(() => {
        /* Explicit no-op: this callback has no owned work. */
      });
    },
  };
}
