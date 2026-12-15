import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { chromium, webkit } from "playwright";

const cli = resolve("node_modules/next/dist/bin/next");
test(
  "Next App Router serves isolated public snapshots and hydrates each once",
  { timeout: 180000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "pqe-next-"));
    const env = {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: "1",
      NODE_ENV: "production",
      NO_COLOR: "1",
    };
    try {
      await cp(join(import.meta.dirname, "app"), join(cwd, "app"), { recursive: true });
      await symlink(resolve("node_modules"), join(cwd, "node_modules"), "dir");
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({ name: "pqe-next-test", type: "module", private: true }),
      );
      await promisify(execFile)(process.execPath, [cli, "build", "--webpack"], {
        cwd,
        env,
        timeout: 120000,
      });
      const server = spawn(process.execPath, [cli, "start", "-H", "127.0.0.1", "-p", "0"], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "inherit"],
      });
      const closed = once(server, "exit");
      try {
        const origin = await new Promise((accept, reject) => {
          let output = "";
          const timer = setTimeout(() => reject(new Error("NEXT_LISTEN_TIMEOUT")), 20000);
          server.stdout.on("data", (chunk) => {
            output = (output + chunk.toString()).slice(-4096);
            const address = /http:\/\/127\.0\.0\.1:\d+/u.exec(output);
            if (address && output.includes("Ready")) {
              clearTimeout(timer);
              accept(address[0]);
            }
          });
          server.once("error", reject);
          server.once("exit", () => {
            clearTimeout(timer);
            reject(new Error("NEXT_STOPPED"));
          });
        });
        const seen = new Set();
        for (const browserType of [chromium, webkit]) {
          await t.test(browserType.name(), async () => {
            const browser = await browserType.launch();
            try {
              const page = await browser.newPage();
              page.setDefaultTimeout(12000);
              const errors = [];
              page.on("pageerror", (error) => errors.push(error.message));
              page.on("console", (message) => {
                if (message.type() === "error") {
                  errors.push(message.text());
                }
              });
              page.on("requestfailed", (req) => {
                errors.push(
                  `${req.method()} ${new URL(req.url()).pathname} ${req.failure().errorText}`,
                );
              });
              const reads = [];
              page.on("request", (req) => {
                if (req.method() === "POST" && req.url() === origin + "/query") {
                  reads.push(req.postDataJSON());
                }
              });
              const response = await page.goto(origin);
              assert.equal(response.status(), 200);
              const body = await response.text();
              assert.match(body, /server-rendered/u);
              assert.doesNotMatch(body, /private-tenant|private-viewer/u);
              await page.waitForFunction(() => globalThis.pqeStore?.diagnostics().owners === 1);
              const id = await page.locator("#request").innerText();
              assert.ok(id && body.includes(id) && !seen.has(id));
              seen.add(id);
              assert.equal(await page.locator("#group").innerText(), "4");
              assert.deepEqual(reads, []);
              const gate = Promise.withResolvers();
              await page.route(
                origin + "/query",
                async (route) => {
                  await gate.promise;
                  await route.continue();
                },
                { times: 1 },
              );
              try {
                await page.locator("#refresh").click();
                await page.getByRole("status").filter({ hasText: "Refreshing" }).waitFor();
                assert.equal(await page.locator("#status").innerText(), "running");
                assert.equal(await page.locator("#request").innerText(), id);
                assert.equal(await page.locator("#item").innerText(), "server-rendered");
                assert.equal(await page.locator("#group").innerText(), "4");
                assert.equal(
                  await page.evaluate(() => globalThis.pqeStore.getSnapshot().execution.initial),
                  null,
                );
              } finally {
                gate.resolve();
              }
              await page.waitForFunction(
                (before) =>
                  globalThis.document.querySelector("#status").textContent === "complete" &&
                  globalThis.document.querySelector("#request").textContent !== before,
                id,
              );
              assert.equal(await page.getByRole("status").textContent(), "");
              assert.deepEqual(reads, [
                { protocolVersion: 1, query: "next.items.v1", input: {}, defer: ["detail"] },
              ]);
              await page.evaluate(() => {
                globalThis.previous = globalThis.pqeStore;
              });
              // Chromium can cancel the tail of a Flight response once the new tree commits.
              // Forward one complete server render and verify its seed against the remounted UI.
              // The PQE POST above streams directly from the route handler.
              let navigation;
              await page.route(
                (url) => url.origin === origin && url.pathname === "/",
                async (route) => {
                  const response = await route.fetch({ maxRedirects: 0 });
                  try {
                    navigation = {
                      status: response.status(),
                      type: response.headers()["content-type"],
                      body: await response.text(),
                    };
                    await route.fulfill({ response });
                  } finally {
                    await response.dispose();
                  }
                },
                { times: 1 },
              );
              await page.locator("#navigate").click();
              await page.waitForFunction(
                () =>
                  globalThis.previous.getSnapshot().status === "disposed" &&
                  globalThis.pqeStore !== globalThis.previous,
              );
              assert.equal(await page.locator("#status").innerText(), "complete");
              assert.equal(await page.getByRole("status").textContent(), "");
              assert.equal(navigation.status, 200);
              assert.match(navigation.type, /^text\/x-component\b/u);
              assert.doesNotMatch(navigation.body, /private-tenant|private-viewer/u);
              const nextId = await page.locator("#request").innerText();
              assert.ok(nextId && navigation.body.includes(nextId) && !seen.has(nextId));
              seen.add(nextId);
              assert.equal(reads.length, 1);
              assert.deepEqual(errors, []);
            } finally {
              await browser.close();
            }
          });
        }
      } finally {
        server.kill("SIGTERM");
        await closed;
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
