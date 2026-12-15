import { test, expect, type APIRequestContext } from "@playwright/test";
import { deliveryStatusSchema } from "../delivery/status.ts";
import { readSnapshot, readEnrichment, enrichmentRequest } from "../delivery/protocol.ts";
import type { RunResult, Variant } from "../delivery/browser/compare.ts";

declare global {
  interface Window {
    deliveryPolicyViolations: number;
    pqeComparison: {
      run(variant: Variant): Promise<RunResult>;
      results(): readonly (RunResult | null)[];
    };
  }
}

async function readStatus(request: APIRequestContext) {
  return deliveryStatusSchema.parse(await (await request.get("/__test/status")).json());
}

test.beforeEach(async ({ page, request }) => {
  await request.post("/__test/release");
  await expect.poll(async () => (await readStatus(request)).simulator.active).toBe(0);
  await page.addInitScript(() => {
    window.deliveryPolicyViolations = 0;
    document.addEventListener("securitypolicyviolation", () => {
      window.deliveryPolicyViolations++;
    });
  });
  const navigation = await page.goto("/");
  expect(navigation?.headers()["x-pqe-proxy"]).toBe("nginx");
  await expect(page.locator("#route-status")).toContainText("Nginx");
  const health = await request.get("/health");
  expect(health.ok()).toBe(true);
  expect(health.headers()["x-pqe-proxy"]).toBe("nginx");
  expect(await health.json()).toMatchObject({ source: "postgres" });
});
test.afterEach(async ({ page, request }, info) => {
  await request.post("/__test/release");
  expect(await page.pageErrors()).toHaveLength(0);
  expect(await page.evaluate(() => window.deliveryPolicyViolations), "CSP violations").toBe(0);
  const errors = (await page.consoleMessages()).filter((message) => message.type() === "error");
  expect(errors.length, "browser console errors").toBe(0);
  const failures = (await page.requests()).filter((entry) => entry.failure());
  if (info.tags.includes("@cancel")) {
    // Replacement and Stop can each abort one in-flight stream.
    expect(failures.length).toBeLessThanOrEqual(2);
    for (const entry of failures) {
      expect(entry.method()).toBe("POST");
      expect(new URL(entry.url()).pathname).toBe("/v1/query/ndjson");
      expect(entry.failure()?.errorText).toMatch(/abort|cancel/iu);
    }
  } else {
    expect(failures.length, "failed browser requests").toBe(0);
  }
});

test("Nginx delivers visible initial cards while JSON remains blocked on the same group latch", async ({
  page,
  request,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await request.post("/__test/scenario", { data: { profile: "blocked" } });
  const progressive = page.evaluate(() => window.pqeComparison.run("C"));
  const json = page.evaluate(() => window.pqeComparison.run("B"));
  const c = page.locator('[data-variant="C"]');
  const b = page.locator('[data-variant="B"]');
  await expect(c.locator(".product")).toHaveCount(18);
  await expect(c.locator('[data-state="pending"]')).toHaveCount(18);
  await expect.poll(async () => (await readStatus(request)).simulator.active).toBe(2);
  await expect(b.locator(".product")).toHaveCount(0);
  await request.post("/__test/release");
  const [cResult, bResult] = await Promise.all([progressive, json]);
  expect(cResult.status).toBe("full");
  expect(bResult.status).toBe("full");
  expect(cResult.firstCardsCommitMs).toBeLessThan(bResult.firstCardsCommitMs ?? 0);
  expect(cResult.events.map((event) => event.type)).toEqual(["initial", "patch", "complete"]);
  await expect(c.locator('[data-state="ready"]')).toHaveCount(18);
  expect(
    await c
      .locator(".product")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-id"))),
  ).toEqual(
    await b
      .locator(".product")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-id"))),
  );
  expect(errors).toEqual([]);
  if (info.project.name === "chromium") {
    await page.screenshot({ path: info.outputPath("delivery-desktop.png"), fullPage: true });
  }
});

test("two-request control reauthorizes IDs, renders root early, and selects root once", async ({
  page,
  request,
}) => {
  await request.post("/__test/scenario", { data: { profile: "blocked" } });
  const before = (await readStatus(request)).counters;
  const running = page.evaluate(() => window.pqeComparison.run("D"));
  await expect(page.locator('[data-variant="D"] .product')).toHaveCount(18);
  await expect.poll(async () => (await readStatus(request)).simulator.active).toBe(1);
  await request.post("/__test/release");
  const result = await running;
  expect(result.httpRequests).toBe(2);
  expect(result.status).toBe("full");
  const after = (await readStatus(request)).counters;
  expect(after.rootCalls - before.rootCalls).toBe(1);
  expect(after.preparationCalls - before.preparationCalls).toBe(1);
  expect(after.deliveryCalls - before.deliveryCalls).toBe(1);
  const denied = await request.post("/v1/enrichment", {
    headers: { accept: "application/json" },
    data: enrichmentRequest(["00000000-0000-4000-8000-999999999999"]),
  });
  expect(denied.status()).toBe(403);
  expect((await readStatus(request)).counters.deliveryCalls).toBe(after.deliveryCalls);
  await request.post("/__test/scenario", { data: { profile: "fast" } });
  const ids = ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000001"];
  const reversed = await request.post("/v1/enrichment", {
    headers: { accept: "application/json" },
    data: enrichmentRequest(ids),
  });
  expect(reversed.status()).toBe(200);
  const supplement = readEnrichment(
    await reversed.json(),
    ids,
    reversed.headers()["x-pqe-request-id"],
  );
  expect(
    supplement.items.map((item) =>
      item.result.status === "ready" ? item.result.value.feeMinor : null,
    ),
  ).toEqual(["600", "500"]);
});

test("group deadline closes pending cells while local cleanup does not claim remote cancellation", async ({
  page,
  request,
}) => {
  await request.post("/__test/scenario", { data: { profile: "blocked" } });
  const result = await page.evaluate(() => window.pqeComparison.run("C"));
  expect(result.status).toBe("partial");
  await expect(page.locator('[data-variant="C"] .product')).toHaveCount(18);
  await expect(page.locator('[data-variant="C"] [data-state="error"]')).toHaveCount(18);
  await expect(page.locator('[data-variant="C"] .delivery').first()).toHaveText("GROUP_TIMEOUT");
  await expect.poll(async () => (await readStatus(request)).active.delivery).toBe(0);
  const snapshot = await readStatus(request);
  expect(snapshot.simulator.active).toBe(1);
  expect(snapshot.counters.unknownRemoteOutcomes).toBeGreaterThan(0);
  await request.post("/__test/release");
});

test("invalid batch is atomic and never renders a partial ready group", async ({
  page,
  request,
}) => {
  await request.post("/__test/scenario", { data: { profile: "invalid" } });
  const result = await page.evaluate(() => window.pqeComparison.run("C"));
  expect(result.status).toBe("partial");
  expect(result.events.map((event) => event.type)).toEqual(["initial", "patch", "complete"]);
  await expect(page.locator('[data-variant="C"] .delivery')).toHaveText(
    Array<string>(18).fill("INVALID_RESULT"),
  );
  await expect(page.locator('[data-variant="C"] [data-state="ready"]')).toHaveCount(0);
  await expect(page.locator('[data-variant="C"] [data-state="error"]')).toHaveCount(18);
});

test(
  "cancel and generation replacement preserve the latest page and release local capacity",
  { tag: "@cancel" },
  async ({ page, request }) => {
    await request.post("/__test/scenario", { data: { profile: "blocked" } });
    const previous = page.evaluate(() => window.pqeComparison.run("C"));
    await expect(page.locator('[data-variant="C"] .product')).toHaveCount(18);
    const current = page.evaluate(() => window.pqeComparison.run("C"));
    expect((await previous).status).toBe("interrupted");
    await expect(page.locator('[data-variant="C"] .phase')).toHaveText("Waiting for delivery");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect((await current).status).toBe("interrupted");
    await expect(page.locator('[data-variant="C"] [data-state="pending"]')).toHaveCount(0);
    await expect(page.locator('[data-variant="C"] [data-state="client_error"]')).toHaveCount(18);
    await expect
      .poll(async () => (await readStatus(request)).active)
      .toEqual({
        preparations: 0,
        executions: 0,
        catalog: 0,
        delivery: 0,
        quarantine: 0,
        catalogOperations: 0,
      });
  },
);

test("mobile workspace stays within the viewport and all transports complete", async ({
  page,
  request,
}, info) => {
  await request.post("/__test/scenario", { data: { profile: "fast" } });
  await page.setViewportSize({ width: 390, height: 844 });
  const results = await page.evaluate(() =>
    Promise.all((["B", "C", "D"] as const).map((variant) => window.pqeComparison.run(variant))),
  );
  expect(results.every((result) => result.status === "full")).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  if (info.project.name === "chromium") {
    await page.screenshot({ path: info.outputPath("delivery-mobile.png"), fullPage: true });
  }
});

test("HTTP boundary rejects malformed or unauthorized requests before source work", async ({
  request,
}) => {
  const before = (await readStatus(request)).counters;
  const path = "/v1/query/ndjson";
  const headers = { "content-type": "application/json", accept: "application/x-ndjson" };
  const valid = {
    protocolVersion: 1,
    query: "products.list.v1",
    input: { categoryId: "chairs", pageSize: 18, sort: "newest", deliveryContextId: "demo-home" },
    defer: ["delivery"],
  };
  for (const data of [
    JSON.stringify({ ...valid, unexpected: true }),
    JSON.stringify({ ...valid, defer: ["delivery", "delivery"] }),
    JSON.stringify({ ...valid, input: { ...valid.input, pageSize: "18" } }),
    '{"query":"products.list.v1","query":"products.list.v1"}',
  ]) {
    const response = await request.post(path, { headers, data });
    expect(response.status()).toBe(400);
    expect(response.headers()["content-type"]).toContain("application/problem+json");
  }
  const unsupported = await request.post(path, {
    headers: { ...headers, accept: "text/plain" },
    data: valid,
  });
  expect(unsupported.status()).toBe(406);
  const foreignHost = await request.get("/__test/status", {
    headers: { host: "untrusted.example" },
  });
  expect(foreignHost.status()).toBe(403);
  const unauthorized = await request.post(path, {
    headers,
    data: { ...valid, input: { ...valid.input, deliveryContextId: "foreign-home" } },
  });
  expect(unauthorized.status()).toBe(403);
  const after = (await readStatus(request)).counters;
  expect(after.rootCalls).toBe(before.rootCalls);
  expect(after.deliveryCalls).toBe(before.deliveryCalls);
});

test("public tenant headers cannot override the trusted PostgreSQL scope", async ({ request }) => {
  await request.post("/__test/scenario", { data: { profile: "fast" } });
  const response = await request.post("/v1/query/json", {
    headers: {
      accept: "application/json",
      "x-tenant-id": "10000000-0000-4000-8000-000000000002",
      "x-principal-id": "demo-reader-b",
    },
    data: {
      protocolVersion: 1,
      query: "products.list.v1",
      input: { categoryId: "chairs", sort: "newest" },
      defer: [],
    },
  });
  expect(response.status()).toBe(200);
  const body = readSnapshot(await response.json(), false, response.headers()["x-pqe-request-id"]);
  expect(body.initial.page.items[0]?.name).toBe("Aeris chair");
  expect(body.initial.page.items[0]?.priceMinor).toBe("12000");
  const status = await readStatus(request);
  expect(status.catalog).toMatchObject({ kind: "postgres", debt: 0 });
});
