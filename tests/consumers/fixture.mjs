import { z } from "zod";
import { createPqeClient } from "@pqe-pro/browser";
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

export function createConsumerClient(observed, scope) {
  const endpoint = `/pqe/${scope}`;
  return createPqeClient({
    endpoint,
    format: "ndjson",
    headers: () => ({ "x-pqe-test-scope": scope }),
    async fetch(url, init) {
      if (url !== endpoint || new Headers(init.headers).get("x-pqe-test-scope") !== scope) {
        throw new Error("WRONG_CLIENT_CONFIGURATION");
      }
      const requestId = `consumer-${++observed.opens}`;
      const [initial, ...rest] = events(requestId);
      const encode = (value) => new TextEncoder().encode(JSON.stringify(value) + "\n");
      let abort;
      return new Response(
        new ReadableStream({
          start(controller) {
            if (observed.hold) {
              observed.sendInitial = () => {
                observed.sendInitial = undefined;
                controller.enqueue(encode(initial));
              };
              abort = () => {
                observed.sendInitial = undefined;
                observed.aborts++;
                observed.closes++;
                controller.error(init.signal.reason);
              };
              if (init.signal.aborted) {
                abort();
              } else {
                init.signal.addEventListener("abort", abort, { once: true });
              }
              return;
            }
            controller.enqueue(encode(initial));
            for (const row of rest) {
              controller.enqueue(encode(row));
            }
            controller.close();
            observed.closes++;
          },
          cancel() {
            observed.sendInitial = undefined;
            if (abort) {
              init.signal.removeEventListener("abort", abort);
            }
            observed.closes++;
          },
        }),
        {
          headers: {
            "content-type": "application/x-ndjson",
            "x-pqe-protocol-version": "1",
            "x-pqe-request-id": requestId,
          },
        },
      );
    },
  });
}
