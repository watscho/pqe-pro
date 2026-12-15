import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApplication } from "../delivery/server.ts";
import { createSimulator } from "../delivery/simulator.ts";
import { browsers, bundle, checkKeyboardScroll, checkLayout, listen, tabTo } from "./browser.ts";
import { checkContrast } from "./contrast.ts";

const script = await bundle("tests/delivery/browser/panels.ts");
const variants = [
  ["Ordinary JSON", "Run ordinary JSON", "JSON products"],
  ["Progressive NDJSON", "Run progressive NDJSON", "NDJSON products"],
  ["Two requests", "Run two requests", "Two-request products"],
] as const;

async function startComparison(t: TestContext) {
  const simulator = createSimulator();
  const source = await listen(simulator.server);
  const app = createApplication(simulator, source);
  // Supply only the proxy marker for this UI fixture. Real Nginx delivery is tested in test:e2e.
  app.server.prependListener("request", (request, response) => {
    if (request.url?.startsWith("/v1/")) {
      response.setHeader("x-pqe-proxy", "nginx");
    }
  });
  t.after(async () => {
    app.drain();
    app.cancel();
    simulator.release();
    await app.server[Symbol.asyncDispose]();
    await app.waitForIdle();
    await app.close();
    await simulator.server[Symbol.asyncDispose]();
  });
  const origin = await listen(app.server);
  return { origin, simulator };
}

for (const type of browsers) {
  void test(`${type.name()}: delivery comparison controls, announcements, keyboard comparison and contrast`, async (t) => {
    const { origin } = await startComparison(t);
    const browser = await type.launch();
    try {
      const page = await browser.newPage({ reducedMotion: "reduce" });
      page.setDefaultTimeout(5000);
      await page.route(origin + "/app.js", (route) =>
        route.fulfill({ contentType: "text/javascript", body: script }),
      );
      await page.goto(origin);
      await page.getByText(/^Fixture catalog/u).waitFor();
      const controls = page.getByRole("region", { name: "Experiment controls" });
      const profile = controls.getByRole("combobox", { name: "Delivery source" });
      const stop = controls.getByRole("button", { name: "Stop" });
      const compare = controls.getByRole("button", { name: "Compare all" });
      const feedback = controls.getByRole("status");
      const comparison = page.getByRole("region", { name: "Transport comparison" });
      const panels = variants.map(([name, run, products]) => {
        const panel = comparison.getByRole("article", { name, exact: true });
        return {
          action: panel.getByRole("button", { name: run, exact: true }),
          phase: panel.getByRole("status", { name: name + " status", exact: true }),
          list: panel.getByRole("list", { name: products, exact: true }),
        };
      });
      assert.equal(await comparison.getByRole("article").count(), 3);
      assert.equal(await feedback.getAttribute("aria-live"), "polite");
      await checkContrast(page);
      await checkLayout(page);
      await tabTo(page.getByRole("link", { name: /PQE\s*delivery comparison/u }));
      await tabTo(profile);
      await profile.selectOption("fast");
      await feedback.filter({ hasText: "Fast · 5 ms selected" }).waitFor({ state: "attached" });
      await tabTo(controls.getByRole("button", { name: "Release hold" }));
      await tabTo(stop);
      await tabTo(compare);
      for (const { phase } of panels) {
        assert.equal(await phase.textContent(), "Ready");
        assert.equal(await phase.getAttribute("aria-live"), "polite");
      }
      await page.keyboard.press("Enter");
      for (const { action, phase, list } of panels) {
        await phase.filter({ hasText: /^Complete$/u }).waitFor();
        assert.equal(await list.getByRole("listitem").count(), 18);
        await tabTo(action);
      }
      const summary = page.locator("summary").filter({ hasText: "Resource observation" });
      await tabTo(summary);
      await page.keyboard.press("Space");
      const counters = page.getByRole("region", { name: "Resource counters" });
      await counters.waitFor();
      assert.match(await counters.innerText(), /"simulator"/u);
      await checkContrast(page);
      await page.setViewportSize({ width: 320, height: 720 });
      await checkLayout(page);
      await checkContrast(page);
      // The short fixture counters fit even on a phone. Double their text size to
      // exercise the same scrolling path as longer resource names.
      await counters.evaluate((node) => {
        node.style.fontSize = "20px";
      });
      await page.locator('#resource-status[tabindex="0"]').waitFor();
      await tabTo(counters);
      await checkKeyboardScroll(page, "ArrowRight");
      await tabTo(summary, true);
      await page.keyboard.press("Enter");
      await counters.waitFor({ state: "hidden" });
      for (const { action, list } of panels.reverse()) {
        await tabTo(list, true);
        await checkKeyboardScroll(page, "ArrowDown");
        await tabTo(action, true);
      }

      await profile.selectOption("blocked");
      await feedback
        .filter({ hasText: "Hold until released selected" })
        .waitFor({ state: "attached" });
      const progressive = comparison.getByRole("article", { name: "Progressive NDJSON" });
      const phase = progressive.getByRole("status");
      await compare.press("Enter");
      await phase.filter({ hasText: "Waiting for delivery" }).waitFor();
      assert.equal(await progressive.getByText("Delivery pending", { exact: true }).count(), 18);
      await checkContrast(page);
      await tabTo(stop, true);
      await page.keyboard.press("Space");
      await phase.filter({ hasText: "Interrupted" }).waitFor();
      assert.equal(await progressive.getByText("CLIENT_INTERRUPTED", { exact: true }).count(), 18);
      await checkContrast(page);
    } finally {
      await browser.close();
    }
  });
  void test(`${type.name()}: validate catalog images before showing cards without loading remote assets`, async (t) => {
    const { origin, simulator } = await startComparison(t);
    simulator.scenario("fast");
    const browser = await type.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      let externalRequests = 0;
      await page.route("https://**", (route) => {
        externalRequests++;
        return route.abort();
      });
      await page.route(origin + "/app.js", (route) =>
        route.fulfill({ contentType: "text/javascript", body: script }),
      );
      await page.goto(origin);
      await page.getByText(/^Fixture catalog/u).waitFor();

      // Alter only the first image in the response to exercise the browser's own validation.
      const prefix = "https://images.pqe.example/";
      const exact = prefix + "x".repeat(512 - Buffer.byteLength(prefix + "青")) + "青";
      let imageUrl = "";
      let substitutions = 0;
      await page.route(origin + "/v1/query/**", async (route) => {
        const response = await route.fetch();
        try {
          const raw = await response.text();
          const body = raw.replace('"imageUrl":null', () => {
            substitutions++;
            return '"imageUrl":' + JSON.stringify(imageUrl);
          });
          const headers = response.headers();
          delete headers["content-length"];
          delete headers["transfer-encoding"];
          await route.fulfill({ status: response.status(), headers, body });
        } finally {
          await response.dispose();
        }
      });
      for (const candidate of ["https://other.example/1", exact + "x", exact]) {
        imageUrl = candidate;
        const valid = candidate === exact;
        for (const variant of ["B", "C", "D"] as const) {
          const result = await page.evaluate((id) => window.pqeComparison.run(id), variant);
          assert.equal(result.status, valid ? "full" : "protocol_error");
          assert.equal(result.httpRequests, valid && variant === "D" ? 2 : 1);
          const panel = page.locator(`[data-variant="${variant}"]`);
          assert.equal(await panel.locator(".product").count(), valid ? 18 : 0);
          assert.equal(await panel.locator("img").count(), 0);
        }
      }
      assert.equal(substitutions, 9);
      assert.equal(externalRequests, 0);
    } finally {
      await browser.close();
    }
  });
}
