import assert from "node:assert/strict";
import { createElement, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { serializePublicSnapshot } from "@pqe-pro/core/protocol";
import { PqeProvider } from "@pqe-pro/react";
import { Panel, observed } from "./component.mjs";
import { contract, createConsumerClient, initialSnapshot } from "./fixture.mjs";

function render(scope) {
  const client = createConsumerClient(observed, scope);
  const html = renderToString(
    createElement(
      StrictMode,
      null,
      createElement(
        PqeProvider,
        { client: createConsumerClient(observed, "outer") },
        createElement(PqeProvider, { client }, createElement(Panel)),
      ),
    ),
  );
  assert.equal(observed.client, client);
  return { html, store: observed.store };
}

const first = render("first");
const second = render("second");
assert.notEqual(first.store, second.store);
for (const { store } of [first, second]) {
  assert.equal(store.getSnapshot().status, "complete");
  assert.deepEqual(store.diagnostics(), {
    owners: 0,
    subscribers: 0,
    activeRuns: 0,
    waitingRuns: 0,
    notificationPending: false,
  });
}
assert.equal(observed.opens, 0);
const snapshot = serializePublicSnapshot(contract, ["owner"], initialSnapshot());
process.stdout.write(JSON.stringify({ first: first.html, second: second.html, snapshot }) + "\n");
