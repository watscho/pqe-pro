// A card with one slow group in real browsers, over the own HTTPS server and through a proxy that
// speaks HTTP/2 to the browser. Only the source is held in memory, because it only has to be slow.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createSecureServer, type Http2SecureServer } from "node:http2";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { BrowserContext } from "playwright";
import { z } from "zod";
import { defineQuery } from "../../src/execution/application/query-definition.ts";
import { createPqe, type OwnedSource } from "../../src/execution/presentation/node/create-pqe.ts";
import { browsers, bundle } from "../accessibility/browser.ts";
import { customerContract } from "./patient-contract.ts";

/** Longer than the 3 seconds after which the own server closes a silent connection. */
const slowMs = 3600;
/**
 * More streams than the six connections that a browser opens to one server over HTTP/1.1. WebKit on
 * Linux opens a connection for each POST over HTTP/2 too, so there a sixth slow card would leave no
 * connection for the fast one: docs/adr/013-search-and-patient-modes.md#risks-of-patient.
 */
const slowCardsIn = (browser: string) =>
  browser === "webkit" && process.platform === "linux" ? 5 : 8;
const script = await bundle("tests/browser/patient-page.ts");

const group = (name: "orders" | "summary", timeoutMs?: number) => ({
  source: "service",
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
  async load(
    args: { readonly ids: readonly string[] },
    context: { call(source: string, input: unknown, output: z.ZodString): Promise<string> },
  ) {
    const text = await context.call("service", name, z.string());
    return args.ids.map((id) => ({ id, result: { status: "ready" as const, value: { text } } }));
  },
});
const query = defineQuery({
  contract: customerContract,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
  root: {
    source: "service",
    load: async ({ id }) => ({
      items: [{ id }],
      pageInfo: { endCursor: null, hasNextPage: false },
    }),
  },
  groups: { orders: group("orders", 700), summary: group("summary") },
});
const service = (): OwnedSource => ({
  id: "service",
  kind: "http",
  capacityScope: "local_io",
  capacity: 32,
  rootReserve: 1,
  maxQueuedTasks: 32,
  maxBatchSize: 50,
  maxDurationMs: 20_000,
  start(input) {
    let finish = () => undefined;
    const ended = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, input === "summary" ? slowMs : 1);
      finish = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    return {
      result: ended.then(() => input),
      settled: ended.then(() => ({ state: "settled", unknownRemoteOutcomes: 0 })),
      cancel: () => finish(),
    };
  },
});

async function startServer(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pqe-patient-browser-"));
  t.after(() => rm(directory, { recursive: true }));
  const [keyFile, certFile] = [join(directory, "server.key"), join(directory, "server.crt")];
  const subject = ["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
  const tls = { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
  const pqe = await createPqe({
    queries: [query],
    sources: () => [service()],
    identity: () => ({
      tenantId: "acme",
      principalId: "user",
      authScopeVersion: "1",
      context: null,
    }),
    memoryBytes: 128 * 1024 * 1024,
  });
  t.after(() => pqe.close());
  const { port } = await pqe.listen({ host: "127.0.0.1", port: 0, tls });
  const proxy = await startProxy(t, tls, port);
  return { direct: `https://127.0.0.1:${port}`, proxied: `https://127.0.0.1:${proxy}` };
}
async function startProxy(t: TestContext, tls: { cert: string; key: string }, port: number) {
  const proxy: Http2SecureServer = createSecureServer({ ...tls, allowHTTP1: false });
  proxy.on("request", (request, response) => {
    const { "content-type": type = "application/json" } = request.headers;
    const upstream = httpsRequest({
      host: "127.0.0.1",
      port,
      path: request.url,
      method: request.method,
      ca: tls.cert,
      headers: { "content-type": type },
    });
    upstream.on("response", (answer) => {
      // HTTP/2 has no headers about the connection.
      const headers = Object.entries(answer.headers).filter(
        ([name]) => !["connection", "keep-alive", "transfer-encoding"].includes(name),
      );
      response.writeHead(answer.statusCode ?? 502, Object.fromEntries(headers));
      answer.pipe(response);
    });
    upstream.on("error", () => response.stream.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}
async function openPage(context: BrowserContext, origin: string) {
  const page = await context.newPage();
  await page.route(`${origin}/card*`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: script })
      : route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><title>Card</title><script type="module" src="/card.js"></script>',
        }),
  );
  await page.goto(`${origin}/card`);
  await page.waitForFunction(() => "openCard" in window);
  return page;
}

for (const type of browsers) {
  const slowCards = slowCardsIn(type.name());
  void test(`${type.name()}: a card shows its fast part while the slow one still runs`, async (t) => {
    const { direct, proxied } = await startServer(t);
    const browser = await type.launch();
    try {
      // Only this browser context skips the check of the test certificate.
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      await Promise.all([
        t.test("over the own HTTPS server", async () => {
          const page = await openPage(context, direct);
          const { status, shown } = await page.evaluate(() =>
            window.openCard(["orders", "summary"]),
          );
          assert.equal(status, "complete");
          assert.ok(shown.orders !== undefined && shown.orders < 2000, `${shown.orders} ms`);
          assert.ok(shown.summary !== undefined && shown.summary >= slowMs - 50);
        }),
        t.test(`${slowCards} slow cards over HTTP/2 do not delay a fast one`, async () => {
          const page = await openPage(context, proxied);
          const { fast, slowDoneBefore, slow } = await page.evaluate(
            (count) => window.openBeside(count),
            slowCards,
          );
          assert.equal(fast.status, "complete");
          assert.equal(slowDoneBefore, 0);
          assert.deepEqual(
            slow.map((card) => card.status),
            Array.from({ length: slowCards }, () => "complete"),
          );
        }),
      ]);
    } finally {
      await browser.close();
    }
  });
}
