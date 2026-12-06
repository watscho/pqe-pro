import { z } from "zod";
import { createQueryStore } from "@pqe-pro/browser";
import { defineContract, ProgressiveReducer } from "@pqe-pro/core/protocol";
export const contract = defineContract({
  id: "notes.list.v1",
  input: z.strictObject({ size: z.number().int().positive() }),
  base: z.strictObject({ id: z.string(), text: z.string() }),
  groups: { owner: z.strictObject({ name: z.string() }) },
});
export function events(requestId) {
  const meta = { protocolVersion: 1, requestId };
  return [
    {
      ...meta,
      seq: 0,
      type: "initial",
      query: contract.id,
      page: {
        items: [{ id: "note:α", text: "</script><script>globalThis.pwned=true</script>" }],
        pageInfo: { endCursor: null, hasNextPage: false },
      },
      pendingGroups: ["owner"],
    },
    {
      ...meta,
      seq: 1,
      type: "patch",
      group: "owner",
      items: [{ id: "note:α", result: { status: "ready", value: { name: "A" } } }],
    },
    {
      ...meta,
      seq: 2,
      type: "complete",
      status: "full",
      reason: "finished",
      pendingResolution: [],
      summary: { entities: 1, requestedCells: 1, ready: 1, unavailable: 0, error: 0, skipped: 0 },
      elapsedMs: 10,
    },
  ];
}
export function initialSnapshot() {
  const reducer = new ProgressiveReducer(contract, ["owner"], "consumer-ssr");
  events("consumer-ssr").forEach((event) => reducer.accept(event));
  reducer.end();
  return reducer.snapshot;
}

export function createConsumerStore(initial, observed) {
  return createQueryStore({
    contract,
    groups: ["owner"],
    clientBudgetMs: 3000,
    initialSnapshot: initial,
    transport: {
      async open(_request, signal) {
        const requestId = `consumer-${++observed.opens}`;
        return {
          requestId,
          chunks: (async function* () {
            const rows = events(requestId);
            yield new TextEncoder().encode(JSON.stringify(rows[0]) + "\n");
            if (observed.hold) {
              await new Promise((_resolve, reject) => {
                const abort = () => {
                  signal.removeEventListener("abort", abort);
                  observed.aborts++;
                  reject(new Error("CANCELLED"));
                };
                if (signal.aborted) {
                  abort();
                } else {
                  signal.addEventListener("abort", abort, { once: true });
                }
              });
            }
            for (const row of rows.slice(1)) {
              yield new TextEncoder().encode(JSON.stringify(row) + "\n");
            }
          })(),
          async close() {
            observed.closes++;
          },
        };
      },
    },
  });
}
