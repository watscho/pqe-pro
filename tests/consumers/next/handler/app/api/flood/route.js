// The response stream of `pqe.fetch` with more data than the buffers of a connection hold. A query
// cannot return that much, so this route writes through the same class.
import { WebExchange } from "../../../node_modules/@pqe-pro/node/dist/execution/presentation/node/web-exchange.js";
import { systemClock } from "@pqe-pro/node";

const flood = (globalThis.testFlood ??= { writes: 0, failedAfterMs: null });

export async function POST(request) {
  const exchange = new WebExchange(request, "/flood", systemClock);
  exchange.start(200, { "cache-control": "no-store, no-transform" });
  void (async () => {
    const chunk = new Uint8Array(65536);
    let last = performance.now();
    try {
      while (flood.writes < 2048) {
        last = performance.now();
        await exchange.write(chunk, 250);
        flood.writes++;
      }
      await exchange.finish(100);
    } catch {
      flood.failedAfterMs = performance.now() - last;
    }
  })();
  return exchange.response;
}
export const GET = () => Response.json(flood);
