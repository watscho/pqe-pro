import { createPqeClient } from "../../src/browser/client.ts";
import { searchContract } from "./search-contract.ts";

declare global {
  interface Window {
    /** Runs every input within one turn of the event loop. */
    burst(inputs: readonly string[]): void;
  }
}

/** Without a delay in the address, the mode of the contract decides. */
const delay = new URL(location.href).searchParams.get("delay");
const typing = delay === null ? {} : { delayMs: Number(delay) };
const field = document.querySelector("input");
const status = document.querySelector("[role=status]");
const result = document.querySelector("output");
if (!field || !status || !result) {
  throw new Error("SEARCH_PAGE_INCOMPLETE");
}
const store = createPqeClient({ endpoint: "/v1/query/ndjson", format: "ndjson" }).createStore({
  contract: searchContract,
  groups: [],
  clientBudgetMs: 10000,
});
store.subscribe(() => {
  const snapshot = store.getSnapshot();
  status.textContent = snapshot.error ?? snapshot.status;
  result.textContent = snapshot.execution.initial?.page.items[0]?.title ?? "";
});
field.addEventListener("input", () => {
  store.run({ text: field.value }, typing);
});
field.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    store.run({ text: field.value }, { delayMs: 0 });
  }
});
window.burst = (inputs) => {
  for (const text of inputs) {
    store.run({ text }, typing);
  }
};
