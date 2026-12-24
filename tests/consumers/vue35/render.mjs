import assert from "node:assert/strict";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { serializePublicSnapshot } from "@pqe-pro/core/protocol";
import { PqeProvider } from "@pqe-pro/vue";
import { Panel, observed } from "./component.mjs";
import { contract, createConsumerClient, initialSnapshot } from "./fixture.mjs";

async function render(scope) {
  const client = createConsumerClient(observed, scope);
  const outer = createConsumerClient(observed, "outer");
  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(
          PqeProvider,
          { client: outer },
          {
            default: () => h(PqeProvider, { client }, { default: () => h(Panel) }),
          },
        ),
    }),
  );
  assert.equal(observed.client, client);
  return { html, store: observed.store };
}

const first = await render("first");
const second = await render("second");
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
