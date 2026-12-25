// The page of scripts/profile-stages.mjs: a React table that shows one query as it arrives. Its size
// and shape are those of a plain list; a page of your own costs more.
/* global document, location, requestAnimationFrame */
import { createElement as h, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { createPqeClient } from "../dist/exports/browser.js";
import { useQueryStore } from "../dist/exports/react.js";
import { contractOf } from "./profile-modes-contracts.mjs";

const { workload, values } = Object.fromEntries(new URL(location.href).searchParams);
const contract = contractOf(workload, values);
const groups = Object.keys(contract.groups);
const now = () => performance.timeOrigin + performance.now();

/** The moments of the current run, or undefined while nobody looks at them. */
let moments;
const mark = (name) => moments?.push({ name, at: now() });

/** Notes when each piece of the body reaches the page. */
async function observedFetch(input, init) {
  const response = await fetch(input, init);
  if (!moments) {
    return response;
  }
  const pieces = new TransformStream({
    transform(piece, controller) {
      mark("arrived");
      controller.enqueue(piece);
    },
  });
  return new Response(response.body.pipeThrough(pieces), response);
}
const store = createPqeClient({
  endpoint: "/v1/query/ndjson",
  format: "ndjson",
  fetch: observedFetch,
}).createStore({ contract, groups, clientBudgetMs: 20_000 });

function Value({ data }) {
  const price = `${(data.price.amount / 100).toFixed(2)} ${data.price.currency}`;
  const tags = data.tags.map((tag) => h("li", { key: tag }, tag));
  return h("div", null, h("b", null, data.title), h("i", null, price), h("ul", null, tags));
}
function Cell({ row }) {
  return h("td", null, row?.result.status === "ready" ? h(Value, row.result.value) : "…");
}
function Table() {
  const { execution } = useQueryStore(store);
  useLayoutEffect(() => {
    mark("committed");
  }, [execution]);
  const rows = (execution.initial?.page.items ?? []).map((item) => {
    const cells = groups.map((group) => {
      const patch = execution.patches.find((candidate) => candidate.group === group);
      return h(Cell, { key: group, row: patch?.items.find(({ id }) => id === item.id) });
    });
    return h("tr", { key: item.id }, h("td", null, h(Value, item)), cells);
  });
  return h("table", null, h("tbody", null, rows));
}
createRoot(document.getElementById("app")).render(h(Table));
store.subscribe(() => {
  mark("accepted");
  // The first task after the next frame. The browser has painted by then.
  requestAnimationFrame(() => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => mark("painted");
    port2.postMessage(null);
  });
});

/** Runs the query once. With `observe` it also returns the moments of every piece. */
globalThis.runOnce = async (observe) => {
  moments = observe ? [] : undefined;
  await store.run(null).settled;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const { status, error, rejection, execution } = store.getSnapshot();
  return { status, error, rejection, requestId: execution.initial?.requestId, moments };
};
