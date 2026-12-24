// The servers of the packages over real TLS on loopback. Their connections stay open for seconds
// when nobody closes them, and the shutdown has to end long before that.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, RequestListener } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { connect as connectTcp, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as connectTls } from "node:tls";
import { z } from "zod";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import { ControlServer } from "../src/execution/presentation/node/control-server.ts";
import { createPqe, type OwnedSource } from "../src/execution/presentation/node/create-pqe.ts";
import { createQueryListener, listenOn } from "../src/execution/presentation/node/query-server.ts";
import type { DrainRecord } from "../src/execution/presentation/node/request-drain.ts";
import type { CooperativeProvider } from "../src/provider/application/provider.ts";
import { ProviderServer } from "../src/provider/presentation/node/server.ts";
import { ListenerConnections } from "../src/shared/infrastructure/listener-connections.ts";
import { deferred } from "./helpers.ts";

/** Below every time limit of an open connection: 1 s for the handshake, 2 or 3 s of silence. */
const promptMs = 900;
const host = "127.0.0.1";
const tls = { cert: "", key: "" };
let directory: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "pqe-shutdown-"));
  const [key, cert] = [join(directory, "server.key"), join(directory, "server.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", key, "-out", cert], { stdio: "ignore" });
  Object.assign(tls, { cert: await readFile(cert, "utf8"), key: await readFile(key, "utf8") });
});
after(() => rm(directory, { recursive: true, force: true }));

function owned<S extends Socket>(t: TestContext, socket: S): S {
  socket.on("error", () => undefined);
  t.after(() => socket.destroy());
  return socket;
}
/** The end of a connection; a reset is one way to end it. */
const gone = (socket: Socket) =>
  new Promise<void>((resolve) => socket.once("close", () => resolve()));
async function secure(t: TestContext, port: number) {
  const socket = owned(t, connectTls({ host, port, ca: tls.cert, servername: "localhost" }));
  await once(socket, "secureConnect");
  return socket;
}
async function silent(t: TestContext, port: number) {
  const socket = owned(t, connectTcp({ host, port }));
  await once(socket, "connect");
  return socket;
}
/** A client that keeps its connection open after the answer, as browsers do. */
function client(t: TestContext, port: number) {
  const agent = new Agent({ keepAlive: true, ca: tls.cert, servername: "localhost" });
  t.after(() => {
    agent.destroy();
  });
  return async (path: string, body = "", accept = "application/json", readAfterMs = 0) => {
    const headers = { "content-type": "application/json", accept };
    const request = httpsRequest({ host, port, path, method: "POST", agent, headers });
    request.end(body);
    const [response] = (await once(request, "response")) as [IncomingMessage];
    await sleep(readAfterMs);
    const chunks: Buffer[] = [];
    for await (const chunk of response) {
      chunks.push(chunk as Buffer);
    }
    assert.equal(response.complete, true);
    return { status: response.statusCode, text: Buffer.concat(chunks).toString() };
  };
}
async function elapsed(work: Promise<unknown>): Promise<number> {
  const started = performance.now();
  await work;
  return performance.now() - started;
}

const page = defineQuery({
  contract: defineContract({
    id: "page.v1",
    mode: "page",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { price: z.strictObject({ value: z.number() }) },
  }),
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
  root: {
    source: "data",
    async load(_input, context) {
      await context.call("data", "root", z.null());
      return { items: [{ id: "1" }], pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: {
    price: {
      source: "data",
      async load({ ids }, context) {
        await context.call("data", "price", z.null());
        return ids.map((id) => ({ id, result: { status: "ready" as const, value: { value: 1 } } }));
      },
    },
  },
});
const pageRequest = JSON.stringify({
  protocolVersion: 1,
  query: "page.v1",
  input: {},
  defer: ["price"],
});
/** An application with its own listener. The price arrives when the test opens the gate. */
async function application() {
  const gate = deferred<undefined>();
  const asked = deferred<undefined>();
  const source: OwnedSource = {
    id: "data",
    kind: "http",
    capacityScope: "local_io",
    capacity: 8,
    rootReserve: 2,
    maxQueuedTasks: 8,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    verify: async () => undefined,
    close: () => undefined,
    start(input) {
      const cancelled = deferred<undefined>();
      if (input === "price") {
        asked.resolve(undefined);
      }
      const ended =
        input === "price" ? Promise.race([gate.promise, cancelled.promise]) : Promise.resolve();
      return {
        result: ended.then(() => null),
        settled: ended.then(() => ({ state: "settled" as const, unknownRemoteOutcomes: 0 })),
        cancel() {
          cancelled.resolve(undefined);
        },
      };
    },
  };
  const phases: DrainRecord["phase"][] = [];
  const pqe = await createPqe({
    queries: [page],
    sources: () => [source],
    identity: () => ({
      tenantId: "acme",
      principalId: "u1",
      authScopeVersion: "1",
      context: null,
    }),
    memoryBytes: 64 * 1024 * 1024,
    shutdown: {
      drainMs: promptMs,
      hardCutoffMs: 5000,
      onDrain: ({ phase }) => phases.push(phase),
    },
  });
  const { port } = await pqe.listen({ host, port: 0, tls });
  return { pqe, port, phases, gate, asked };
}

void test("connections without a request do not delay the shutdown", async (t) => {
  const { pqe, port, phases } = await application();
  const sockets = await Promise.all([secure(t, port), secure(t, port), silent(t, port)]);
  const closed = sockets.map(gone);

  await pqe.close();
  assert.deepEqual(phases, ["started", "released"]);
  await Promise.all(closed);
});

void test("a client that keeps its connection gets its answer and does not delay the shutdown", async (t) => {
  const { pqe, port, phases, gate, asked } = await application();
  const post = client(t, port);
  const answers = [
    post("/v1/query/ndjson", pageRequest, "application/x-ndjson"),
    post("/v1/query/json", pageRequest),
  ];
  await asked.promise;
  while (pqe.engine.owned < 2) {
    await sleep(1);
  }

  const closing = pqe.close();
  await sleep(20);
  gate.resolve(undefined);
  const [stream, snapshot] = await Promise.all(answers);
  await closing;
  assert.equal(stream?.status, 200);
  assert.match(stream.text, /"type":"complete".*"status":"full"/u);
  assert.equal(snapshot?.status, 200);
  assert.match(snapshot.text, /"status":"full"/u);
  assert.deepEqual(phases, ["started", "released"]);
});

void test("a request that is just arriving is refused with an answer", async (t) => {
  const { pqe, port, phases } = await application();
  const [arrived, partial] = await Promise.all([secure(t, port), secure(t, port)]);
  const answers = [arrived, partial].map(async (socket) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    await gone(socket);
    return Buffer.concat(chunks).toString();
  });
  const head = "GET /health HTTP/1.1\r\nhost: localhost\r\n";
  partial.write(head);
  await sleep(50);

  // The server has not read this one when it starts to close.
  arrived.write(`${head}\r\n`);
  const closing = pqe.close();
  await sleep(50);
  partial.write("\r\n");
  for (const answer of await Promise.all(answers)) {
    assert.match(answer, /^HTTP\/1\.1 503 /u);
    assert.match(answer, /"code":"OVERLOADED"/u);
  }
  await closing;
  assert.deepEqual(phases, ["started", "released"]);
});

/** The listener alone, for what an application cannot arrange. */
async function listener(onRequest: RequestListener) {
  const server = createQueryListener(tls, onRequest);
  const connections = new ListenerConnections(server);
  await listenOn(server, host, 0);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { connections, port: address.port };
}

void test("a slow reader receives the whole answer although others end before it", async (t) => {
  const text = "x".repeat(8 * 1024 * 1024);
  const all = deferred<undefined>();
  const gate = deferred<undefined>();
  let running = 0;
  const { connections, port } = await listener((request, response) => {
    if (++running === 3) {
      all.resolve(undefined);
    }
    void gate.promise.then(() => response.end(request.url === "/large" ? text : "small"));
  });
  const post = client(t, port);
  const answers = [post("/small"), post("/large", "", "text/plain", 300), post("/small")];
  await all.promise;

  const closing = elapsed(connections.close());
  await sleep(20);
  // The large answer still waits in the memory of the server when the small ones have ended.
  gate.resolve(undefined);
  const [first, large, second] = await Promise.all(answers);
  assert.deepEqual([first?.text, second?.text], ["small", "small"]);
  assert.equal(large?.text.length, text.length);
  assert.ok((await closing) < promptMs + 300);
});

void test("a handshake that ends during the shutdown does not hold it", async (t) => {
  const { connections, port } = await listener((_request, response) => response.end());
  const socket = owned(t, connectTls({ host, port, ca: tls.cert, servername: "localhost" }));
  const ended = gone(socket);
  // Now the server knows the TCP connection; the certificate exchange is still to come.
  await once(socket, "connect");
  assert.ok((await elapsed(connections.close())) < promptMs);
  await ended;
});

void test("the provider and the control server do not wait for unused connections either", async (t) => {
  const provider = { ready: true, drain: async () => undefined };
  const service = {
    ready: true,
    dispatch: () => Promise.reject(new Error("NOT_USED")),
    lookup: () => Promise.reject(new Error("NOT_USED")),
  };
  const servers = [
    new ProviderServer(
      provider as unknown as CooperativeProvider,
      systemClock,
      tls,
      "c".repeat(32),
    ),
    new ControlServer(service, systemClock, tls),
  ];
  for (const server of servers) {
    await server.listen(host, 0);
    const address = server.server.address();
    assert.ok(address && typeof address !== "string");
    const post = client(t, address.port);
    const socket = await secure(t, address.port);
    const ended = gone(socket);
    const { status } = await post("/unknown");
    assert.ok(status && status >= 400);
    assert.ok((await elapsed(server.close())) < promptMs);
    await ended;
  }
});
