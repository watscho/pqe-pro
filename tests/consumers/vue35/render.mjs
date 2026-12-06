import assert from "node:assert/strict";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { serializePublicSnapshot } from "@pqe-pro/core/protocol";
import { Panel, observed } from "./component.mjs";
import { contract, initialSnapshot } from "./fixture.mjs";

const first = await renderToString(createSSRApp(Panel));
const firstStore = observed.store;
const second = await renderToString(createSSRApp(Panel));
assert.notEqual(firstStore, observed.store);
for (const store of [firstStore, observed.store]) {
  assert.equal(store.getSnapshot().status, "complete");
  assert.deepEqual(store.diagnostics(), {
    owners: 0,
    subscribers: 0,
    activeRuns: 0,
    notificationPending: false,
  });
}
assert.equal(observed.opens, 0);
const snapshot = serializePublicSnapshot(contract, ["owner"], initialSnapshot());
process.stdout.write(JSON.stringify({ first, second, snapshot }) + "\n");
