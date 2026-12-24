// The handler for Web requests without a framework: what the caller gets, and what stays owned when
// the reader, the caller, the deadline or the shutdown ends a request.
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ErrorReport } from "../src/execution/application/error-report.ts";
import type { IdentityPort } from "../src/execution/application/generic-engine.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import type { TerminalRecord } from "../src/execution/application/terminal-record.ts";
import {
  createPqe,
  type OwnedSource,
  type Pqe,
  type PqeOptions,
} from "../src/execution/presentation/node/create-pqe.ts";
import { WebExchange } from "../src/execution/presentation/node/web-exchange.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const names = ["a", "b"] as const;
const text = z.strictObject({ text: z.string() });
const contract = defineContract({
  id: "card.v1",
  mode: "card",
  input: z.strictObject({ id: z.string() }),
  base: z.strictObject({ id: z.string(), owner: z.string() }),
  groups: { a: text, b: text },
});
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
  contract,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
  root: {
    source: "data",
    async load(input, context) {
      await context.call("data", "root", z.null());
      return {
        items: [{ id: input.id, owner: context.identity.principalId }],
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  },
  groups: { a: group("a"), b: group("b") },
});

/** `held` calls end when they are cancelled; `stubborn` ones only with their own promise. */
function memorySource() {
  const seen = { active: 0, cancelled: 0, closed: 0 };
  const held = new Set<unknown>();
  const stubborn = new Map<unknown, Promise<unknown>>();
  const source: OwnedSource = {
    id: "data",
    kind: "http",
    capacityScope: "local_io",
    capacity: 8,
    rootReserve: 1,
    maxQueuedTasks: 8,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    close() {
      seen.closed++;
    },
    start(input) {
      seen.active++;
      const done = deferred<unknown>();
      const own = stubborn.get(input);
      if (own) {
        void own.then(done.resolve);
      } else if (!held.has(input)) {
        done.resolve(undefined);
      }
      const ended = done.promise.then(() => {
        seen.active--;
      });
      return {
        result: ended.then(() => null),
        settled: ended.then(() => ({ state: "settled" as const, unknownRemoteOutcomes: 0 })),
        cancel() {
          if (!own) {
            seen.cancelled++;
            done.resolve(undefined);
          }
        },
      };
    },
  };
  return { source, seen, held, stubborn };
}
function cookieIdentity(request: Request) {
  const user = /user=(\w+)/u.exec(request.headers.get("cookie") ?? "")?.[1];
  return user === undefined
    ? null
    : { tenantId: "acme", principalId: user, authScopeVersion: "1", context: null };
}
async function start(changes: Partial<PqeOptions<Request>> = {}) {
  const memory = memorySource();
  const terminals: TerminalRecord[] = [];
  const reports: ErrorReport[] = [];
  const pqe = await createPqe({
    queries: [card],
    sources: () => [memory.source],
    identity: cookieIdentity,
    memoryBytes: 64 * 1024 * 1024,
    shutdown: { drainMs: 100, hardCutoffMs: 400 },
    telemetry: { emit: () => undefined, terminal: (record) => terminals.push(record) },
    onError: (report) => {
      reports.push(report);
    },
    ...changes,
  });
  return { ...memory, pqe, terminals, reports };
}

const question = { protocolVersion: 1, query: "card.v1", input: { id: "42" }, defer: names };
interface Post {
  readonly path?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | ReadableStream<Uint8Array>;
  readonly signal?: AbortSignal;
}
function post({ path = "/v1/query/ndjson", headers, body, signal }: Post = {}): Request {
  return new Request(`https://shop.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "user=ann", ...headers },
    body: body ?? JSON.stringify(question),
    // Required by the standard for a body that is a stream.
    duplex: "half",
    ...(signal && { signal }),
  });
}
const eventSchema = z.looseObject({ type: z.string(), status: z.string().optional() });
const eventsOf = (body: string) =>
  body
    .trim()
    .split("\n")
    .map((line) => eventSchema.parse(JSON.parse(line)));
const problemSchema = z.looseObject({ code: z.string(), requestId: z.string() });
const codeOf = async (response: Response) => problemSchema.parse(await response.json()).code;
/** Waits for the end of the only request and checks that nothing stayed owned. */
async function ending(host: Awaited<ReturnType<typeof start>>) {
  while (!host.terminals.length) {
    await sleep(2);
  }
  assert.equal(host.terminals.length, 1);
  assert.equal(host.pqe.engine.owned, 0);
  assert.equal(host.seen.active, 0);
  const { transport, logical, cleanup } = host.terminals[0] ?? {};
  return { transport, logical, cleanup };
}

void test("a Web request gets the stream, the JSON answer and the protocol headers", async () => {
  const host = await start();
  const stream = await host.pqe.fetch(post());
  assert.equal(stream.status, 200);
  assert.deepEqual(
    [
      "content-type",
      "cache-control",
      "x-accel-buffering",
      "x-pqe-protocol-version",
      "connection",
    ].map((name) => stream.headers.get(name)),
    ["application/x-ndjson; charset=utf-8", "private, no-store, no-transform", "no", "1", null],
  );
  const body = await stream.text();
  assert.match(body, /"owner":"ann"/u);
  assert.deepEqual(
    eventsOf(body).map((event) => event.type),
    ["initial", "patch", "patch", "complete"],
  );
  assert.deepEqual(await ending(host), {
    transport: "finished",
    logical: "full",
    cleanup: "released",
  });

  const json = await host.pqe.fetch(post({ path: "/v1/query/json" }));
  assert.equal(json.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(z.looseObject({ phase: z.string() }).parse(await json.json()).phase, "complete");
  await host.pqe.close();
  assert.equal(host.seen.closed, 1);
});

void test("the route counts from its end, and every other request gets 404", async () => {
  const host = await start();
  for (const prefix of ["", "/api/pqe", "/v1/shop"]) {
    const response = await host.pqe.fetch(post({ path: `${prefix}/v1/query/ndjson` }));
    assert.equal(eventsOf(await response.text()).at(-1)?.status, "full", prefix);
  }
  const others = [
    post({ path: "/v1/query/ndjson/" }),
    post({ path: "/v1/query/ndjson?x=1" }),
    post({ path: "/v1/query" }),
    post({ path: "/orders" }),
    new Request("https://shop.example/v1/query/ndjson"),
    new Request("https://shop.example/health/live"),
    new Request("https://shop.example/metrics"),
  ];
  for (const request of others) {
    const response = await host.pqe.fetch(request);
    assert.equal(response.status, 404, `${request.method} ${request.url}`);
    assert.equal(await codeOf(response), "NOT_FOUND");
  }
  await host.pqe.close();
});

void test("a refused request gets its problem document and leaves the source alone", async () => {
  const host = await start();
  const cases: [Post, number, string][] = [
    [{ headers: { cookie: "" } }, 401, "UNAUTHENTICATED"],
    [{ headers: { "content-type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    [{ headers: { accept: "image/png" } }, 406, "NOT_ACCEPTABLE"],
    [{ body: "{" }, 400, "INVALID_REQUEST"],
    [{ body: " ".repeat(16385) }, 413, "REQUEST_TOO_LARGE"],
  ];
  for (const [options, status, code] of cases) {
    const response = await host.pqe.fetch(post(options));
    assert.deepEqual([response.status, await codeOf(response)], [status, code]);
  }
  assert.equal(host.seen.cancelled, 0);
  assert.deepEqual(host.reports, []);
  await host.pqe.close();
});

void test("a body that the host has read or taken is reported as its mistake", async () => {
  const host = await start();
  const read = post();
  await read.json();
  const taken = post();
  taken.body?.getReader();
  for (const request of [read, taken]) {
    const response = await host.pqe.fetch(request);
    assert.equal(response.status, 500);
    assert.equal(await codeOf(response), "INTERNAL_ERROR");
  }
  assert.deepEqual(
    host.reports.map(({ error, stage }) => [error instanceof Error && error.message, stage]),
    [
      ["REQUEST_BODY_ALREADY_READ", "request"],
      ["REQUEST_BODY_ALREADY_READ", "request"],
    ],
  );
  await host.pqe.close();
});

void test("a body that never ends is given up at the deadline, an endless one at the limit", async () => {
  const host = await start();
  const waiting = { cancelled: false };
  const silent = await host.pqe.fetch(
    post({
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
        cancel() {
          waiting.cancelled = true;
        },
      }),
    }),
  );
  assert.equal(silent.status, 504);
  assert.equal(await codeOf(silent), "PREPARATION_TIMEOUT");
  assert.equal(waiting.cancelled, true);

  const endless = { bytes: 0, cancelled: false };
  const refused = await host.pqe.fetch(
    post({
      body: new ReadableStream({
        pull(controller) {
          endless.bytes += 1024;
          controller.enqueue(new Uint8Array(1024).fill(32));
        },
        cancel() {
          endless.cancelled = true;
        },
      }),
    }),
  );
  assert.equal(refused.status, 413);
  await refused.text();
  await flush();
  assert.equal(endless.cancelled, true);
  assert.ok(endless.bytes <= 20480, `${endless.bytes} bytes were read`);
  await host.pqe.close();
});

void test("a response that nobody reads, or not to its end, is interrupted", async () => {
  for (const chunks of [0, 1]) {
    const host = await start();
    const response = await host.pqe.fetch(post());
    const reader = response.body?.getReader();
    for (let index = 0; index < chunks; index++) {
      assert.equal((await reader?.read())?.done, false);
    }
    assert.equal((await ending(host)).transport, "interrupted");
    // The caller learns that the end is missing; it never looks like a complete answer.
    await assert.rejects(reader?.read() ?? Promise.resolve(), { name: "AbortError" });
    await host.pqe.close();
  }
});

void test("a reader that leaves cancels the work", async () => {
  const host = await start();
  host.held.add("a").add("b");
  const response = await host.pqe.fetch(post());
  const reader = response.body?.getReader();
  await reader?.read();
  assert.equal(host.seen.active, 2);
  await reader?.cancel();
  assert.deepEqual(await ending(host), {
    transport: "interrupted",
    logical: "cancelled",
    cleanup: "released",
  });
  assert.equal(host.seen.cancelled, 2);
  await host.pqe.close();
});

void test("a caller that aborts still gets an answer, before and after the start", async () => {
  const running = await start();
  running.held.add("root");
  const controller = new AbortController();
  const pending = running.pqe.fetch(post({ signal: controller.signal }));
  while (!running.seen.active) {
    await sleep(1);
  }
  controller.abort();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(await codeOf(response), "OVERLOADED");
  assert.equal((await ending(running)).logical, "cancelled");
  assert.deepEqual(running.reports, []);
  await running.pqe.close();

  const early = await start({
    identity: () => assert.fail("nobody waits for this user"),
  });
  const refused = await early.pqe.fetch(post({ signal: AbortSignal.abort() }));
  assert.equal(refused.status, 503);
  assert.equal((await ending(early)).cleanup, "released");
  assert.deepEqual(early.reports, []);
  await early.pqe.close();
});

void test("close() lets a response finish, refuses new ones and cuts what does not end", async () => {
  const host = await start();
  const gate = deferred<undefined>();
  host.stubborn.set("b", gate.promise);
  const response = await host.pqe.fetch(post());
  const body = response.text();
  const closing = host.pqe.close();
  const late = await host.pqe.fetch(post());
  assert.equal(late.status, 503);
  await late.text();
  gate.resolve(undefined);
  assert.equal(eventsOf(await body).at(-1)?.status, "full");
  await closing;
  assert.equal(host.seen.closed, 1);

  const cut = await start();
  const never = deferred<undefined>();
  cut.stubborn.set("root", never.promise);
  const started = performance.now();
  const pending = cut.pqe.fetch(post());
  const end = cut.pqe.close();
  assert.equal((await pending).status, 503);
  assert.ok(performance.now() - started < 1000);
  // The source still works, so the shutdown waits for its proof.
  assert.equal(cut.seen.closed, 0);
  never.resolve(undefined);
  await end;
  assert.equal(cut.seen.closed, 1);
});

/** One exchange over a clock that the test moves. */
function exchange() {
  const clock = new ManualClock();
  const web = new WebExchange(post(), "/v1/query/ndjson", clock);
  web.start(200, { "content-type": "text/plain" });
  const state = { written: 0, failed: 0 };
  const write = (value: number) =>
    web.write(new Uint8Array([value]), 250).then(
      () => state.written++,
      () => state.failed++,
    );
  return { clock, web, state, write };
}

void test("a chunk counts as delivered once the host asks for the next one", async () => {
  const { clock, web, state, write } = exchange();
  const reader = (await web.response).body?.getReader();
  const first = reader?.read();
  const writing = write(1);
  assert.deepEqual((await first)?.value, new Uint8Array([1]));
  await flush();
  clock.advance(249);
  await flush();
  assert.deepEqual(state, { written: 0, failed: 0 });

  const second = reader?.read();
  await writing;
  assert.deepEqual(state, { written: 1, failed: 0 });
  const finishing = web.finish(100);
  assert.equal((await second)?.done, true);
  await finishing;
  assert.deepEqual([web.finished, web.closed], [true, false]);

  // After the end nothing can interrupt it, and no timer is left behind.
  web.destroy();
  clock.advance(1000);
  assert.equal(web.finished, true);
});

void test("a host that asks for nothing loses the response at the write limit", async () => {
  const { clock, web, state, write } = exchange();
  let closed = 0;
  web.onClose(() => closed++);
  const response = await web.response;
  const writing = write(1);
  clock.advance(249);
  await flush();
  assert.equal(web.closed, false);
  clock.advance(1);
  await writing;
  assert.deepEqual([state.failed, web.closed, closed], [1, true, 1]);
  await assert.rejects(response.text(), { name: "AbortError" });
  await write(2);
  assert.equal(state.failed, 2);
  await assert.rejects(web.finish(100), { code: "WRITE_FAILED" });
  web.destroy();
  assert.equal(closed, 1);
});

/** Compiled only: the request type of `identity` decides which mounting functions exist. */
export async function mounting(
  web: Request,
  node: IncomingMessage,
  response: ServerResponse,
  port: IdentityPort,
): Promise<void> {
  class FrameworkRequest extends Request {
    readonly user: string = "ann";
  }
  const base = { queries: [card], sources: () => [], memoryBytes: 1 };
  const onNode: Pqe = await createPqe({ ...base, identity: () => null });
  onNode.handler(node, response);
  // @ts-expect-error Its identity expects a request of Node.
  await onNode.fetch(web);

  const onWeb = await createPqe({ ...base, identity: cookieIdentity });
  await onWeb.fetch(web);
  // @ts-expect-error Its identity expects a Web request.
  onWeb.handler(node, response);
  // @ts-expect-error An own server gets requests of Node.
  await onWeb.listen({ host: "127.0.0.1", port: 0, tls: { cert: "", key: "" } });

  const onFramework = await createPqe({
    ...base,
    identity: (request: FrameworkRequest) => (request.user ? null : null),
  });
  await onFramework.fetch(new FrameworkRequest(web));
  // @ts-expect-error A plain request has no user.
  await onFramework.fetch(web);

  await (await createPqe<Request>({ ...base, identity: port })).fetch(web);
}
