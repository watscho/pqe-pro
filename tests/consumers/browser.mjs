import { createElement, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { Panel, observed } from "./component.mjs";
const target = document.getElementById("app");
if (!target) {
  throw new Error("MISSING_APP");
}
const root = hydrateRoot(
  target,
  createElement(
    StrictMode,
    null,
    createElement(Panel, {
      initial: JSON.parse(document.getElementById("pqe-hydration")?.textContent ?? "null"),
    }),
  ),
);
window.pqeQualification = {
  snapshot: () => ({
    opens: observed.opens,
    closes: observed.closes,
    aborts: observed.aborts,
    state: observed.store?.getSnapshot().status,
    diagnostics: observed.store?.diagnostics(),
  }),
  hold: () => {
    observed.hold = true;
  },
  unmount: () => root.unmount(),
};
