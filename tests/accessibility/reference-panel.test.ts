import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { build } from "esbuild";

// The reference query panel in stock Chromium and WebKit, checked through the accessibility tree:
// controls by role and name, status announced through a polite live region, errors as alerts.
// The browsers come from `.cache/playwright`, installed by `playwright install chromium webkit`.

process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(".cache/playwright");
const { chromium, webkit } = await import("playwright");

type Scenario = "complete" | "rejected" | "held";

const requestId = "accessibility-1";
const meta = { protocolVersion: 1, requestId };
const initial = {
  ...meta,
  seq: 0,
  type: "initial",
  query: "notes.list.v1",
  page: {
    items: [{ id: "note:1", text: "First note" }],
    pageInfo: { endCursor: null, hasNextPage: false },
  },
  pendingGroups: ["owner"],
};
const events = [
  initial,
  {
    ...meta,
    seq: 1,
    type: "patch",
    group: "owner",
    items: [{ id: "note:1", result: { status: "ready", value: { name: "A" } } }],
  },
  {
    ...meta,
    seq: 2,
    type: "complete",
    status: "full",
    reason: "finished",
    pendingResolution: [],
    summary: { entities: 1, requestedCells: 1, ready: 1, unavailable: 0, error: 0, skipped: 0 },
    elapsedMs: 5,
  },
];
const line = (value: unknown) => JSON.stringify(value) + "\n";

const bundled = await build({
  entryPoints: [resolve("tests/accessibility/reference-panel.tsx")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"' },
});
const script = bundled.outputFiles[0]?.text;
assert.ok(script);
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Query panel</title></head><body><main id="app"></main><script type="module" src="/app.js"></script></body></html>`;

let scenario: Scenario = "complete";
const held = new Set<ServerResponse>();
const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  } else if (request.method === "GET" && request.url === "/app.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(script);
  } else if (request.method === "POST" && request.url === "/v1/query/ndjson") {
    request.resume();
    if (scenario === "rejected") {
      response
        .writeHead(503, {
          "content-type": "application/problem+json",
          "x-pqe-request-id": requestId,
        })
        .end(
          JSON.stringify({
            type: "about:blank",
            title: "Overloaded",
            status: 503,
            code: "OVERLOADED",
            requestId,
          }),
        );
      return;
    }
    response.writeHead(200, {
      "content-type": "application/x-ndjson",
      "x-pqe-request-id": requestId,
      "x-pqe-protocol-version": "1",
    });
    if (scenario === "complete") {
      response.end(events.map(line).join(""));
      return;
    }
    // Held: the initial event, then an open body until the client cancels or the test ends.
    held.add(response);
    response.on("close", () => held.delete(response));
    response.write(line(initial));
  } else {
    response.writeHead(404).end();
  }
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

test.after(async () => {
  for (const response of held) {
    response.destroy();
  }
  await new Promise<void>((done, fail) => {
    server.close((error) => (error ? fail(error) : done()));
  });
});

for (const [name, type] of [
  ["chromium", chromium],
  ["webkit", webkit],
] as const) {
  void test(`${name}: the query panel exposes its controls, status and errors by role`, async () => {
    const browser = await type.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const tab = await context.newPage();
      const run = tab.getByRole("button", { name: "Run query", exact: true });
      const cancel = tab.getByRole("button", { name: "Cancel", exact: true });
      const status = tab.getByRole("status");
      const statusIs = (text: string) =>
        status.filter({ hasText: new RegExp(`^${text}$`, "u") }).waitFor({ timeout: 5000 });

      scenario = "complete";
      await tab.goto(origin);
      await statusIs("idle");
      assert.equal(await status.count(), 1);
      assert.equal(await status.getAttribute("aria-live"), "polite");
      assert.equal(await run.isEnabled(), true);
      assert.equal(await cancel.isDisabled(), true);
      await run.click();
      await statusIs("complete");
      assert.equal(await tab.getByRole("alert").count(), 0);
      assert.equal(await cancel.isDisabled(), true);

      scenario = "rejected";
      await run.click();
      await statusIs("error");
      const alert = tab.getByRole("alert");
      await alert.waitFor({ timeout: 5000 });
      assert.equal(await alert.count(), 1);
      assert.equal((await alert.textContent())?.trim(), "REJECTED");

      scenario = "held";
      await run.click();
      await statusIs("running");
      assert.equal(await tab.getByRole("alert").count(), 0);
      await cancel.click();
      await statusIs("cancelled");
      assert.equal(await cancel.isDisabled(), true);

      await context.close();
    } finally {
      await browser.close();
    }
  });
}
