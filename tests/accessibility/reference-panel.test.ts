import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import {
  browsers,
  bundle,
  checkFocus,
  checkKeyboardScroll,
  checkLayout,
  listen,
  tabTo,
} from "./browser.ts";
import { checkContrast } from "./contrast.ts";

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

const panel = await bundle("tests/accessibility/reference-panel.tsx");
const workspace = await bundle("src/reference/browser.tsx");
const page = await readFile("infra/reference/index.html", "utf8");
const styles = await readFile("infra/reference/styles.css", "utf8");

let scenario: Scenario = "complete";
const held = new Set<ServerResponse>();
const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  } else if (request.method === "GET" && request.url === "/panel") {
    response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(page.replace("/app.js", "/panel.js"));
  } else if (request.method === "GET" && request.url === "/panel.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(panel);
  } else if (request.method === "GET" && request.url === "/styles.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8" }).end(styles);
  } else if (request.method === "GET" && request.url === "/app.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(workspace);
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
const origin = await listen(server);

test.after(async () => {
  for (const response of held) {
    response.destroy();
  }
  await new Promise<void>((done, fail) => {
    server.close((error) => (error ? fail(error) : done()));
  });
});

for (const type of browsers) {
  const name = type.name();
  void test(`${name}: workspace labels, tab order, contrast and narrow layout`, async () => {
    const browser = await type.launch();
    try {
      const tab = await browser.newPage();
      tab.setDefaultTimeout(5000);
      await tab.goto(origin);
      const controls = tab.getByRole("region", { name: "Query controls" });
      const domain = controls.getByRole("combobox", { name: "Domain", exact: true });
      const delivery = controls.getByRole("combobox", { name: "Delivery", exact: true });
      const identity = controls.getByLabel("Host-issued bearer token", { exact: true });
      const run = tab.getByRole("button", { name: "Run query" });
      await domain.waitFor();
      assert.equal(await identity.getAttribute("type"), "password");
      assert.equal(
        await controls.getByRole("textbox", { name: "Authorized delivery context" }).count(),
        1,
      );
      assert.equal(await run.isDisabled(), true);
      await checkContrast(tab);
      await checkLayout(tab);
      await tabTo(domain);
      await domain.selectOption("work");
      const board = controls.getByRole("textbox", { name: "Authorized board", exact: true });
      await tabTo(delivery);
      await tabTo(identity);
      await tab.keyboard.type("example");
      assert.equal(await run.isDisabled(), true);
      await tabTo(board);
      await tab.keyboard.type("example");
      await tabTo(run);
      assert.equal(await run.isEnabled(), true);
      await tabTo(board, true);
      await tab.setViewportSize({ width: 320, height: 720 });
      await checkLayout(tab);
      await checkContrast(tab);
      const table = tab.getByRole("table", { name: "Query results" });
      assert.equal(await table.getByRole("columnheader").count(), 5);
      await tabTo(run);
      await tabTo(tab.getByRole("region", { name: "Scrollable results" }));
      await checkKeyboardScroll(tab, "ArrowRight");
    } finally {
      await browser.close();
    }
  });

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
      await tab.goto(origin + "/panel");
      await statusIs("idle");
      assert.equal(await status.count(), 1);
      assert.equal(await status.getAttribute("aria-live"), "polite");
      assert.equal(await run.isEnabled(), true);
      assert.equal(await cancel.isDisabled(), true);
      await run.click();
      await statusIs("complete");
      assert.equal(await tab.getByRole("alert").count(), 0);
      assert.equal(await cancel.isDisabled(), true);

      await checkContrast(tab);
      scenario = "rejected";
      await run.click();
      await statusIs("error");
      const alert = tab.getByRole("alert");
      await alert.waitFor({ timeout: 5000 });
      assert.equal(await alert.count(), 1);
      assert.equal((await alert.textContent())?.trim(), "REJECTED");

      await checkContrast(tab);
      scenario = "held";
      await run.click();
      await statusIs("running");
      assert.equal(await tab.getByRole("alert").count(), 0);
      await cancel.click();
      await statusIs("cancelled");
      assert.equal(await cancel.isDisabled(), true);

      await run.focus();
      await tab.keyboard.press("Enter");
      await statusIs("running");
      await tabTo(cancel);
      await tab.keyboard.press("Space");
      await statusIs("cancelled");
      await checkFocus(run);

      await tab.keyboard.press("Enter");
      await tab.getByRole("cell", { name: "Loading…" }).waitFor({ timeout: 5000 });
      await tabTo(cancel);
      for (const response of held) {
        response.end(events.slice(1).map(line).join(""));
      }
      await statusIs("complete");
      await checkFocus(run);

      await context.close();
    } finally {
      await browser.close();
    }
  });
}
