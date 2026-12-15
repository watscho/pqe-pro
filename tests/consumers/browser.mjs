import { createElement, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { PqeProvider } from "@pqe-pro/react";
import { createConsumerClient } from "./fixture.mjs";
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
    createElement(
      PqeProvider,
      { client: createConsumerClient(observed, "outer") },
      createElement(
        PqeProvider,
        { client: createConsumerClient(observed, "browser") },
        createElement(Panel, {
          initial: JSON.parse(document.getElementById("pqe-hydration")?.textContent ?? "null"),
        }),
      ),
    ),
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
  sendInitial: () => observed.sendInitial(),
  unmount: () => root.unmount(),
};
