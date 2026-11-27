import { build } from "esbuild";
import type { Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Agent, request } from "node:https";
import { proxyFixture, referenceProxyProtocol } from "../proxy-fixture.ts";
import { guardProfile } from "../profiles.mjs";
import { attemptResultSchema, limits, type Attempt } from "./model.ts";
import type { BrowserHarness } from "./browser-contract.ts";
import { trustedChromium } from "../trusted-browser.ts";
import { BrowserObservationError, type BrowserObservationCode } from "./browser-errors.ts";
import {
  BrowserHttpObservations,
  browserObservationSnapshot,
  browserObservationsClean,
  type BrowserObservationSnapshot,
} from "./browser-http-observation.ts";
declare const window: { readonly pqeQualification: BrowserHarness };

export async function browserDriver(
  workers: readonly { readonly origin: string }[],
  workerCa: string,
  token: (tenant: number) => Promise<string>,
  recordObservations?: (value: BrowserObservationSnapshot) => Promise<void>,
) {
  if (workers.length !== 3) {
    throw new Error("THREE_WORKERS_REQUIRED");
  }
  const directory = resolve(".runtime/native-ssr-assets", randomUUID());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await build({
    entryPoints: ["tests/pro/performance/browser-entry.tsx"],
    outfile: join(directory, "performance.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2023",
    sourcemap: false,
  });
  await writeFile(
    join(directory, "index.html"),
    '<!doctype html><meta charset="utf-8"><title>PQE qualification client</title><script type="module" src="/performance.js"></script>',
    { flag: "wx", mode: 0o600 },
  );
  const proxies: Awaited<ReturnType<typeof proxyFixture>>[] = [];
  const pages: Page[] = [];
  const errors: BrowserObservationCode[] = [];
  const observations: BrowserHttpObservations[] = [];
  const browser = await trustedChromium();
  const context = browser.context;
  try {
    for (const worker of workers) {
      const proxy = await proxyFixture(worker.origin, workerCa, directory);
      proxies.push(proxy);
      // Node independently verifies the public proxy's PG17-owned certificate and hostname.
      const profile = await guardProfile("pg17");
      const { readFile } = await import("node:fs/promises");
      const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
      const agent = new Agent({ maxSockets: 1 });
      try {
        await new Promise<void>((resolve, reject) => {
          const req = request(
            new URL("/", proxy.origin),
            { ca, servername: "localhost", rejectUnauthorized: true, agent },
            (res) => {
              res.resume();
              res.once("end", () =>
                res.statusCode === 200 ? resolve() : reject(new Error("PROXY_PREFLIGHT_STATUS")),
              );
              res.once("error", () => reject(new Error("PROXY_PREFLIGHT_RESPONSE")));
            },
          );
          req.setTimeout(1000, () => req.destroy(new Error("PROXY_PREFLIGHT_TIMEOUT")));
          req.once("error", () => reject(new Error("PROXY_TLS_PREFLIGHT")));
          req.end();
        });
      } finally {
        agent.destroy();
      }
      const page = await context.newPage();
      pages.push(page);
      const observed = new BrowserHttpObservations(proxy.origin);
      observations.push(observed);
      page.on("response", (response) => observed.response(response.url(), response.status()));
      page.on("requestfailed", (request) => {
        observed.requestFailed(request.url(), request.failure()?.errorText, performance.now());
      });
      page.on("pageerror", () => {
        if (errors.length < 32) {
          errors.push("BROWSER_PAGE_ERROR");
        }
      });
      page.on("console", (message) => {
        if (message.type() === "error" && errors.length < 32) {
          const resourceLog = observed.console(
            message.text(),
            message.args().length,
            message.location().url,
            message.location().lineNumber,
          );

          if (!resourceLog) {
            errors.push("BROWSER_CONSOLE_ERROR");
          }
        }
      });
      await page.goto(proxy.origin, { waitUntil: "load", timeout: 5000 });
      const protocols = await page.evaluate(() =>
        performance.getEntriesByType("navigation").map((entry) => {
          if (!(entry instanceof PerformanceNavigationTiming)) {
            throw new Error("BROWSER_NAVIGATION_TIMING_MISSING");
          }

          return entry.nextHopProtocol;
        }),
      );
      if (protocols.length !== 1 || protocols[0] !== referenceProxyProtocol.browser) {
        throw new Error("BROWSER_PROXY_HTTP2_REQUIRED");
      }
      await page.waitForFunction(
        () => typeof window.pqeQualification.run === "function",
        undefined,
        { timeout: 3000 },
      );
    }
  } catch (error) {
    await browser.close();
    for (const proxy of proxies.reverse()) {
      await proxy.close();
    }
    throw error;
  }
  const tokens = new Map<number, { readonly value: string; readonly renewAt: number }>();
  async function authorization(tenant: number) {
    const prior = tokens.get(tenant);
    if (prior && performance.now() < prior.renewAt) {
      return prior.value;
    }
    const value = await token(tenant);
    tokens.set(tenant, { value, renewAt: performance.now() + 120000 });
    return value;
  }
  for (const tenant of [1, 2, 3, 4]) {
    await authorization(tenant);
  }

  let closing: Promise<void> | undefined;

  async function closeAll() {
    const outcomes = await Promise.allSettled([browser.close()]);

    if (recordObservations) {
      outcomes.push(
        ...(await Promise.allSettled([
          recordObservations(browserObservationSnapshot(errors, observations)),
        ])),
      );
    }

    outcomes.push(...(await Promise.allSettled(proxies.reverse().map((proxy) => proxy.close()))));

    if (outcomes.some((outcome) => outcome.status === "rejected")) {
      throw new Error("PERFORMANCE_PROXY_CLEANUP_UNCONFIRMED");
    }
  }

  return {
    origins: proxies.map((proxy) => proxy.origin),
    measurement: "browser_dom_commit" as const,
    browserVersion: browser.version,
    artifact: browser.artifact,
    proxyProtocol: referenceProxyProtocol,
    trust: browser.trust,
    async run(attempt: Attempt) {
      const page = pages[attempt.worker];
      if (!page) {
        throw new Error("WORKER_PAGE_MISSING");
      }
      const input = {
        attempt,
        authorization: await authorization(attempt.tenant),
        budgetMs: limits.logicalBudgetMs,
      };
      const raw: unknown = await page.evaluate(
        (value) => window.pqeQualification.run(value),
        input,
      );
      return attemptResultSchema.parse(raw);
    },
    async assertQuiet() {
      for (const page of pages) {
        if ((await page.evaluate(() => window.pqeQualification.active())) !== 0) {
          throw new Error("BROWSER_ATTEMPTS_REMAIN_ACTIVE");
        }
      }

      const snapshot = browserObservationSnapshot(errors, observations);

      if (!browserObservationsClean(snapshot)) {
        const failures = [...errors];
        const unmatchedResources =
          snapshot.counterOverflow ||
          snapshot.resources.some((resource) => resource.consoleLogs > resource.responses);

        if (unmatchedResources && failures.length < 32) {
          failures.push("BROWSER_CONSOLE_ERROR");
        }

        throw new BrowserObservationError(failures);
      }

      return snapshot;
    },
    close() {
      closing ??= closeAll();

      return closing;
    },
  };
}
