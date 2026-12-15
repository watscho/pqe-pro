import type { AuthorizedCatalogContext } from "./inputs.ts";
import type { DeliveryProvider } from "./repository.ts";
import type { Gate, Metrics, FixtureContext } from "./fixtures.ts";
import { FixtureError } from "./fixtures.ts";
import { parseBoundedJson } from "../../src/shared/application/bounded-json.ts";

/** Local-I/O capacity only. Aborting fetch is not a remote cancellation ack. */
export class HttpDelivery implements DeliveryProvider {
  readonly capacityScope = "local_io";
  #url: string;
  #gate: Gate;
  #metrics: Metrics;
  constructor(baseUrl: string, gate: Gate, metrics: Metrics) {
    const url = new URL("/batch", baseUrl);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") {
      throw new Error("SIMULATOR_MUST_BE_LOOPBACK");
    }
    this.#url = url.href;
    this.#gate = gate;
    this.#metrics = metrics;
  }
  async batch(
    ids: readonly string[],
    context: FixtureContext<AuthorizedCatalogContext>,
  ): Promise<unknown> {
    if (!context.authorized.deliveryContext) {
      throw new FixtureError("FORBIDDEN", 403);
    }
    const lease = this.#gate.tryAcquire();
    if (!lease) {
      throw new FixtureError("OVERLOADED", 503);
    }
    this.#metrics.increment("deliveryCalls");
    let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
    let fullyRead = false;
    let dispatched = false;
    try {
      context.signal.throwIfAborted();
      dispatched = true;
      const response = await fetch(this.#url, {
        method: "POST",
        redirect: "error",
        signal: context.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ids,
          destinationToken: context.authorized.deliveryContext.providerDestinationToken,
        }),
      });
      if (
        !response.ok ||
        !response.headers.get("content-type")?.startsWith("application/json") ||
        !response.body
      ) {
        await response.body?.cancel();
        throw new FixtureError("UPSTREAM_ERROR", 502);
      }
      reader = response.body.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          fullyRead = true;
          break;
        }
        size += chunk.value.byteLength;
        if (size > 131_072) {
          throw new FixtureError("INVALID_RESULT", 502);
        }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return parseBoundedJson(text, { maxDepth: 12, maxKeys: 4096, maxArrayItems: 100 });
      } catch {
        throw new FixtureError("INVALID_RESULT", 502);
      }
    } catch (error) {
      if (dispatched && !fullyRead) {
        this.#metrics.increment("unknownRemoteOutcomes");
        context.onRemoteUnknown?.();
      }
      if (context.signal.aborted) {
        throw context.signal.reason;
      }
      if (error instanceof FixtureError) {
        throw error;
      }
      throw new FixtureError("UPSTREAM_ERROR", 502);
    } finally {
      if (reader) {
        if (!fullyRead) {
          await reader.cancel().catch(() => {
            /* Explicit no-op: this callback has no owned work. */
          });
        }
        reader.releaseLock();
      }
      lease.release();
    }
  }
}
