// `pqe.fetch` in a route handler of a real Next.js application, in the production builds of both
// bundlers and in the development server.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, webkit } from "playwright";
import { createApp } from "./host.mjs";

const route = "/api/pqe/v1/query/ndjson";
const question = (slowMs = 1) =>
  JSON.stringify({
    protocolVersion: 1,
    query: "board.v1",
    input: { slowMs },
    defer: ["fast", "slow"],
  });

/** One request on its own connection. `at` holds the arrival of each event in milliseconds. */
function post(origin, { path = route, body = question(), headers = {}, onEvent } = {}) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const started = performance.now();
  const outgoing = httpRequest(
    origin + path,
    {
      method: "POST",
      agent: false,
      headers: { "content-type": "application/json", cookie: "user=ann", ...headers },
    },
    (response) => {
      const at = {};
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
        for (const line of text.split("\n").slice(0, -1)) {
          const event = JSON.parse(line);
          at[event.group ?? event.type] ??= performance.now() - started;
          onEvent?.(event, outgoing);
        }
      });
      response.on("error", () => undefined);
      response.on("close", () => {
        const { statusCode: status, headers: received, complete } = response;
        resolve({ status, headers: received, complete, text, at });
      });
    },
  );
  outgoing.on("error", reject);
  outgoing.end(body);
  return promise;
}
const stateOf = async (origin) => (await fetch(`${origin}/api/state`)).json();
async function until(check, what) {
  const deadline = performance.now() + 5000;
  while (!(await check())) {
    assert.ok(performance.now() < deadline, what);
    await sleep(10);
  }
}

async function checkStreams(origin) {
  const answer = await post(origin, {
    body: question(400),
    headers: { "accept-encoding": "gzip, br" },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers["content-type"], "application/x-ndjson; charset=utf-8");
  assert.equal(answer.headers["content-encoding"], undefined);
  assert.match(answer.text, /"owner":"ann"/u);
  // Nothing between the engine and the client collects the events.
  assert.ok(answer.at.fast < answer.at.slow - 300, JSON.stringify(answer.at));
  assert.ok("complete" in answer.at);
}

async function checkRefusals(origin) {
  const cases = [
    [{ headers: { cookie: "" } }, 401, "UNAUTHENTICATED"],
    [{ headers: { "content-type": "text/plain" } }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    [{ path: "/api/pqe/v1/other" }, 404, "NOT_FOUND"],
    [{ body: "{" }, 400, "INVALID_REQUEST"],
    [{ body: " ".repeat(1048576) }, 413, "REQUEST_TOO_LARGE"],
  ];
  for (const [options, status, code] of cases) {
    const answer = await post(origin, options);
    assert.deepEqual([answer.status, JSON.parse(answer.text).code], [status, code]);
  }
}

async function checkDeparture(origin) {
  const before = await stateOf(origin);
  await post(origin, {
    body: question(1000),
    onEvent(event, outgoing) {
      if (event.group === "fast") {
        outgoing.destroy();
      }
    },
  });
  await until(
    async () => (await stateOf(origin)).terminals.length > before.terminals.length,
    "the request of a client that left is still running",
  );
  const after = await stateOf(origin);
  assert.equal(after.terminals.at(-1), "interrupted cancelled released");
  assert.equal(after.cancelled, before.cancelled + 1);
  assert.equal(after.running, 0);
}

/** `cookies()` inside identity and loaders belongs to the request, also when calls wait in a queue. */
async function checkUsers(origin) {
  const users = Array.from({ length: 12 }, (_, index) => `user${index}`);
  const answers = await Promise.all(
    users.map((user) => post(origin, { headers: { cookie: `user=${user}` } })),
  );
  for (const [index, { status, text }] of answers.entries()) {
    assert.equal(status, 200);
    const named = new Set(text.match(/user\d+/gu));
    assert.deepEqual([...named], [users[index]]);
  }
}

/** A client that stops reading loses the work at the write limit, and never sees a normal end. */
async function checkStoppedReader(origin) {
  const { hostname, port } = new URL(origin);
  const socket = connect(Number(port), hostname);
  socket.on("error", () => undefined);
  socket.write("POST /api/flood HTTP/1.1\r\nhost: test\r\ncontent-length: 0\r\n\r\n");
  socket.pause();
  const flood = async () => (await fetch(`${origin}/api/flood`)).json();
  await until(async () => (await flood()).failedAfterMs !== null, "the write did not give up");
  const { writes, failedAfterMs } = await flood();
  assert.ok(failedAfterMs >= 245 && failedAfterMs < 1000, `${failedAfterMs} ms`);
  assert.ok(writes > 0 && writes < 2048, `${writes} writes`);

  let end = "";
  socket.on("data", (chunk) => {
    end = (end + chunk.toString("latin1")).slice(-5);
  });
  socket.resume();
  await new Promise((resolve) => socket.once("close", resolve));
  assert.notEqual(end, "0\r\n\r\n");
}

async function checkBrowser(browserType, origin, expectedCreated) {
  const browser = await browserType.launch();
  try {
    const context = await browser.newContext();
    await context.addCookies([{ name: "user", value: "bob", url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const response = await page.goto(origin);
    const html = await response.text();
    assert.match(html, /one for bob/u);
    assert.doesNotMatch(html, /private-tenant/u);
    await page.waitForFunction(() => globalThis.pqeStore?.diagnostics().owners === 1);
    const rendered = await page.locator("#request").innerText();

    // The fast group is on the screen while the slow one still runs.
    await page.evaluate(() => globalThis.pqeStore.run({ slowMs: 500 }));
    await page.waitForFunction(
      () =>
        globalThis.document.querySelector("#fast").textContent === "one for bob" &&
        globalThis.document.querySelector("#slow").textContent === "" &&
        globalThis.document.querySelector("#status").textContent === "running",
    );
    await page.waitForFunction(
      () => globalThis.document.querySelector("#status").textContent === "complete",
    );
    assert.equal(await page.locator("#slow").innerText(), "one for bob");
    assert.notEqual(await page.locator("#request").innerText(), rendered);
    assert.equal(await page.locator("#owner").innerText(), "bob");

    // A closed tab ends the work on the server.
    const before = await stateOf(origin);
    await page.evaluate(() => globalThis.pqeStore.run({ slowMs: 1000 }));
    await page.waitForFunction(
      () => globalThis.document.querySelector("#fast").textContent === "one for bob",
    );
    await page.close();
    await until(
      async () => (await stateOf(origin)).cancelled > before.cancelled,
      "the work of a closed tab is still running",
    );
    assert.equal((await stateOf(origin)).created, expectedCreated);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const bundler of ["webpack", "turbopack"]) {
  test(`a route handler built with ${bundler}`, { timeout: 180000 }, async (t) => {
    const app = await createApp("tests/consumers/next/handler");
    let server;
    try {
      const built = await app.build(bundler);
      assert.doesNotMatch(built, /pqe created/u, "the build started PQE");

      server = await app.start({ TEST_FAIL_FIRST_START: "1" });
      const { origin } = server;
      await t.test("a failed start is tried again by the next request", async () => {
        assert.equal((await post(origin)).status, 500);
        assert.equal((await post(origin)).status, 200);
        assert.match(server.output(), /SERVICE_NOT_READY/u);
      });
      await t.test("events arrive one by one and uncompressed", () => checkStreams(origin));
      await t.test("refused requests get their problem document", () => checkRefusals(origin));
      await t.test("a client that leaves cancels the work", () => checkDeparture(origin));
      await t.test("cookies() never mixes users", () => checkUsers(origin));
      await t.test("a client that stops reading", () => checkStoppedReader(origin));
      for (const browserType of [chromium, webkit]) {
        await t.test(browserType.name(), () => checkBrowser(browserType, origin, 2));
      }
      await t.test("route, page and instrumentation share one instance", async () => {
        const { copies, created, closed } = await stateOf(origin);
        assert.ok(copies > 1, "Next.js did not copy the module, so this test proves nothing");
        // The first of the two failed.
        assert.deepEqual([created, closed], [2, 1]);
      });
      await t.test("SIGTERM lets a request finish and closes PQE", async () => {
        const running = Promise.withResolvers();
        const answer = post(origin, {
          body: question(600),
          onEvent: (event) => event.group === "fast" && running.resolve(),
        });
        await running.promise;
        const code = server.stop();
        assert.match((await answer).text, /"type":"complete"/u);
        assert.equal(await code, 143);
        assert.match(server.output(), /pqe closed/u);
      });
    } finally {
      await server?.stop();
      await app.remove();
    }
  });

  test(`an edit under next dev with ${bundler}`, { timeout: 120000 }, async () => {
    const app = await createApp("tests/consumers/next/handler");
    let server;
    try {
      server = await app.start({}, bundler);
      const { origin } = server;
      const page = async () => (await fetch(origin, { headers: { cookie: "user=ann" } })).text();
      assert.match((await post(origin)).text, /one for ann/u);
      assert.match(await page(), /one for ann/u);

      const file = join(app.directory, "lib/pqe.js");
      const source = await readFile(file, "utf8");
      await writeFile(file, source.replace('version = "one"', 'version = "two"'));
      await until(
        async () => (await post(origin)).text.includes("two for ann"),
        "the edit has no effect",
      );
      assert.match(await page(), /two for ann/u);
      assert.match((await post(origin)).text, /two for ann/u);
      await until(async () => {
        const { created, closed } = await stateOf(origin);
        return created - closed === 1;
      }, "an instance from before the edit is still open");
    } finally {
      await server?.stop();
      await app.remove();
    }
  });
}
