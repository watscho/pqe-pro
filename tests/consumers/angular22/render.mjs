import assert from "node:assert/strict";
import "@angular/compiler";
import {
  bootstrapApplication,
  provideClientHydration,
  withNoHttpTransferCache,
} from "@angular/platform-browser";
import { provideServerRendering, renderApplication } from "@angular/platform-server";
import { providePqeClient } from "@pqe-pro/angular";
import { serializePublicSnapshot } from "@pqe-pro/core/protocol";
import { contract, createConsumerClient, initialSnapshot } from "../fixture.mjs";
import { initialSnapshotToken, observed, Panel } from "./panel.mjs";

const initial = initialSnapshot();
const serialized = serializePublicSnapshot(contract, ["owner"], initial);
const document = `<!doctype html><html><head></head><body><pqe-test-app></pqe-test-app><script id="pqe-hydration" type="application/json">${serialized}</script><script type="module" src="/app.js"></script></body></html>`;
async function render(scope) {
  const client = createConsumerClient(observed, scope);
  const html = await renderApplication(
    (context) =>
      bootstrapApplication(
        Panel,
        {
          providers: [
            provideServerRendering(),
            provideClientHydration(withNoHttpTransferCache()),
            providePqeClient(client),
            { provide: initialSnapshotToken, useValue: initial },
          ],
        },
        context,
      ),
    { document, url: "http://127.0.0.1/", allowedHosts: ["127.0.0.1"] },
  );
  assert.equal(observed.client, client);
  assert.equal(observed.store.getSnapshot().status, "complete");
  assert.deepEqual(observed.store.diagnostics(), {
    owners: 0,
    subscribers: 0,
    activeRuns: 0,
    waitingRuns: 0,
    notificationPending: false,
  });
  return { html, store: observed.store };
}
const first = await render("first");
const second = await render("second");
assert.notEqual(first.store, second.store);
assert.equal(first.html, second.html);
assert.equal(observed.opens, 0);
process.stdout.write(JSON.stringify(first.html) + "\n");
