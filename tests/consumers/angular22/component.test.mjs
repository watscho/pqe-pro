import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import { chromium, webkit } from "playwright";

const exec = promisify(execFile);
test(
  "Angular 22 SSR and real-browser lifespan through the public package",
  { timeout: 60_000 },
  async (t) => {
    const rendered = await exec(process.execPath, [join(import.meta.dirname, "render.mjs")]);
    const html = JSON.parse(rendered.stdout.trim().split("\n").at(-1));
    const bundle = await build({
      entryPoints: [join(import.meta.dirname, "browser.mjs")],
      bundle: true,
      platform: "browser",
      target: "es2022",
      format: "esm",
      metafile: true,
      write: false,
    });
    assert.equal(
      Object.keys(bundle.metafile.inputs).some((file) =>
        /\/infrastructure\/|\/reference-provider\//u.test(file),
      ),
      false,
    );
    const server = createServer((request, response) => {
      const script = request.url === "/app.js";
      response.setHeader("content-type", script ? "text/javascript" : "text/html");
      response.end(script ? bundle.outputFiles[0].text : html);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      for (const type of [chromium, webkit]) {
        await t.test(type.name(), async () => {
          const browser = await type.launch();
          const errors = [];
          try {
            const page = await browser.newPage();
            page.setDefaultTimeout(10000);
            page.on("pageerror", (error) => errors.push(error.message));
            page.on("console", (message) => {
              if (message.type() === "error") {
                errors.push(message.text());
              }
            });
            await page.goto(`http://127.0.0.1:${server.address().port}`, {
              waitUntil: "domcontentloaded",
            });
            await page.waitForFunction(
              () => globalThis.pqeQualification?.snapshot().diagnostics.owners === 1,
            );
            const mounted = await page.evaluate(() => globalThis.pqeQualification.snapshot());
            assert.equal(mounted.opens, 0);
            assert.equal(mounted.state, "complete");
            assert.equal(mounted.diagnostics.subscribers, 2);
            await page.locator("#refresh").click();
            for (const id of ["status", "subscription"]) {
              await page.locator(`#${id}[data-generation="1"]`).waitFor();
            }
            await page.waitForFunction(
              () => globalThis.pqeQualification.snapshot().state === "complete",
            );
            await page.locator("#toggle").click();
            await page.waitForFunction(
              () => globalThis.pqeQualification.snapshot().diagnostics.subscribers === 1,
            );
            await page.evaluate(() => globalThis.pqeQualification.hold());
            await page.locator("#refresh").click();
            await page.waitForFunction(() => {
              const snapshot = globalThis.pqeQualification.snapshot();
              return snapshot.opens === 2 && snapshot.state === "running";
            });
            await page.locator('#text[data-request="consumer-1"][aria-busy="true"]').waitFor();
            await page.evaluate(() => globalThis.pqeQualification.sendInitial());
            await page.locator('#text[data-request="consumer-2"][aria-busy="false"]').waitFor();
            await page.evaluate(() => globalThis.pqeQualification.unmount());
            await page.waitForFunction(
              () => globalThis.pqeQualification.snapshot().diagnostics.activeRuns === 0,
            );
            const closed = await page.evaluate(() => globalThis.pqeQualification.snapshot());
            assert.equal(closed.aborts, 1);
            assert.equal(closed.closes, 2);
            assert.equal(closed.state, "disposed");
            assert.equal(closed.diagnostics.owners, 0);
            assert.equal(closed.diagnostics.subscribers, 0);
            assert.equal(await page.evaluate(() => globalThis.pwned), undefined);
            assert.deepEqual(errors, []);
          } catch (error) {
            throw new Error(`Angular fixture failed in ${type.name()}: ${errors.join(" | ")}`, {
              cause: error,
            });
          } finally {
            await browser.close();
          }
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
