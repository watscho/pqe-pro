import { createElement, useState } from "react";
import { useQueryStore, useOwnedQuery, usePqeClient } from "@pqe-pro/react";
import { contract, initialSnapshot } from "./fixture.mjs";
export const observed = { opens: 0, closes: 0, aborts: 0, hold: false, store: null, client: null };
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
  const client = usePqeClient();
  const { store, snapshot } = useOwnedQuery(() =>
    client.createStore({
      contract,
      groups: ["owner"],
      clientBudgetMs: 3000,
      initialSnapshot: initial,
      previousData: true,
    }),
  );
  observed.client = client;
  observed.store = store;
  const visible = (snapshot.previousData ?? snapshot.execution).initial;
  return createElement(
    "main",
    null,
    createElement("p", { id: "status", "data-generation": snapshot.generation }, snapshot.status),
    createElement(
      "p",
      { id: "text", "data-request": visible?.requestId, "aria-busy": !!snapshot.previousData },
      visible?.page.items[0]?.text ?? "",
    ),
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
