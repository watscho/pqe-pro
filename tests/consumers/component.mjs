import { createElement, useState } from "react";
import { useQueryStore, useOwnedQuery } from "@pqe-pro/react";
import { createConsumerStore, initialSnapshot } from "./fixture.mjs";
export const observed = { opens: 0, closes: 0, aborts: 0, hold: false, store: null };
function Subscription({ store }) {
  const snapshot = useQueryStore(store);
  return createElement(
    "small",
    { id: "subscription", "data-generation": snapshot.generation },
    snapshot.status,
  );
}
export function Panel({ initial = initialSnapshot() }) {
  const [child, setChild] = useState(true);
  const { store, snapshot } = useOwnedQuery(() => createConsumerStore(initial, observed));
  observed.store = store;
  return createElement(
    "main",
    null,
    createElement("p", { id: "status", "data-generation": snapshot.generation }, snapshot.status),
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
