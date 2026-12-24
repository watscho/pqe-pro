// Typing in real browsers against the real HTTPS query server and engine. Only the source is held
// in memory, because this check counts the requests that reach the server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { z } from "zod";
import {
  GenericQueryEngine,
  referenceEngineLimits,
} from "../../src/execution/application/generic-engine.ts";
import { defineQuery, QueryRegistry } from "../../src/execution/application/query-definition.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { QueryServer } from "../../src/execution/presentation/node/query-server.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { browsers, bundle } from "../accessibility/browser.ts";
import { searchContract } from "./search-contract.ts";

const script = await bundle("tests/browser/search-page.ts");
/** Longer than any pause between two typed keys, even on a slow machine. */
const longRest = 2000;
const html = `<!doctype html><html lang="en"><title>Search</title>
<label>Search <input></label><p role="status">idle</p><output></output>
<script type="module" src="/search.js"></script></html>`;

function createEngine() {
  const query = defineQuery({
    contract: searchContract,
    policy: referencePolicy,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize() {
      return null;
    },
    pageSize: () => 1,
    root: {
      source: "titles",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(input, context) {
        const title = await context.call("titles", input.text, z.string());
        return {
          items: [{ id: "title:1", title }],
          pageInfo: { endCursor: null, hasNextPage: false },
        };
      },
    },
    groups: {},
  });
  return new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    clock: systemClock,
    encoder: ndjsonEncoder(),
    limits: referenceEngineLimits,
    telemetry: { emit: () => undefined },
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId: "tenant", principalId: "user", authScopeVersion: "v1", context: null };
      },
    },
    authority: {
      healthy: () => true,
      async begin(context, sourceId) {
        return { operationId: context.operationId, sourceId, generation: "generation" };
      },
      async acquired() {
        /* The source holds no external resource. */
      },
      async settle() {
        /* The original settlement promise owns capacity. */
      },
    },
    sources: [
      {
        id: "titles",
        kind: "http",
        capacityScope: "local_io",
        capacity: 8,
        rootReserve: 1,
        maxQueuedTasks: 8,
        maxBatchSize: 50,
        maxDurationMs: 1500,
        start(input) {
          return {
            result: Promise.resolve(input),
            settled: Promise.resolve({ state: "settled", unknownRemoteOutcomes: 0 }),
            cancel() {
              /* The result is already settled. */
            },
          };
        },
      },
    ],
  });
}

async function startServer(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pqe-typing-"));
  const key = join(directory, "server.key");
  const cert = join(directory, "server.crt");
  t.after(() => rm(directory, { recursive: true }));
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1"],
      ...["-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
    ],
    { stdio: "ignore" },
  );
  const server = new QueryServer(createEngine(), {
    tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") },
    drainMs: 1000,
    hardCutoffMs: 2000,
  });
  t.after(() => server.close());
  let requests = 0;
  server.server.prependListener("request", () => {
    requests++;
  });
  await server.listen("127.0.0.1", 0);
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  return { origin: `https://127.0.0.1:${address.port}`, requests: () => requests };
}

async function openSearch(page: Page, origin: string, delay?: number) {
  await page.route(`${origin}/search*`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: script })
      : route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.goto(`${origin}/search${delay === undefined ? "" : `?delay=${delay}`}`);
  await page.waitForFunction(() => "burst" in window);
  const field = page.getByRole("textbox", { name: "Search" });
  await field.focus();
  return {
    field,
    async shows(title: string) {
      await page.locator("output").filter({ hasText: title }).waitFor();
      await page.getByRole("status").filter({ hasText: "complete" }).waitFor();
      assert.equal(await page.locator("output").textContent(), title);
    },
  };
}

for (const type of browsers) {
  void test(`${type.name()}: the store sends only the latest input over HTTPS`, async (t) => {
    const { origin, requests } = await startServer(t);
    const browser = await type.launch();
    try {
      // Only this browser context skips the check of the test certificate.
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      context.setDefaultTimeout(10000);
      const errors: string[] = [];
      context.on("weberror", (error) => errors.push(error.error().message));

      await t.test("one request after the field rests, and Enter does not wait", async () => {
        const search = await openSearch(await context.newPage(), origin, longRest);
        const before = requests();
        await search.field.pressSequentially("progressive", { delay: 40 });
        assert.equal(requests() - before, 0);
        await search.shows("progressive");
        assert.equal(requests() - before, 1);

        await search.field.pressSequentially(" query", { delay: 40 });
        await search.field.press("Enter");
        await search.shows("progressive query");
        assert.equal(requests() - before, 2);
        await sleep(2200);
        assert.equal(requests() - before, 2);
      });

      await t.test("without a delay every key is sent and the last one is shown", async () => {
        const search = await openSearch(await context.newPage(), origin, 0);
        const before = requests();
        await search.field.pressSequentially("progressive", { delay: 40 });
        await search.shows("progressive");
        assert.ok(requests() - before > 1);
      });

      await t.test("a burst within one turn shows the last input", async () => {
        const page = await context.newPage();
        const search = await openSearch(page, origin, 0);
        const before = requests();
        await page.evaluate(() => {
          window.burst(Array.from({ length: 50 }, (_, index) => `filter ${index + 1};`));
        });
        await search.shows("filter 50;");
        assert.ok(requests() - before <= 3);
      });

      await t.test("the mode search sends a burst as one request without any option", async () => {
        const page = await context.newPage();
        const search = await openSearch(page, origin);
        const before = requests();
        await page.evaluate(() => {
          window.burst(Array.from({ length: 50 }, (_, index) => `filter ${index + 1};`));
        });
        await search.shows("filter 50;");
        assert.equal(requests() - before, 1);
      });
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}
