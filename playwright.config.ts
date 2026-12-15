import { referenceChromiumLaunchOptions } from "./scripts/qualification/reference-browser.ts";
import { referenceBrowser } from "./scripts/qualification/reference-browser-contract.ts";
import { stockBrowser, useStockBrowsers } from "./tests/e2e/ci.ts";
import { defineConfig } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const stock = useStockBrowsers();
const evidenceDirectory = join(
  "artifacts/e2e",
  `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`,
);

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: stock
    ? "./tests/e2e/ci-setup.ts"
    : "./scripts/qualification/browser-global-setup.ts",
  metadata: stock
    ? { ...stockBrowser }
    : {
        referenceBrowser,
        referenceBrowserReceiptPath: join(evidenceDirectory, "reference-browser.json"),
      },
  forbidOnly: stock,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 15_000,
  expect: { timeout: 4000 },
  reporter: [
    [
      stock
        ? "./tests/e2e/ci-reporter.ts"
        : "./scripts/qualification/reference-browser-reporter.ts",
    ],
    ["list"],
    ["json", { outputFile: join(evidenceDirectory, "results.json") }],
  ],
  outputDir: join(evidenceDirectory, "output"),
  use: {
    baseURL: "http://127.0.0.1:9180",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        ...(stock ? {} : { launchOptions: referenceChromiumLaunchOptions }),
      },
    },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: "npm run dev",
    url: "http://127.0.0.1:9180/health",
    env: { PQE_PORT: "9180", PQE_CATALOG: "postgres" },
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
