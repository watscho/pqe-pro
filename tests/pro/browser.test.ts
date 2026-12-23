import {
  launchQualificationBrowser,
  closeQualificationBrowser,
} from "../../scripts/qualification/reference-browser.ts";
import { browserArtifactFor } from "../../scripts/qualification/reference-browser-contract.ts";
import { isCiComponentMode } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readdir, writeFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit, expect, type Page } from "@playwright/test";
import { z } from "zod";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { rawHttps } from "./http-client.ts";
import { proxyFixture } from "./proxy-fixture.ts";
import { trustedProxyBrowser } from "./trusted-browser.ts";
import { failureDiagnosticPrefix } from "./failure-diagnostic.ts";

const metricsSchema = z.object({
  resources: z.object({
    owned: z.number(),
    memoryBytes: z.number(),
    quarantine: z.number(),
    postgres: z.object({
      active: z.number(),
      debt: z.number(),
      businessByKind: z.record(z.string(), z.number()),
    }),
    delivery: z.object({ businessRequests: z.number() }),
    physical: z.object({ active: z.number(), debt: z.number() }),
  }),
});

async function waitForBarrier(signals: string, expected: number): Promise<void> {
  await expect
    .poll(
      async () => (await readdir(signals)).filter((name) => name.startsWith("entered-")).length,
      { timeout: 800, intervals: [5, 10, 20] },
    )
    .toBe(expected);
}

async function rowIds(page: Page): Promise<(string | null)[]> {
  return await Promise.all(
    (await page.locator("#rows tr").all()).map((row) => row.getAttribute("data-entity-id")),
  );
}

/** Asset loading and page errors of one view, before it receives the bearer token. */
function observeView(page: Page, variant: string) {
  const started = performance.now();
  const events: string[] = [];
  let open = true;
  const record = (event: string) => {
    if (open && events.length < 24) {
      events.push(`${(performance.now() - started).toFixed(0)}ms ${event}`);
    }
  };
  const path = (url: string) => new URL(url).pathname.slice(0, 80);
  page.on("response", (response) => {
    record(`${response.status()} ${path(response.url())}`);
  });
  page.on("requestfinished", (request) => {
    record(`finished ${path(request.url())}`);
  });
  page.on("requestfailed", (request) => {
    record(`failed ${path(request.url())} ${request.failure()?.errorText ?? "unknown"}`);
  });
  page.on("pageerror", (error) => {
    record(`page error ${error.message.slice(0, 200)}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      record(`console error ${message.text().slice(0, 200)}`);
    }
  });
  page.on("crash", () => {
    record("page crashed");
  });
  return {
    variant,
    events,
    loaded() {
      record("load event");
    },
    /** From here on a message could repeat the token, so nothing more is recorded. */
    stop() {
      record("rendered");
      open = false;
    },
  };
}

async function openBrowser(name: "chrome" | "chromium" | "webkit") {
  if (name === "chrome") {
    return await trustedProxyBrowser();
  }
  const browser = await launchQualificationBrowser(name === "chromium" ? chromium : webkit);
  try {
    // The existing reference B/C/D run uses an isolated context with local TLS bypass.
    const context = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: "reduce" });
    const version = browser.version();
    return {
      version,
      artifact: browserArtifactFor(name, version),
      context,
      async close() {
        try {
          await context.close();
        } finally {
          await closeQualificationBrowser(browser);
        }
      },
    };
  } catch (error) {
    await closeQualificationBrowser(browser);
    throw error;
  }
}

void test(
  "compiled reference UI: real HTTPS Nginx B/C/D, cancellation and four-group tenant isolation",
  { timeout: 90000 },
  async (t) => {
    const hosted = isCiComponentMode();
    const fixture = await applicationFixture("pg17", {
      ...applicationCoreOptions,
      deliveryBarrier: true,
    });
    let proxy: Awaited<ReturnType<typeof proxyFixture>> | undefined;
    const views: ReturnType<typeof observeView>[] = [];

    try {
      const worker = await fixture.launch();
      proxy = await proxyFixture(worker.origin, fixture.ca);
      const directory = resolve(
        hosted ? "artifacts/ci-proxy-browser" : "artifacts/pro-browser",
        new Date().toISOString().replaceAll(":", "-"),
      );
      await mkdir(directory, { recursive: true });
      const outcomes: unknown[] = [];
      const metrics = async () =>
        metricsSchema.parse(
          await fixture.call(
            worker.origin,
            "/metrics",
            undefined,
            `Bearer ${worker.metricsCredential}`,
          ),
        );

      const targets = hosted ? (["chrome"] as const) : (["chromium", "webkit"] as const);
      for (const name of targets) {
        const authorization = await fixture.token(1);
        const browser = await openBrowser(name);
        const { context } = browser;
        const pages = new Map<string, Page>();
        const errors: string[] = [];
        const requests: string[] = [];
        const proxyHeaders: string[] = [];

        try {
          for (const variant of ["B", "C", "D"]) {
            const page = await context.newPage();
            pages.set(variant, page);
            page.on("pageerror", () => errors.push("PAGE_ERROR"));
            page.on("console", (message) => {
              if (message.type() === "error") {
                errors.push("CONSOLE_ERROR");
              }
            });
            page.on("request", (request) => {
              const path = new URL(request.url()).pathname;
              if (path.startsWith("/v1/")) {
                requests.push(path);
              }
            });
            page.on("response", (response) => {
              if (new URL(response.url()).pathname.startsWith("/v1/")) {
                proxyHeaders.push(response.headers()["x-pqe-proxy"] ?? "");
              }
            });
            const view = observeView(page, variant);
            views.push(view);
            await page.goto(proxy.origin);
            view.loaded();
            await page.locator("#variant").selectOption(variant);
            view.stop();
            await page.locator("#authorization").fill(authorization);
            await page.locator("#context-id").fill("destination-1");
            await expect(page.locator("#run")).toBeEnabled();
          }

          const baseline = await metrics();
          const previousMarkers = (await readdir(fixture.provider.signals)).filter((entry) =>
            entry.startsWith("entered-"),
          ).length;
          await Promise.all([...pages.values()].map((page) => page.locator("#run").click()));
          await waitForBarrier(fixture.provider.signals, previousMarkers + 3);
          const json = pages.get("B");
          const progressive = pages.get("C");
          const split = pages.get("D");
          assert.ok(json && progressive && split);

          await expect(json.locator("#rows tr")).toHaveCount(0);
          await expect(progressive.locator("#rows tr")).toHaveCount(18);
          await expect(split.locator("#rows tr")).toHaveCount(18);
          await expect(progressive.locator('[data-group="delivery"]').first()).toHaveText(
            "Loading…",
          );
          await expect(split.locator('[data-group="delivery"]').first()).toHaveText("Loading…");
          await writeFile(join(fixture.provider.signals, "release"), "release\n", {
            flag: "wx",
            mode: 0o600,
          });

          for (const page of pages.values()) {
            await expect(page.locator("#status")).toHaveText("complete");
            await expect(page.locator("#rows tr")).toHaveCount(18);
            await expect(page.locator('[data-group="delivery"]').first()).toHaveText(
              JSON.stringify({ estimatedDays: 1, feeMinor: "450", currency: "GEL" }),
            );
            await expect(page.locator("#full-ms")).not.toHaveText("—");
          }
          const ids = await rowIds(progressive);
          assert.equal(new Set(ids).size, 18);
          assert.deepEqual(await rowIds(json), ids);
          assert.deepEqual(await rowIds(split), ids);
          assert.deepEqual(
            requests.sort(),
            ["/v1/enrichment", "/v1/query/json", "/v1/query/json", "/v1/query/ndjson"].sort(),
          );
          assert.deepEqual(proxyHeaders, ["nginx", "nginx", "nginx", "nginx"]);
          const completed = await metrics();
          const before = baseline.resources.postgres.businessByKind;
          const after = completed.resources.postgres.businessByKind;
          assert.equal((after.root ?? 0) - (before.root ?? 0), 3);
          assert.equal((after.authorization ?? 0) - (before.authorization ?? 0), 4);
          assert.equal((after.group ?? 0) - (before.group ?? 0), 3);
          assert.equal(
            completed.resources.delivery.businessRequests -
              baseline.resources.delivery.businessRequests,
            3,
          );

          // A new run is cancelled while its real remote operation owns the private barrier.
          // The split view was the last tab opened. Activate the progressive view before
          // starting the timed request so its pointer action gets foreground animation frames.
          await progressive.bringToFront();
          assert.equal(await progressive.evaluate(() => document.visibilityState), "visible");
          await unlink(join(fixture.provider.signals, "release"));
          await progressive.locator("#run").click();
          await waitForBarrier(fixture.provider.signals, previousMarkers + 4);
          const cancel = progressive.locator("#cancel");
          assert.equal(await progressive.locator("#status").textContent(), "running");
          assert.equal(await cancel.isEnabled(), true);
          await cancel.click();
          await expect(progressive.locator("#status")).toHaveText("cancelled");
          await expect.poll(async () => (await metrics()).resources.owned).toBe(0);

          // Changing the host identity replaces and disposes the old store before a new domain run.
          const secondTenant = await fixture.token(2);
          await progressive.locator("#authorization").fill(secondTenant);
          await progressive.locator("#domain").selectOption("work");
          await progressive.locator("#context-id").fill("board-2");
          await progressive.locator("#run").click();
          await expect(progressive.locator("#status")).toHaveText("complete");
          await expect(progressive.locator("#rows tr")).toHaveCount(18);
          assert.ok((await rowIds(progressive)).every((id) => /^WK-[0-9]{6}$/u.test(id ?? "")));
          for (const group of ["activity", "owners", "labels", "audit"]) {
            assert.equal(await progressive.locator(`[data-group="${group}"]`).count(), 18);
            assert.equal(
              await progressive
                .locator(`[data-group="${group}"]`)
                .allTextContents()
                .then((values) => values.some((value) => value.includes("Loading…"))),
              false,
            );
          }
          await progressive.screenshot({
            path: join(directory, `${name}-desktop.png`),
            mask: [progressive.locator("#authorization")],
            fullPage: true,
          });
          await progressive.setViewportSize({ width: 390, height: 844 });
          const body = await progressive.locator("body").boundingBox();
          assert.ok(body && body.width <= 390);
          await progressive.screenshot({
            path: join(directory, `${name}-mobile.png`),
            mask: [progressive.locator("#authorization")],
            fullPage: true,
          });

          const isolated = await metrics();
          // The API client is independent of the browser profile and verifies the proxy CA.
          const denied = await rawHttps(proxy.origin, "/v1/query/json", proxy.ca, {
            headers: { authorization: secondTenant, "x-tenant-id": "tenant-1" },
            deadlineMs: 2000,
            body: JSON.stringify({
              protocolVersion: 1,
              query: "work-items.list.v1",
              input: { boardId: "board-1", pageSize: 18 },
              defer: [],
            }),
          });
          assert.equal(denied.status, 403);
          assert.equal(denied.headers["x-pqe-proxy"], "nginx");
          assert.equal(denied.headers["content-type"], "application/problem+json");
          assert.equal(
            z.object({ code: z.literal("FORBIDDEN") }).parse(denied.body).code,
            "FORBIDDEN",
          );
          const rejected = await metrics();
          assert.equal(
            rejected.resources.postgres.businessByKind.root,
            isolated.resources.postgres.businessByKind.root,
          );

          const final = await metrics();
          assert.equal(final.resources.owned, 0);
          assert.equal(final.resources.memoryBytes, 0);
          assert.equal(final.resources.quarantine, 0);
          assert.equal(final.resources.postgres.active, 0);
          assert.equal(final.resources.postgres.debt, 0);
          assert.equal(final.resources.physical.active, 0);
          assert.equal(final.resources.physical.debt, 0);
          assert.deepEqual(errors, []);
          outcomes.push({
            browser: name,
            browserVersion: browser.version,
            artifact: browser.artifact,
            passed: true,
            bcdRequests: 4,
            rootCalls: 3,
            authorizationCalls: 4,
            providerCalls: 3,
            cleanup: final.resources,
          });
        } finally {
          try {
            await writeFile(join(fixture.provider.signals, "release"), "release\n", {
              mode: 0o600,
            });
          } finally {
            await browser.close();
          }
        }
        await unlink(join(fixture.provider.signals, "release"));
      }
      await writeFile(
        join(directory, "results.json"),
        JSON.stringify(
          {
            outcomes,
            scope: hosted
              ? "Hosted Chrome with isolated leaf trust, Nginx HTTPS, compiled worker, PostgreSQL 17 and a private delivery barrier."
              : "Real compiled worker, PostgreSQL17/TLS, durable provider and Nginx HTTPS; private qualification barrier replaces simulated latency. Certificate verification is bypassed in the isolated browser context for this loopback profile; upstream and PostgreSQL verify the project CA.",
          },
          null,
          2,
        ) + "\n",
      );
      process.stdout.write(`[pqe] HTTPS browser evidence: ${directory}\n`);
    } catch (error) {
      t.diagnostic(
        failureDiagnosticPrefix +
          JSON.stringify({
            views: views.map(({ variant, events }) => ({ variant, events })),
            proxy: await proxy?.errorLog(),
          }),
      );
      throw error;
    } finally {
      try {
        await proxy?.close();
      } finally {
        await fixture.close();
      }
    }
  },
);
