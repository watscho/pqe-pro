import {
  launchQualificationBrowser,
  closeQualificationBrowser,
  referenceBrowserSession,
} from "./qualification/reference-browser.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { platform, release, arch, cpus, totalmem } from "node:os";
import { driverVersion } from "./observed-versions.mjs";
import { claimRunLock } from "./run-lock.mjs";
import { stockBrowser, useStockBrowsers } from "../tests/e2e/ci.ts";

process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(".cache/playwright");
const { chromium } = await import("@playwright/test");
const baseUrl = process.env.PQE_BENCH_URL ?? "http://127.0.0.1:9080";
const samples = Number(process.env.PQE_BENCH_SAMPLES ?? 30);
if (!Number.isSafeInteger(samples) || samples < 3 || samples > 300) {
  throw new Error("Samples must be 3..300");
}
// Only the reference host has the patched reference browser. CI measures with the stock browser of
// Playwright, says so in the report and never writes into the directory of the reference results.
const stock = useStockBrowsers();
const directory = `artifacts/delivery/${stock ? "benchmark-stock" : "benchmark"}`;
const launch = () =>
  stock ? chromium.launch({ headless: true }) : launchQualificationBrowser(chromium);
const close = (owned) => (stock ? owned.close() : closeQualificationBrowser(owned));

async function stockBrowserSession() {
  const lock = await claimRunLock("benchmark-stock-playwright");
  return {
    before: stockBrowser,
    async finish() {
      await lock.release();
      return stockBrowser;
    },
  };
}

const browserSession = await (stock ? stockBrowserSession() : referenceBrowserSession());
let browser;
try {
  const health = await fetch(`${baseUrl}/health`);
  if (!health.ok || health.headers.get("x-pqe-proxy") !== "nginx") {
    throw new Error("Start npm run dev; benchmark requires the Nginx route");
  }
  const healthBody = await health.json();
  const expectedSource = process.env.PQE_BENCH_SOURCE ?? "postgres";
  if (healthBody.source !== expectedSource) {
    throw new Error(
      `Expected ${expectedSource} catalog, got ${healthBody.source}; refusing a mislabeled benchmark`,
    );
  }
  await fetch(`${baseUrl}/__test/release`, { method: "POST" });
  await fetch(`${baseUrl}/__test/scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profile: "slow" }),
  });
  browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(baseUrl);
  const run = (variant) => page.evaluate((value) => window.pqeComparison.run(value), variant);
  const variants = ["B", "C", "D"];
  for (let warmup = 0; warmup < 3; warmup++) {
    for (const variant of variants) {
      await run(variant);
    }
  }
  const before = await (await fetch(`${baseUrl}/__test/status`)).json();
  const results = [];
  for (let round = 0; round < samples; round++) {
    for (let offset = 0; offset < variants.length; offset++) {
      results.push(await run(variants[(round + offset) % variants.length]));
    }
    if ((round + 1) % 5 === 0) {
      process.stdout.write(`[pqe] benchmark ${round + 1}/${samples} rounds\n`);
    }
  }
  const after = await (await fetch(`${baseUrl}/__test/status`)).json();
  const quantile = (values, percentile) =>
    [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * percentile) - 1)] ??
    null;
  const distribution = (values) => ({
    minimum: quantile(values, 0),
    p25: quantile(values, 0.25),
    median: quantile(values, 0.5),
    p75: quantile(values, 0.75),
    p95: quantile(values, 0.95),
    maximum: quantile(values, 1),
  });
  const summary = variants.map((variant) => {
    const rows = results.filter((row) => row.variant === variant);
    const initial = rows.map((row) => row.firstCardsCommitMs).filter((value) => value !== null);
    const complete = rows.map((row) => row.completeParsedMs).filter((value) => value !== null);
    return {
      variant,
      samples: rows.length,
      full: rows.filter((row) => row.status === "full").length,
      firstCardsMs: distribution(initial),
      completeMs: distribution(complete),
      httpRequests: rows.reduce((sum, row) => sum + row.httpRequests, 0),
    };
  });
  const counterDelta = Object.fromEntries(
    Object.keys(after.counters).map((key) => [key, after.counters[key] - before.counters[key]]),
  );
  const postgresDelta =
    after.catalog.kind === "postgres"
      ? Object.fromEntries(
          Object.keys(after.catalog.counters).map((key) => [
            key,
            after.catalog.counters[key] - before.catalog.counters[key],
          ]),
        )
      : null;
  const generated = new Date();
  const userDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tbilisi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(generated);
  const dateLabel = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tbilisi",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(generated);
  const driver = await driverVersion();
  const report = {
    generatedAt: generated.toISOString(),
    driver,
    userDate,
    timezone: "Asia/Tbilisi",
    node: process.version,
    browser: await browser.version(),
    referenceBrowser: browserSession.before,
    os: `${platform()} ${release()} ${arch()}`,
    host: {
      processor: cpus()[0]?.model ?? "unknown",
      processors: cpus().length,
      memoryGiB: Math.round(totalmem() / 1024 ** 3),
      runnerImage: process.env.ImageVersion ?? null,
    },
    baseUrl,
    nginxHeader: health.headers.get("x-pqe-proxy"),
    catalog: after.catalog,
    postgresDelta,
    profile: "slow",
    artificialRootDelayMs: after.catalog.kind === "postgres" ? 0 : 25,
    deliveryDelayMs: 600,
    clientBudgetMs: 1500,
    warmupRunsPerVariant: 3,
    sequential: true,
    order: "rotate B/C/D by round",
    samplesPerVariant: samples,
    summary,
    counterDelta,
    finalResources: after.active,
    simulator: after.simulator,
    pageErrors,
    results,
    limitations: [
      after.catalog.kind === "postgres"
        ? `Real local PostgreSQL ${String(after.catalog.serverVersion)} with seeded synthetic data and fixed test identity`
        : "Fixture catalog and fixed local demo identity",
      stock
        ? "Stock Playwright Chromium on a shared CI runner: compare the variants of one run, not the times of two runs"
        : "The patched reference Chromium of the reference host",
      "Local HTTP/1.1 Nginx route, not a production CDN/WAF topology",
      "Delivery remains a same-process HTTP simulator, not a real provider",
      "Closed-loop sequential development benchmark, not load/capacity or SLO qualification",
      "DOM commit is not paint or image readiness",
      "CPU/request, peak memory, confidence intervals and repeated traffic envelopes are not qualified",
    ],
  };
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/benchmark.json`, JSON.stringify(report, null, 2) + "\n");
  const fmt = (value) => (value === null ? "n/a" : value.toFixed(1));
  const table = [
    ["First cards", "firstCardsMs"],
    ["Complete", "completeMs"],
  ]
    .flatMap(([label, field]) =>
      summary.map(
        (row) =>
          `| ${label} | ${row.variant} | ${row.samples} | ${row.full} | ${Object.values(row[field]).map(fmt).join(" | ")} | ${row.httpRequests} |`,
      ),
    )
    .join("\n");
  const markdown = `# Local ${after.catalog.kind} browser/proxy comparison\n\nDate: ${dateLabel} (Asia/Tbilisi). Generated at ${report.generatedAt}.\n\nB = ordinary JSON; C = progressive NDJSON; D = root JSON followed by independently authorized enrichment by ID.\n\nExecuted in ${stock ? "stock Playwright" : "the reference"} Chromium ${report.browser}, Node ${report.node}, ${report.os}, ${report.host.processors} × ${report.host.processor} with ${report.host.memoryGiB} GiB, through ${baseUrl} with the verified Nginx response header. Catalog: ${after.catalog.kind}${after.catalog.kind === "postgres" ? ` ${after.catalog.serverVersion}, ${driver}, direct read-only/RLS connection` : ""}. Artificial root delay: ${report.artificialRootDelayMs} ms. HTTP simulator delay: 600 ms. Shared client end-to-end budget: 1500 ms. Three warmup runs per variant; ${samples} sequential measured rounds per variant, with order rotated each round.\n\nTimes in milliseconds from the start of the request.\n\n| Measure | Variant | Samples | Full | Minimum | p25 | Median | p75 | p95 | Maximum | HTTP requests |\n|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n${table}\n\nMeasured application counter deltas: ${JSON.stringify(counterDelta)}. PostgreSQL deltas: ${JSON.stringify(postgresDelta)}. Both D boundaries and reauthorization are included. Final local resources: ${JSON.stringify(after.active)}. Final catalog pool: ${JSON.stringify(after.catalog)}. Browser page errors: ${pageErrors.length}.\n\nThe latch E2E proves ordering independently of these timings. This is no production SLO, capacity claim, statistical C/D superiority or architecture sign-off. The earlier fixture run is preserved separately; its artificial 25 ms root delay prevents attributing the between-stage difference solely to PostgreSQL.\n\n## Evidence limits\n\n${report.limitations.map((value) => `- ${value}`).join("\n")}\n\nRaw observations: [benchmark.json](benchmark.json).\n`;
  await writeFile(`${directory}/benchmark.md`, markdown);
  await page.screenshot({ path: `${directory}/comparison.png`, fullPage: true });
  const archive = `${directory}/${after.catalog.kind}`;
  await mkdir(archive, { recursive: true });
  if (after.catalog.kind === "postgres") {
    await writeFile(`${archive}/benchmark.json`, JSON.stringify(report, null, 2) + "\n");
    await writeFile(`${archive}/benchmark.md`, markdown);
    await page.screenshot({ path: `${archive}/comparison.png`, fullPage: true });
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  if (pageErrors.length || results.some((row) => row.status !== "full")) {
    process.exitCode = 1;
  }
} finally {
  try {
    if (browser) {
      await close(browser);
    }
  } finally {
    const verification = await browserSession.finish();
    await mkdir(directory, { recursive: true });
    await writeFile(
      `${directory}/${stock ? "stock-browser" : "benchmark-reference-browser"}.json`,
      JSON.stringify(verification, null, 2) + "\n",
    );
  }
}
