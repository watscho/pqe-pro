// The mode `patient` over the own HTTPS server, with an ordinary HTTPS service behind it. The slow
// answer takes longer than the 3 seconds after which that server closes a silent connection.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { Agent, createServer, request as httpsRequest, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import type { SourceHost } from "../src/execution/application/source-settings.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import { RestSource, type RestSourceOptions } from "../src/exports/http.ts";
import { createPqe, type PqeOptions } from "../src/execution/presentation/node/create-pqe.ts";
import { NodeExchange } from "../src/execution/presentation/node/node-exchange.ts";
import { createQueryListener } from "../src/execution/presentation/node/query-server.ts";

const slowMs = 3600;
const tls = { cert: "", key: "" };
let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "pqe-patient-"));
  const [key, cert] = [join(directory, "server.key"), join(directory, "server.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", key, "-out", cert], { stdio: "ignore" });
  Object.assign(tls, { cert: await readFile(cert, "utf8"), key: await readFile(key, "utf8") });
});
after(() => rm(directory, { recursive: true, force: true }));

const text = z.strictObject({ text: z.string() });
const input = z.strictObject({ id: z.string() });
const base = z.strictObject({ id: z.string() });
const open = {
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
};
const group = (source: string, route: string, timeoutMs?: number) => ({
  source,
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
  async load(
    args: { readonly ids: readonly string[] },
    context: { call(source: string, input: unknown, output: typeof text): Promise<Text> },
  ) {
    const value = await context.call(source, { route }, text);
    return args.ids.map((id) => ({ id, result: { status: "ready" as const, value } }));
  },
});
type Text = z.infer<typeof text>;
function customer(ordersTimeoutMs?: number) {
  return defineQuery({
    ...open,
    contract: defineContract({
      id: "customer.v1",
      mode: "patient",
      input,
      base,
      groups: { orders: text, summary: text },
    }),
    root: {
      source: "shop",
      async load({ id }, context) {
        await context.call("shop", { route: "customer" }, text);
        return { items: [{ id }], pageInfo: { endCursor: null, hasNextPage: false } };
      },
    },
    groups: { orders: group("shop", "orders", ordersTimeoutMs), summary: group("ai", "summary") },
  });
}
/** Any mode may state a longer time; the connection has to follow the query, not the mode. */
const details = defineQuery({
  ...open,
  contract: defineContract({ id: "details.v1", mode: "enrich", input, base, groups: { ai: text } }),
  policy: { maxDurationMs: 20_000 },
  enrichment: true,
  groups: { ai: group("ai", "summary") },
});

async function listening(t: TestContext, server: Server): Promise<number> {
  server.listen(0, "localhost");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}
async function prepare(t: TestContext, ai: Partial<RestSourceOptions> = {}) {
  const seen = { summaries: 0, abandoned: 0 };
  const service = createServer(tls, (request, response) => {
    const slow = request.url === "/summary";
    seen.summaries += slow ? 1 : 0;
    const timer = setTimeout(
      () => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ text: request.url }));
      },
      slow ? slowMs : 1,
    );
    response.once("close", () => {
      clearTimeout(timer);
      seen.abandoned += response.writableFinished ? 0 : 1;
    });
  });
  const url = `https://localhost:${await listening(t, service)}`;
  const common = { url, ca: tls.cert };
  const options = {
    queries: [customer(700), details],
    identity: () => ({
      tenantId: "acme",
      principalId: "user",
      authScopeVersion: "1",
      context: null,
    }),
    memoryBytes: 128 * 1024 * 1024,
    sources: (host: SourceHost) => [
      new RestSource(
        { ...common, id: "shop", routes: { customer: "GET /customer", orders: "GET /orders" } },
        host,
      ),
      new RestSource(
        {
          ...common,
          id: "ai",
          routes: { summary: "GET /summary" },
          profile: "scarce",
          maxDurationMs: 20_000,
          ...ai,
        },
        host,
      ),
    ],
  };
  return { options, seen };
}
async function start(
  t: TestContext,
  overrides: Partial<PqeOptions> = {},
  ai: Partial<RestSourceOptions> = {},
) {
  const { options, seen } = await prepare(t, ai);
  const pqe = await createPqe({ ...options, ...overrides });
  t.after(() => pqe.close());
  const { port } = await pqe.listen({ host: "localhost", port: 0, tls });
  return { pqe, port, seen };
}

interface Arrival {
  readonly afterMs: number;
  readonly event: { readonly type?: string; readonly group?: string; readonly status?: string };
}
async function ask(port: number, path: string, body: object, agent?: Agent) {
  const started = performance.now();
  const request = httpsRequest({
    host: "localhost",
    port,
    path,
    method: "POST",
    ca: tls.cert,
    headers: { "content-type": "application/json" },
    ...(agent ? { agent } : { agent: false }),
  });
  request.end(JSON.stringify({ protocolVersion: 1, input: { id: "7" }, ...body }));
  const [response] = (await once(request, "response")) as [IncomingMessage];
  const arrivals: Arrival[] = [];
  let received = "";
  response.setEncoding("utf8").on("data", (chunk: string) => {
    received += chunk;
    for (;;) {
      const end = received.indexOf("\n");
      if (end < 0) {
        break;
      }
      const event = JSON.parse(received.slice(0, end)) as Arrival["event"];
      arrivals.push({ afterMs: performance.now() - started, event });
      received = received.slice(end + 1);
    }
  });
  const ended = new Promise<boolean>((resolve) => {
    response.once("error", () => undefined);
    response.once("close", () => {
      resolve(response.complete);
    });
  });
  return { request, status: response.statusCode, arrivals, ended, rest: () => received };
}
const customerBody = { query: "customer.v1", defer: ["orders", "summary"] };

void test(
  "a slow group arrives after seconds of silence, on every route of the own server",
  { concurrency: true },
  async (t) => {
    const { pqe, port, seen } = await start(t, {}, { capacity: 4 });

    await Promise.all([
      t.test("the stream shows the page and the fast group at once", async () => {
        const { arrivals, ended } = await ask(port, "/v1/query/ndjson", customerBody);
        assert.equal(await ended, true);
        assert.deepEqual(
          arrivals.map(({ event }) => event.group ?? event.status ?? event.type),
          ["initial", "orders", "summary", "full"],
        );
        const [, orders, summary] = arrivals;
        assert.ok(orders && orders.afterMs < 2000, `orders after ${orders?.afterMs} ms`);
        assert.ok(summary && summary.afterMs >= slowMs);
      }),
      t.test("the JSON route answers with the complete page", async () => {
        const { status, ended, rest } = await ask(port, "/v1/query/json", customerBody);
        assert.equal(await ended, true);
        assert.equal(status, 200);
        assert.match(rest(), /\/summary/u);
      }),
      t.test("enrichment follows the time of its query", async () => {
        const body = { query: "details.v1", ids: ["7"], defer: ["ai"] };
        const { status, ended, rest } = await ask(port, "/v1/enrichment", body);
        assert.equal(await ended, true);
        assert.equal(status, 200, rest());
        assert.match(rest(), /\/summary/u);
      }),
      t.test("the handler for Web requests waits as long", async () => {
        const web = await prepare(t);
        const mounted = await createPqe<Request>(web.options);
        t.after(() => mounted.close());
        const response = await mounted.fetch(
          new Request("https://shop.example/v1/query/ndjson", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ protocolVersion: 1, input: { id: "7" }, ...customerBody }),
          }),
        );
        assert.equal(response.status, 200);
        const received = await response.text();
        const events = received
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as Arrival["event"]);
        assert.deepEqual(
          events.map(({ group, status, type }) => group ?? status ?? type),
          ["initial", "orders", "summary", "full"],
        );
      }),
      t.test("a client that leaves ends the slow call", async () => {
        const { request, arrivals, ended } = await ask(port, "/v1/query/ndjson", customerBody);
        while (arrivals.length < 2 || seen.summaries < 4) {
          await sleep(5);
        }
        request.destroy();
        assert.equal(await ended, false);
        while (seen.abandoned < 1) {
          await sleep(5);
        }
      }),
    ]);
    assert.equal(seen.abandoned, 1);
    assert.deepEqual(
      pqe.engine.sources.snapshot().map(({ active }) => active),
      [0, 0],
    );
  },
);

void test("shutdown ends a slow group after the drain time with a valid answer", async (t) => {
  const { pqe, port, seen } = await start(t, { shutdown: { drainMs: 50, hardCutoffMs: 1000 } });
  const { arrivals, ended, status } = await ask(port, "/v1/query/ndjson", customerBody);
  while (arrivals.length < 2 || seen.summaries < 1) {
    await sleep(5);
  }
  await pqe.close();
  assert.equal(await ended, true);
  assert.equal(status, 200);
  const last = arrivals.at(-1)?.event;
  assert.equal(last?.type, "complete");
  assert.equal(last.status, "partial");
  assert.match(JSON.stringify(last), /SERVER_SHUTDOWN/u);
  assert.equal(seen.abandoned, 1);
});

void test("a source that is too short for its group stops the start", async (t) => {
  await assert.rejects(start(t, {}, { maxDurationMs: 1500 }), /SOURCE_PLAN_EXCEEDS_CAPABILITY/u);
  // Without its own time, a fast group would get the 19.2 seconds of the slow one.
  await assert.rejects(start(t, { queries: [customer()] }), /SOURCE_PLAN_EXCEEDS_CAPABILITY/u);
});

void test("only a connection of the own server gets more time, and only for one request", async (t) => {
  const limits: (number | undefined)[] = [];
  let ownListener = true;
  let silenceMs = 21_000;
  const listener = createQueryListener(tls, (request, response) => {
    limits.push(request.socket.timeout);
    new NodeExchange(request, response, systemClock, ownListener).allowSilence(silenceMs);
    limits.push(request.socket.timeout);
    response.end("{}");
  });
  const port = await listening(t, listener);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => {
    agent.destroy();
  });
  const send = async () => {
    const { ended } = await ask(port, "/", {}, agent);
    assert.equal(await ended, true);
    return limits.splice(0);
  };

  assert.deepEqual(await send(), [3000, 21_000]);
  // A short query, and one that is unknown, keep the limit of the server.
  silenceMs = 2500;
  assert.deepEqual(await send(), [3000, 3000]);
  silenceMs = 21_000;
  ownListener = false;
  assert.deepEqual(await send(), [3000, 3000]);
});
