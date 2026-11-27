import { createElement, useState } from "react";
import { createQueryStore } from "progressive-query-engine/browser";
import { useQueryStore, useOwnedQuery } from "progressive-query-engine/react";
import { contract, events, initialSnapshot } from "./fixture.mjs";
export const observed = { opens: 0, closes: 0, aborts: 0, hold: false, store: null };
function Subscription({ store }) {
  const snapshot = useQueryStore(store);
  return createElement("small", { id: "subscription" }, snapshot.status);
}
export function Panel({ initial = initialSnapshot() }) {
  const [child, setChild] = useState(true);
  const { store, snapshot } = useOwnedQuery(() =>
    createQueryStore({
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
    }),
  );
  observed.store = store;
  return createElement(
    "main",
    null,
    createElement("p", { id: "status" }, snapshot.status),
    createElement("p", { id: "text" }, snapshot.execution.initial?.page.items[0]?.text ?? ""),
    createElement(
      "button",
      {
        id: "refresh",
        onClick: () => {
          void store.run({ size: 1 }).settled;
        },
      },
      "Refresh",
    ),
    createElement("button", { id: "toggle", onClick: () => setChild(false) }, "Remove subscriber"),
    child ? createElement(Subscription, { store }) : null,
  );
}
