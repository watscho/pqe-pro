import {
  launchQualificationBrowser,
  closeQualificationBrowser,
} from "../../scripts/qualification/reference-browser.ts";
import { browserArtifactFor } from "../../scripts/qualification/reference-browser-contract.ts";
import assert from "node:assert/strict";
import { readFile, writeFile, cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "esbuild";
import { guardProfile } from "../pro/profiles.mjs";
import { proxyFixture } from "../pro/proxy-fixture.ts";

const execute = promisify(execFile);

/** Native core/data provenance and packed React/browser hydration are separate, explicit boundaries. */
export async function verifyNativeHydration({ temporary, evidence, branch, directory, browsers }) {
  const lock = JSON.parse(await readFile(".runtime/resilience.lock", "utf8"));
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  assert.equal(lock.target, "pro-ssr");
  assert.equal(lock.runId, manifest.runId);
  assert.equal(manifest.suite, "ssr");
  assert.equal(resolve(directory), process.env.PQE_EVIDENCE_DIR);
  for (const name of [
    "native-contract.ts",
    "native-panel.tsx",
    "native-browser.tsx",
    "native-render.mjs",
  ]) {
    await cp(join("tests/consumers", name), join(temporary, name));
  }
  await build({
    entryPoints: [join(temporary, "native-render.mjs")],
    outfile: join(temporary, "native-render.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    jsx: "automatic",
  });
  const bundle = await build({
    entryPoints: [join(temporary, "native-browser.tsx")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    metafile: true,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
  });
  assert.equal(
    Object.keys(bundle.metafile.inputs).some((path) =>
      /node:|\/infrastructure\/|\/reference-provider\//u.test(path),
    ),
    false,
  );
  const javascript = bundle.outputFiles[0]?.text;
  assert.ok(javascript);
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  let requests = 0;
  const upstream = createServer(
    {
      key: await readFile(join(profile.directory, "server.key")),
      cert: await readFile(join(profile.directory, "server.crt")),
      minVersion: "TLSv1.2",
    },
    (request, response) => {
      requests++;
      request.resume();
      response.writeHead(404, { "content-type": "application/json" });
      response.end('{"code":"NO_SSR_CONTINUATION"}');
    },
  );
  await new Promise((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  let proxy;
  const outcomes = [];
  const assets = resolve(".runtime/native-ssr-assets", randomUUID());
  await mkdir(assets, { recursive: true, mode: 0o700 });
  try {
    proxy = await proxyFixture(`https://127.0.0.1:${address.port}`, ca, assets);
    for (const sourceProfile of ["pg17", "pg18"]) {
      const snapshotFile = join(directory, `${sourceProfile}-work-ssr.json`);
      const rendered = JSON.parse(
        (await execute(process.execPath, ["native-render.js", snapshotFile], { cwd: temporary }))
          .stdout,
      );
      assert.equal(rendered.ids.length, 18);
      const id = `native-${branch}-${sourceProfile}-${randomUUID()}`;
      await writeFile(join(assets, `${id}.js`), javascript);
      await writeFile(
        join(assets, `${id}.html`),
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui;margin:16px}main{max-width:960px;margin:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px;border-bottom:1px solid #ccc;overflow-wrap:anywhere}</style></head><body><div id="app">${rendered.markup}</div><script id="pqe-hydration" type="application/json">${rendered.snapshot}</script><script type="module" src="/${id}.js"></script></body></html>`,
      );
      for (const [name, type] of browsers) {
        const browser = await launchQualificationBrowser(type);
        try {
          // The local browser context alone bypasses the private test CA; the Nginx upstream verifies it.
          const context = await browser.newContext({
            ignoreHTTPSErrors: true,
            viewport: { width: 390, height: 844 },
          });
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("console", (message) => {
            if (message.type() === "error") {
              errors.push(message.text());
            }
          });
          const before = requests;
          await page.goto(`${proxy.origin}/${id}.html`, { waitUntil: "networkidle" });
          const state = await page.evaluate(() => window.nativeHydration.snapshot());
          assert.equal(state.status, "complete");
          assert.equal(state.opens, 0);
          assert.equal(state.diagnostics.activeRuns, 0);
          assert.equal(state.diagnostics.owners, 1);
          assert.equal(state.diagnostics.subscribers, 1);
          assert.equal(
            requests,
            before,
            "Hydration performs no request or implicit SSR continuation",
          );
          assert.deepEqual(
            await page
              .locator("tbody tr")
              .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-id"))),
            rendered.ids,
          );
          assert.equal(await page.getByRole("status").textContent(), "complete");
          assert.ok((await page.locator("main").textContent()).includes("Ready cells: 72"));
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
          await page.screenshot({
            path: join(evidence, `${branch}-${sourceProfile}-${name}-native-ssr.png`),
            fullPage: true,
          });
          await page.evaluate(() => window.nativeHydration.unmount());
          await page.waitForFunction(
            () => window.nativeHydration.snapshot().diagnostics.owners === 0,
          );
          const final = await page.evaluate(() => window.nativeHydration.snapshot());
          assert.equal(final.diagnostics.subscribers, 0);
          assert.equal(final.diagnostics.activeRuns, 0);
          assert.equal(final.status, "disposed");
          assert.deepEqual(errors, []);
          outcomes.push({
            branch,
            browser: name,
            browserVersion: browser.version(),
            artifact: browserArtifactFor(name, browser.version()),
            sourceProfile,
            readyCells: 72,
            cards: 18,
            automaticFetches: 0,
            passed: true,
            scope:
              "Real PG TLS core snapshot -> packed React SSR -> real Nginx HTTPS hydration; refresh is covered separately by controlled consumers",
          });
        } finally {
          await closeQualificationBrowser(browser);
        }
      }
    }
  } finally {
    try {
      await proxy?.close();
    } finally {
      upstream.closeAllConnections();
      await new Promise((resolve, reject) =>
        upstream.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
  await writeFile(
    join(evidence, `${branch}-native-metafile.json`),
    JSON.stringify(bundle.metafile, null, 2) + "\n",
  );
  return outcomes;
}
