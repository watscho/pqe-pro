import {
  referenceBrowserSession,
  launchQualificationBrowser,
  closeQualificationBrowser,
} from "./qualification/reference-browser.ts";
import { browserArtifactFor } from "./qualification/reference-browser-contract.ts";
import { claimRunLock } from "./run-lock.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, cp, mkdir, stat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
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
const packed = JSON.parse(await readFile(".runtime/latest-packages.json", "utf8"));
for (const tarball of Object.values(packed.packages)) {
  assert.equal(
    createHash("sha256")
      .update(await readFile(tarball.path))
      .digest("hex"),
    tarball.sha256,
  );
}
/** The packed packages each consumer installs from local tarballs, never from a registry. */
const consumerPackages = {
  node: ["@pqe-pro/core", "@pqe-pro/node", "@pqe-pro/source-postgres"],
  react18: ["@pqe-pro/core", "@pqe-pro/browser", "@pqe-pro/react"],
  react19: ["@pqe-pro/core", "@pqe-pro/browser", "@pqe-pro/react"],
  vue35: ["@pqe-pro/core", "@pqe-pro/browser", "@pqe-pro/vue"],
};
const evidence = resolve("artifacts/consumers", new Date().toISOString().replaceAll(":", "-"));
await mkdir(evidence, { recursive: true });
process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(".cache/playwright");
const { chromium, webkit } = await import("playwright");
const outcomes = [];
const nativeDirectory = process.argv[2] === "--native-ssr" ? resolve(process.argv[3]) : undefined;
if (process.argv.length > 2 && !nativeDirectory) {
  throw new Error("INVALID_CONSUMER_QUALIFICATION_ARGUMENTS");
}

/**
 * PQE_CONSUMER_BROWSER=playwright is an explicitly selected portable mode for hosts without the
 * reference browser, such as CI: stock Playwright Chromium, no reference bundle verification, and
 * results labelled as such. Unset keeps the reference browser. It is never release evidence, so it is
 * refused under a qualification parent and for the native SSR stage.
 */
const browserMode = process.env.PQE_CONSUMER_BROWSER;
if (browserMode !== undefined && browserMode !== "playwright") {
  throw new Error("INVALID_CONSUMER_BROWSER_MODE");
}
const portable = browserMode === "playwright";
if (portable && (nativeDirectory || process.env.PQE_REFERENCE_BROWSER_GUARD !== undefined)) {
  throw new Error("PORTABLE_CONSUMER_BROWSER_OUTSIDE_QUALIFICATION_ONLY");
}
const stockBrowsers = new Set();
let unsettledStockLaunches = 0;

async function launchConsumerBrowser(type) {
  if (!portable) {
    return await launchQualificationBrowser(type);
  }
  // As on the reference path, a rejected launch may have created a process and keeps the lock.
  unsettledStockLaunches++;
  const browser = await type.launch({ headless: true });
  stockBrowsers.add(browser);
  unsettledStockLaunches--;
  return browser;
}

async function closeConsumerBrowser(browser) {
  await closeQualificationBrowser(browser);
  stockBrowsers.delete(browser);
}

/** The shared run lock without bundle verification; kept when browser cleanup is unconfirmed. */
async function stockBrowserSession() {
  const lock = await claimRunLock("test-consumers-stock-playwright");
  return {
    async finish() {
      if (stockBrowsers.size !== 0 || unsettledStockLaunches !== 0) {
        throw new Error("CONSUMER_BROWSER_CLEANUP_UNCONFIRMED_LOCK_RETAINED");
      }
      await lock.release();
      return { mode: "stock-playwright", referenceBundleVerified: false };
    },
  };
}

const temporaryRoot = portable ? await realpath(tmpdir()) : "/private/tmp";

/** Installs one consumer with its frozen lockfile plus the packed @pqe-pro tarballs it names. */
async function installConsumer(branch) {
  const temporary = await mkdtemp(join(temporaryRoot, "pqe-packed-consumer-"));
  const root = JSON.parse(await readFile(`tests/consumers/${branch}/package.json`, "utf8"));
  const baselineLock = JSON.parse(
    await readFile(`tests/consumers/${branch}/package-lock.json`, "utf8"),
  );
  for (const name of consumerPackages[branch]) {
    const tarball = packed.packages[name];
    assert.ok(tarball, `Missing packed tarball: ${name}`);
    root.dependencies[name] = `file:${tarball.path}`;
  }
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
  // Every @pqe-pro package, including transitive siblings, must come from a local tarball.
  for (const [path, info] of Object.entries(consumerLock.packages)) {
    if (/(?:^|\/)node_modules\/@pqe-pro\//u.test(path)) {
      assert.match(
        info.resolved ?? "",
        /^file:/u,
        `@pqe-pro package not from a local tarball: ${path}`,
      );
    }
  }
  await execute("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], installOptions);
  return { temporary };
}

const typeOptions = (temporary, types) => ({
  strict: true,
  noEmit: true,
  skipLibCheck: false,
  exactOptionalPropertyTypes: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2023,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  types,
  typeRoots: [join(temporary, "node_modules/@types")],
});

const browserSession = portable ? await stockBrowserSession() : await referenceBrowserSession();
let browserVerification;
try {
  {
    // The server-side consumer: engine, Node server and one source, without React or a browser.
    const branch = "node";
    const { temporary } = await installConsumer(branch);
    for (const name of ["imports.mjs", "driver-mismatch.mjs"]) {
      await cp(`tests/consumers/${name}`, join(temporary, name));
    }
    const serverPath = join(temporary, "server-consumer.ts");
    const serverSource = await readFile("tests/consumers/server-types.ts.txt", "utf8");
    const serverOptions = typeOptions(temporary, ["node"]);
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
    const imports = await execute(process.execPath, ["imports.mjs"], { cwd: temporary });
    await writeFile(join(evidence, `${branch}-imports.log`), imports.stdout);
    const driverMismatch = await execute(process.execPath, ["driver-mismatch.mjs"], {
      cwd: temporary,
    });
    await writeFile(join(evidence, `${branch}-driver-mismatch.log`), driverMismatch.stdout);
    await cp(join(temporary, "package-lock.json"), join(evidence, `${branch}-consumer-lock.json`));
    outcomes.push({
      branch,
      packages: consumerPackages[branch],
      passed: true,
      scope:
        "Packed server-side consumer: type contracts, explicit exports, one shared zod, exact driver versions and the PostgreSQL driver guard; no database or server started",
    });
  }
  const browserConsumers = nativeDirectory
    ? ["react18", "react19"]
    : ["react18", "react19", "vue35"];
  for (const branch of browserConsumers) {
    const vue = branch === "vue35";
    const fixtureDirectory = vue ? "tests/consumers/vue35" : "tests/consumers";
    const { temporary } = await installConsumer(branch);
    for (const name of ["fixture.mjs", "imports.mjs"]) {
      await cp(`tests/consumers/${name}`, join(temporary, name));
    }
    for (const name of ["component.mjs", "browser.mjs", "render.mjs"]) {
      await cp(join(fixtureDirectory, name), join(temporary, name));
    }
    const sourcePath = join(temporary, "consumer.ts");
    const positive = await readFile(join(fixtureDirectory, "types.ts.txt"), "utf8");
    await writeFile(sourcePath, positive);
    const options = typeOptions(temporary, vue ? [] : ["react"]);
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
        '\nstore.run({ size: "invalid" });\ncontract.authorize;\ncreateQueryStore({ contract, groups: ["absent"], transport: fetchTransport(contract, { endpoint: "https://pqe.example", format: "ndjson" }), clientBudgetMs: 3000 });\n' +
        (vue ? "useQueryStore(store).value = store.getSnapshot();\n" : ""),
    );
    const negative = ts.getPreEmitDiagnostics(ts.createProgram([sourcePath], options));
    assert.deepEqual(negative.map((item) => item.code).sort(), [
      2322,
      2322,
      2339,
      ...(vue ? [2540] : []),
    ]);
    const require = createRequire(join(temporary, "package.json"));
    const bundled = await build({
      entryPoints: [join(temporary, "browser.mjs")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      metafile: true,
      define: {
        "process.env.NODE_ENV": '"development"',
        ...(vue && {
          __VUE_OPTIONS_API__: "false",
          __VUE_PROD_DEVTOOLS__: "false",
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false",
        }),
      },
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
    const runtime = vue ? "vue/dist/vue.runtime.esm-bundler.js" : "react/index.js";
    assert.ok(
      inputs.some((path) => path.includes(temporary) && path.endsWith(`node_modules/${runtime}`)),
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
        const browser = await launchConsumerBrowser(type);
        try {
          const page = await browser.newPage();
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("console", (message) => {
            if (message.type() === "error") {
              errors.push(message.text());
            }
          });
          await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: "domcontentloaded" });
          // The client retains the store after hydration commits.
          const mounted = await page.waitForFunction(
            () => (window.pqeQualification?.snapshot().diagnostics?.owners ?? 0) > 0,
          );
          await mounted.dispose();
          const before = await page.evaluate(() => window.pqeQualification.snapshot());
          assert.equal(before.opens, 0);
          assert.equal(before.state, "complete");
          assert.equal(before.diagnostics.subscribers, 2);
          assert.equal(before.diagnostics.owners, 1);
          await page.locator("#refresh").click();
          await page.waitForFunction(
            () =>
              window.pqeQualification.snapshot().opens === 1 &&
              window.pqeQualification.snapshot().state === "complete",
          );
          // Both the owner and the passive subscriber must render the new snapshot.
          for (const id of ["status", "subscription"]) {
            const generation = await page.waitForSelector(`#${id}[data-generation="1"]`);
            await generation.dispose();
          }
          await page.locator("#toggle").click();
          await page.waitForFunction(
            () => window.pqeQualification.snapshot().diagnostics.subscribers === 1,
          );
          await page.evaluate(() => window.pqeQualification.hold());
          await page.locator("#refresh").click();
          await page.waitForFunction(
            () =>
              window.pqeQualification.snapshot().opens === 2 &&
              window.pqeQualification.snapshot().state === "running",
          );
          await page.locator('#text[data-request="consumer-1"][aria-busy="true"]').waitFor();
          await page.evaluate(() => window.pqeQualification.sendInitial());
          await page.locator('#text[data-request="consumer-2"][aria-busy="false"]').waitFor();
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
            browserMode: portable ? "stock-playwright" : "reference",
            artifact: portable ? null : browserArtifactFor(name, browser.version()),
            packages: consumerPackages[branch],
            passed: true,
            scope: `Packed consumer and real ${vue ? "Vue" : "React"}/browser with a controlled local transport`,
          });
        } finally {
          await closeConsumerBrowser(browser);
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
    assert.ok((await stat(require.resolve("@pqe-pro/browser"))).isFile());
  }
} finally {
  browserVerification = await browserSession.finish();
  await writeFile(
    join(evidence, portable ? "stock-browser.json" : "reference-browser.json"),
    JSON.stringify(browserVerification, null, 2) + "\n",
    { flag: "wx" },
  );
}
await writeFile(
  join(evidence, "results.json"),
  JSON.stringify(
    {
      tarballs: Object.fromEntries(
        Object.entries(packed.packages).map(([name, tarball]) => [name, tarball.sha256]),
      ),
      browserMode: portable ? "stock-playwright" : "reference",
      outcomes,
      browserVerification,
      publication: "not performed",
    },
    null,
    2,
  ) + "\n",
);
process.stdout.write(
  `[pqe] packed Node and ${nativeDirectory ? "React 18/19" : "React 18/19 and Vue 3.5"} + ${portable ? "stock Playwright " : ""}Chromium/WebKit consumers passed: ${evidence}\n`,
);
