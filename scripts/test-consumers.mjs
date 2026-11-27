import {
  referenceBrowserSession,
  launchQualificationBrowser,
  closeQualificationBrowser,
} from "./qualification/reference-browser.ts";
import { browserArtifactFor } from "./qualification/reference-browser-contract.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, cp, mkdir, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import ts from "typescript";
import { build } from "esbuild";
import { verifyNativeHydration } from "../tests/consumers/native-hydration.mjs";
const execute = promisify(execFile);
const packed = JSON.parse(await readFile(".runtime/latest-package.json", "utf8"));
assert.equal(
  createHash("sha256")
    .update(await readFile(packed.path))
    .digest("hex"),
  packed.sha256,
);
const evidence = resolve("artifacts/consumers", new Date().toISOString().replaceAll(":", "-"));
await mkdir(evidence, { recursive: true });
process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(".cache/playwright");
const { chromium, webkit } = await import("playwright");
const outcomes = [];
const nativeDirectory = process.argv[2] === "--native-ssr" ? resolve(process.argv[3]) : undefined;
if (process.argv.length > 2 && !nativeDirectory) {
  throw new Error("INVALID_CONSUMER_QUALIFICATION_ARGUMENTS");
}
const browserSession = await referenceBrowserSession();
let browserVerification;
try {
  for (const branch of ["react18", "react19"]) {
    const temporary = await mkdtemp("/private/tmp/pqe-packed-consumer-");
    const root = JSON.parse(await readFile(`tests/consumers/${branch}/package.json`, "utf8"));
    const baselineLock = JSON.parse(
      await readFile(`tests/consumers/${branch}/package-lock.json`, "utf8"),
    );
    root.dependencies["progressive-query-engine"] = `file:${packed.path}`;
    await writeFile(join(temporary, "package.json"), JSON.stringify(root, null, 2) + "\n");
    await writeFile(
      join(temporary, "package-lock.json"),
      JSON.stringify(baselineLock, null, 2) + "\n",
    );
    const installOptions = {
      cwd: temporary,
      env: { ...process.env, npm_config_cache: resolve(".runtime/npm-cache") },
      maxBuffer: 1024 * 1024,
    };
    await execute(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      installOptions,
    );
    const consumerLock = JSON.parse(await readFile(join(temporary, "package-lock.json"), "utf8"));
    for (const [path, info] of Object.entries(baselineLock.packages)) {
      if (path) {
        assert.equal(
          consumerLock.packages[path]?.version,
          info.version,
          `Frozen consumer version changed: ${path}`,
        );
        assert.equal(
          consumerLock.packages[path]?.integrity,
          info.integrity,
          `Frozen consumer integrity changed: ${path}`,
        );
      }
    }
    await execute("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], installOptions);
    for (const name of [
      "fixture.mjs",
      "component.mjs",
      "browser.mjs",
      "render.mjs",
      "imports.mjs",
      "driver-mismatch.mjs",
    ]) {
      await cp(`tests/consumers/${name}`, join(temporary, name));
    }
    const sourcePath = join(temporary, "consumer.ts");
    const positive = await readFile("tests/consumers/types.ts.txt", "utf8");
    await writeFile(sourcePath, positive);
    const options = {
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      exactOptionalPropertyTypes: true,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2023,
      lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      types: ["react"],
      typeRoots: [join(temporary, "node_modules/@types")],
    };
    const program = ts.createProgram([sourcePath], options);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.deepEqual(
      diagnostics.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")),
      [],
    );
    assert.equal(
      program
        .getSourceFiles()
        .some(
          (file) =>
            file.fileName.includes("@types/node") || file.fileName.includes("/infrastructure/"),
        ),
      false,
      "Browser declarations must remain Node independent",
    );
    await writeFile(
      sourcePath,
      positive +
        '\nstore.run({ size: "invalid" });\ncontract.authorize;\ncreateQueryStore({ contract, groups: ["absent"], transport: fetchTransport(contract, { endpoint: "https://pqe.example", format: "ndjson" }), clientBudgetMs: 3000 });\n',
    );
    const negative = ts.getPreEmitDiagnostics(ts.createProgram([sourcePath], options));
    assert.equal(negative.length, 3);
    assert.deepEqual(negative.map((item) => item.code).sort(), [2322, 2322, 2339]);
    const serverPath = join(temporary, "server-consumer.ts");
    const serverSource = await readFile("tests/consumers/server-types.ts.txt", "utf8");
    const serverOptions = { ...options, types: ["node", "react"] };
    await writeFile(serverPath, serverSource);
    const serverPositive = ts.getPreEmitDiagnostics(ts.createProgram([serverPath], serverOptions));
    assert.deepEqual(
      serverPositive.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")),
      [],
    );
    await writeFile(
      serverPath,
      serverSource + "\n" + (await readFile("tests/consumers/server-negatives.ts.txt", "utf8")),
    );
    const serverNegative = ts.getPreEmitDiagnostics(ts.createProgram([serverPath], serverOptions));
    assert.deepEqual(serverNegative.map((item) => item.code).sort(), [2322, 2322, 2339, 2339]);
    const require = createRequire(join(temporary, "package.json"));
    const bundled = await build({
      entryPoints: [join(temporary, "browser.mjs")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      metafile: true,
      define: { "process.env.NODE_ENV": '"development"' },
    });
    const js = bundled.outputFiles[0]?.text;
    assert.ok(js);
    const inputs = Object.keys(bundled.metafile.inputs);
    assert.equal(
      inputs.some((path) =>
        /node:|\/infrastructure\/|\/reference-provider\/|\/execution\/application\/(?:generic-engine|query-definition|source-facade)/u.test(
          path,
        ),
      ),
      false,
    );
    assert.equal(
      /providerDestinationToken|pqe_pro_reader|PRIVATE_RUNTIME_CONFIGURATION_REQUIRED/u.test(js),
      false,
    );
    assert.equal(
      inputs.some(
        (path) => path.includes(temporary) && path.endsWith("node_modules/react/index.js"),
      ),
      true,
    );
    const rendered = await execute(process.execPath, ["render.mjs"], { cwd: temporary });
    const markup = JSON.parse(rendered.stdout);
    assert.equal(markup.first, markup.second);
    const html = `<!doctype html><html><body><div id="app">${markup.first}</div><script id="pqe-hydration" type="application/json">${markup.snapshot}</script><script type="module" src="/app.js"></script></body></html>`;
    const server = createServer((req, res) => {
      res.setHeader("content-type", req.url === "/app.js" ? "text/javascript" : "text/html");
      res.end(req.url === "/app.js" ? js : html);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      for (const [name, type] of [
        ["chromium", chromium],
        ["webkit", webkit],
      ]) {
        const browser = await launchQualificationBrowser(type);
        try {
          const page = await browser.newPage();
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("console", (message) => {
            if (message.type() === "error") {
              errors.push(message.text());
            }
          });
          await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: "networkidle" });
          const before = await page.evaluate(() => window.pqeQualification.snapshot());
          assert.equal(before.opens, 0);
          assert.equal(before.state, "complete");
          assert.equal(before.diagnostics.subscribers, 2);
          assert.equal(before.diagnostics.owners, 1);
          await page.locator("#toggle").click();
          await page.waitForFunction(
            () => window.pqeQualification.snapshot().diagnostics.subscribers === 1,
          );
          await page.locator("#refresh").click();
          await page.waitForFunction(
            () =>
              window.pqeQualification.snapshot().opens === 1 &&
              window.pqeQualification.snapshot().state === "complete",
          );
          await page.evaluate(() => window.pqeQualification.hold());
          await page.locator("#refresh").click();
          await page.waitForFunction(
            () =>
              window.pqeQualification.snapshot().opens === 2 &&
              window.pqeQualification.snapshot().state === "running",
          );
          await page.evaluate(() => window.pqeQualification.unmount());
          await page.waitForFunction(
            () => window.pqeQualification.snapshot().diagnostics.activeRuns === 0,
          );
          const after = await page.evaluate(() => window.pqeQualification.snapshot());
          assert.equal(after.aborts, 1);
          assert.equal(after.closes, 2);
          assert.equal(after.state, "disposed");
          assert.equal(after.diagnostics.subscribers, 0);
          assert.equal(after.diagnostics.owners, 0);
          assert.equal(await page.evaluate(() => globalThis.pwned), undefined);
          assert.deepEqual(errors, []);
          outcomes.push({
            branch,
            browser: name,
            browserVersion: browser.version(),
            artifact: browserArtifactFor(name, browser.version()),
            passed: true,
            scope:
              "Packed consumer and real React/browser; transport is a controlled local fixture, not production proxy evidence",
          });
        } finally {
          await closeQualificationBrowser(browser);
        }
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await writeFile(
      join(evidence, `${branch}-metafile.json`),
      JSON.stringify(bundled.metafile, null, 2) + "\n",
    );
    const imports = await execute(process.execPath, ["imports.mjs"], { cwd: temporary });
    await writeFile(join(evidence, `${branch}-imports.log`), imports.stdout);
    const driverMismatch = await execute(process.execPath, ["driver-mismatch.mjs"], {
      cwd: temporary,
    });
    await writeFile(join(evidence, `${branch}-driver-mismatch.log`), driverMismatch.stdout);
    if (nativeDirectory) {
      outcomes.push(
        ...(await verifyNativeHydration({
          temporary,
          evidence,
          branch,
          directory: nativeDirectory,
          browsers: [
            ["chromium", chromium],
            ["webkit", webkit],
          ],
        })),
      );
    }
    await cp(join(temporary, "package-lock.json"), join(evidence, `${branch}-consumer-lock.json`));
    assert.ok((await stat(require.resolve("progressive-query-engine/browser"))).isFile());
  }
} finally {
  browserVerification = await browserSession.finish();
  await writeFile(
    join(evidence, "reference-browser.json"),
    JSON.stringify(browserVerification, null, 2) + "\n",
    { flag: "wx" },
  );
}
await writeFile(
  join(evidence, "results.json"),
  JSON.stringify(
    { tarball: packed.sha256, outcomes, browserVerification, publication: "not performed" },
    null,
    2,
  ) + "\n",
);
process.stdout.write(`[pqe] packed React 18/19 + Chromium/WebKit consumers passed: ${evidence}\n`);
