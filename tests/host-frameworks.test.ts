// The mounted handler in the real Express and Fastify, set up as the package guide says. Only the
// source is held in memory, so that each test decides when its work ends.
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import type { ErrorReport } from "../src/execution/application/error-report.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import {
  createPqe,
  type HostRequest,
  type OwnedSource,
  type Pqe,
  type PqeOptions,
  type RequestIdentity,
} from "../src/execution/presentation/node/create-pqe.ts";
import { deferred } from "./helpers.ts";

type Next = (error?: unknown) => void;
type Middleware = (request: IncomingMessage, response: ServerResponse, next: Next) => void;
interface ExpressApp {
  (request: IncomingMessage, response: ServerResponse): void;
  use(...handlers: readonly unknown[]): ExpressApp;
}
interface Express {
  (): ExpressApp;
  json(): Middleware;
}
// Express has no types of its own; these are the parts that its documentation promises.
const express = createRequire(import.meta.url)("express") as Express;

const text = z.strictObject({ text: z.string() });
const input = z.strictObject({ id: z.string() });
const base = z.strictObject({ id: z.string(), owner: z.string() });
const open = {
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
};
const group = (name: string) => ({
  source: "data",
  async load(
    args: { readonly ids: readonly string[] },
    context: { call(source: string, input: unknown, output: z.ZodNull): Promise<null> },
  ) {
    await context.call("data", name, z.null());
    return args.ids.map((id) => ({
      id,
      result: { status: "ready" as const, value: { text: name } },
    }));
  },
});
const card = defineQuery({
  ...open,
  contract: defineContract({
    id: "card.v1",
    mode: "card",
    input,
    base,
    groups: { fast: text, slow: text },
  }),
  root: {
    source: "data",
    load: async ({ id }, context) => ({
      items: [{ id, owner: context.identity.principalId }],
      pageInfo: { endCursor: null, hasNextPage: false },
    }),
  },
  groups: { fast: group("fast"), slow: group("slow") },
});
const details = defineQuery({
  ...open,
  contract: defineContract({
    id: "details.v1",
    mode: "enrich",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { fast: text },
  }),
  enrichment: true,
  groups: { fast: group("fast") },
});

/** The call `slow` runs until `release()` or its cancellation. */
function memorySource() {
  const seen = { cancelled: 0, closed: 0, slow: 0 };
  const released = deferred<undefined>();
  const source: OwnedSource = {
    id: "data",
    kind: "http",
    capacityScope: "local_io",
    capacity: 16,
    rootReserve: 2,
    maxQueuedTasks: 32,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    close() {
      seen.closed++;
    },
    start(name) {
      const done = deferred<undefined>();
      if (name === "slow") {
        seen.slow++;
        void released.promise.then(done.resolve);
      } else {
        done.resolve(undefined);
      }
      return {
        result: done.promise.then(() => null),
        settled: done.promise.then(() => ({ state: "settled", unknownRemoteOutcomes: 0 })),
        cancel() {
          seen.cancelled++;
          done.resolve(undefined);
        },
      };
    },
  };
  return {
    source,
    seen,
    release: () => {
      released.resolve(undefined);
    },
  };
}
const identityOf = (user: string | undefined) =>
  user === undefined
    ? null
    : { tenantId: "acme", principalId: user, authScopeVersion: "1", context: null };
const cookieUser = (request: IncomingMessage) =>
  /user=(\w+)/u.exec(request.headers.cookie ?? "")?.[1];
function start<R extends HostRequest = IncomingMessage>(
  identity: RequestIdentity<R>,
  changes: Partial<PqeOptions<R>> = {},
) {
  const memory = memorySource();
  const pqe = createPqe<R>({
    queries: [card, details],
    sources: () => [memory.source],
    identity,
    memoryBytes: 64 * 1024 * 1024,
    shutdown: { drainMs: 100, hardCutoffMs: 600 },
    onError: () => undefined,
    ...changes,
  });
  return pqe.then((instance) => ({ pqe: instance, ...memory }));
}

interface Mounted {
  readonly port: number;
  /** What the guide tells an application to do at its end. */
  readonly close: () => Promise<unknown>;
}
async function serveExpress(t: TestContext, app: ExpressApp, pqe: Pqe): Promise<Mounted> {
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      await Promise.all([pqe.close(), closed]);
    },
  };
}
function mountInFastify(app: FastifyInstance, pqe: Pqe) {
  app.addHook("onRequest", (request, reply, done) => {
    pqe.handler(request.raw, reply.raw, (error) => {
      done(error as Error | undefined);
    });
  });
  app.addHook("preClose", () => pqe.close());
}
async function serveFastify(t: TestContext, app: FastifyInstance): Promise<Mounted> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    app.server.closeAllConnections();
    return app.close();
  });
  return { port: (app.server.address() as AddressInfo).port, close: () => app.close() };
}
/** Each host also has a route of its own, whose JSON body its own parser reads. */
const hosts: Readonly<Record<string, (t: TestContext, pqe: Pqe) => Promise<Mounted>>> = {
  Express(t, pqe) {
    const app = express();
    app.use(pqe.handler);
    app.use(express.json());
    app.use("/own", (request: IncomingMessage & { body: unknown }, response: ServerResponse) => {
      response.end(JSON.stringify({ own: request.body }));
    });
    return serveExpress(t, app, pqe);
  },
  Fastify(t, pqe) {
    const app = Fastify();
    mountInFastify(app, pqe);
    app.post("/own", (request, reply) => reply.send({ own: request.body }));
    return serveFastify(t, app);
  },
};

interface Send {
  readonly path?: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}
const question = { protocolVersion: 1, query: "card.v1", input: { id: "7" } };
const both = JSON.stringify({ ...question, defer: ["fast", "slow"] });
const fastOnly = JSON.stringify({ ...question, defer: ["fast"] });
async function send(port: number, options: Send = {}) {
  const { path = "/v1/query/ndjson", method = "POST", headers, body = fastOnly } = options;
  const outgoing = httpRequest({
    host: "127.0.0.1",
    port,
    path,
    method,
    agent: false,
    headers: { "content-type": "application/json", cookie: "user=ada", ...headers },
  });
  outgoing.end(method === "GET" ? undefined : body);
  const [response] = (await once(outgoing, "response")) as [IncomingMessage];
  let received = "";
  response.setEncoding("utf8").on("data", (chunk: string) => (received += chunk));
  const ended = new Promise<boolean>((resolve) => {
    response.once("error", () => undefined);
    response.once("close", () => {
      resolve(response.complete);
    });
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    text: () => received,
    ended,
    leave: () => outgoing.destroy(),
  };
}
const eventSchema = z.looseObject({
  type: z.string(),
  group: z.string().optional(),
  status: z.string().optional(),
});
const eventsOf = (received: string) =>
  received
    .split("\n")
    .slice(0, -1)
    .map((line) => eventSchema.parse(JSON.parse(line)))
    .map(({ group: name, status, type }) => name ?? status ?? type);
async function complete(port: number, options: Send = {}) {
  const answer = await send(port, options);
  assert.equal(await answer.ended, true);
  return { status: answer.status, headers: answer.headers, text: answer.text() };
}
async function until(condition: () => boolean) {
  while (!condition()) {
    await sleep(2);
  }
}
const codeOf = (received: string) =>
  z.looseObject({ code: z.string() }).parse(JSON.parse(received)).code;

for (const [name, serve] of Object.entries(hosts)) {
  void test(`${name}: the three routes answer, and the stream does not wait for a slow group`, async (t) => {
    const { pqe, release } = await start((request) => identityOf(cookieUser(request)));
    const { port, close } = await serve(t, pqe);

    const stream = await send(port, { body: both });
    assert.equal(stream.status, 200);
    await until(() => eventsOf(stream.text()).length === 2);
    assert.deepEqual(eventsOf(stream.text()), ["initial", "fast"]);
    release();
    assert.equal(await stream.ended, true);
    assert.deepEqual(eventsOf(stream.text()), ["initial", "fast", "slow", "full"]);
    assert.match(stream.text(), /"owner":"ada"/u);

    assert.equal((await complete(port, { path: "/v1/query/json" })).status, 200);
    const body = JSON.stringify({
      protocolVersion: 1,
      query: "details.v1",
      input: {},
      ids: ["1", "2"],
      defer: ["fast"],
    });
    assert.equal((await complete(port, { path: "/v1/enrichment", body })).status, 200);
    await close();
  });

  void test(`${name}: other requests and refusals reach the right side`, async (t) => {
    const { pqe } = await start((request) => identityOf(cookieUser(request)));
    const { port, close } = await serve(t, pqe);

    const own = await complete(port, { path: "/own", body: '{"a":1}' });
    assert.deepEqual([own.status, own.text], [200, '{"own":{"a":1}}']);
    for (const request of [
      { path: "/nowhere" },
      { method: "GET" },
      { path: "/v1/query/ndjson?x=1" },
      { path: "/health/ready", method: "GET" },
    ]) {
      const answer = await complete(port, request);
      assert.equal(answer.status, 404, JSON.stringify(request));
      // The host's own 404, with nothing of ours.
      assert.equal(answer.headers["x-pqe-request-id"], undefined);
      assert.doesNotMatch(answer.text, /NOT_FOUND/u);
    }

    // The parser of the host would answer the last two in its own words.
    for (const [request, status, code] of [
      [{ headers: { cookie: "" } }, 401, "UNAUTHENTICATED"],
      [{ headers: { "content-type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
      [{ body: '{"a":' }, 400, "INVALID_REQUEST"],
    ] as const) {
      const answer = await complete(port, request);
      assert.deepEqual([answer.status, codeOf(answer.text)], [status, code]);
      assert.ok(answer.headers["x-pqe-request-id"]);
    }
    await close();
  });

  void test(`${name}: a client that leaves cancels its work`, async (t) => {
    const { pqe, seen } = await start((request) => identityOf(cookieUser(request)));
    const { port, close } = await serve(t, pqe);
    const stream = await send(port, { body: both });
    await until(() => seen.slow === 1);

    stream.leave();
    await until(() => seen.cancelled === 1);
    await close();
  });

  void test(`${name}: closing ends a running answer in order and then the source`, async (t) => {
    const { pqe, seen } = await start((request) => identityOf(cookieUser(request)));
    const { port, close } = await serve(t, pqe);
    const stream = await send(port, { body: both });
    await until(() => seen.slow === 1);

    await close();
    assert.equal(await stream.ended, true);
    // The last event names the group that was cut off and why.
    assert.deepEqual(eventsOf(stream.text()), ["initial", "fast", "partial"]);
    assert.match(stream.text(), /SERVER_SHUTDOWN/u);
    assert.deepEqual([seen.cancelled, seen.closed], [1, 1]);
    await assert.rejects(send(port), { code: "ECONNREFUSED" });
  });
}

void test("Express: a session, a prefix and earlier headers reach the handler", async (t) => {
  type Signed = IncomingMessage & { user?: string | undefined };
  const { pqe } = await start<Signed>((request) => identityOf(request.user));
  const app = express();
  app.use((request: Signed, response: ServerResponse, next: Next) => {
    request.user = cookieUser(request);
    response.setHeader("x-from-host", "yes");
    next();
  });
  app.use("/api", pqe.handler);
  const { port, close } = await serveExpress(t, app, pqe);

  const answer = await complete(port, { path: "/api/v1/query/ndjson" });
  assert.deepEqual(eventsOf(answer.text), ["initial", "fast", "full"]);
  assert.match(answer.text, /"owner":"ada"/u);
  assert.equal(answer.headers["x-from-host"], "yes");
  assert.equal((await complete(port)).status, 404);
  await close();
});

void test("Express: a parser in front of the handler ends in the error handler of the host", async (t) => {
  const { pqe } = await start(() => identityOf("ada"));
  const errors: unknown[] = [];
  const app = express();
  app.use(express.json());
  app.use(pqe.handler);
  // Express recognizes an error handler by its four parameters.
  app.use((error: unknown, _request: unknown, response: ServerResponse, next: Next) => {
    errors.push(error);
    if (response.headersSent) {
      next(error);
    } else {
      response.writeHead(500).end("host error");
    }
  });
  const { port, close } = await serveExpress(t, app, pqe);

  const answer = await complete(port);
  assert.deepEqual([answer.status, answer.text], [500, "host error"]);
  assert.match(String(errors[0]), /REQUEST_BODY_ALREADY_READ/u);
  await close();
});

void test("Fastify: the hook sees raw requests, and the response is logged as usual", async (t) => {
  const { pqe } = await start((request) => identityOf("user" in request ? "ada" : undefined));
  const app = Fastify();
  const logged: string[] = [];
  app.decorateRequest("user", "ada");
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("x-from-host", "yes");
    reply.raw.setHeader("x-from-host-raw", "yes");
  });
  app.addHook("onResponse", async (request, reply) => {
    logged.push(`${request.url} ${reply.raw.statusCode}`);
  });
  mountInFastify(app, pqe);
  const { port, close } = await serveFastify(t, app);

  // What a plugin adds to Fastify's request is not on the raw one, so there is no user.
  const answer = await complete(port);
  assert.deepEqual([answer.status, codeOf(answer.text)], [401, "UNAUTHENTICATED"]);
  assert.equal(answer.headers["x-from-host"], undefined);
  assert.equal(answer.headers["x-from-host-raw"], "yes");
  await until(() => logged.length === 1);
  assert.deepEqual(logged, ["/v1/query/ndjson 401"]);
  await close();
});

void test("Fastify: a route is too late, and a hook inside a plugin is not reached", async (t) => {
  const reports: ErrorReport[] = [];
  const { pqe } = await start(() => identityOf("ada"), {
    onError: (report) => {
      reports.push(report);
    },
  });
  const app = Fastify();
  // The body is read before a route handler runs.
  app.post("/v1/query/ndjson", (request, reply) => {
    reply.hijack();
    pqe.handler(request.raw, reply.raw);
  });
  await app.register(async (plugin) => {
    mountInFastify(plugin, pqe);
  });
  const { port, close } = await serveFastify(t, app);

  const late = await complete(port);
  assert.deepEqual([late.status, codeOf(late.text)], [500, "INTERNAL_ERROR"]);
  assert.match(String(reports[0]?.error), /REQUEST_BODY_ALREADY_READ/u);
  assert.equal((await complete(port, { path: "/v1/query/json" })).status, 404);
  await close();
});
