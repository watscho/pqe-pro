import assert from "node:assert/strict";
import test from "node:test";
import { deliveryCoverage, useStockBrowsers } from "./e2e/ci.ts";

const hosted = {
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
  RUNNER_OS: "Linux",
};
const stock = { ...hosted, PQE_E2E_BROWSER: "playwright" };

void test("delivery E2E keeps the reference browser unless hosted Linux CI explicitly opts in", () => {
  assert.equal(useStockBrowsers({}, "darwin"), false);
  assert.equal(useStockBrowsers({ ...hosted, CI: "true" }, "linux"), false);
  assert.equal(useStockBrowsers(stock, "linux"), true);
  assert.throws(() => useStockBrowsers(stock, "darwin"), /INVALID_DELIVERY_E2E_BROWSER_MODE/u);
});

void test("delivery E2E rejects an ambiguous browser mode or a qualification parent", () => {
  for (const override of [
    { PQE_E2E_BROWSER: "" },
    { PQE_E2E_BROWSER: "chromium" },
    { GITHUB_ACTIONS: "false" },
    { RUNNER_OS: "macOS" },
    { RUNNER_ENVIRONMENT: "self-hosted" },
    { PQE_PRO_QUALIFICATION_SET: "component" },
    { PQE_REFERENCE_BROWSER_GUARD: "" },
  ]) {
    assert.throws(
      () => useStockBrowsers({ ...stock, ...override }, "linux"),
      /INVALID_DELIVERY_E2E_BROWSER_MODE/u,
    );
  }
});

void test("delivery E2E requires the same successful journeys once in each browser", () => {
  const chromium = { title: "initial", browser: "chromium", passed: true };
  const webkit = { ...chromium, browser: "webkit" };
  assert.deepEqual(deliveryCoverage([chromium, webkit]), {
    complete: true,
    chromium: 1,
    webkit: 1,
    total: 2,
  });
  for (const journeys of [
    [],
    [chromium],
    [webkit],
    [chromium, { ...webkit, title: "mobile" }],
    [chromium, { ...webkit, passed: false }],
    [chromium, webkit, chromium, webkit],
    [chromium, webkit, { ...webkit, browser: "other" }],
  ]) {
    assert.equal(deliveryCoverage(journeys).complete, false);
  }
});
