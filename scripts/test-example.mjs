// Installs examples/board from the packed @pqe-pro tarballs (`npm run pack:private` first), builds it,
// runs its smoke test and measures its browser code, all on the Node that runs this script. Then it
// runs the smoke test again with the server as CommonJS. Kept free of syntax and APIs newer than the
// oldest Node the packages claim, so the CI matrix can run it on that Node.
//
//   node scripts/test-example.mjs [--node <binary>]...
//
// Each --node runs the smoke test once more on another Node binary, reusing the same build.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { startPackageRegistry } from "./package-registry.mjs";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("..", import.meta.url));
const extraNodes = [];
for (let index = 2; index < process.argv.length; index += 2) {
  assert.equal(process.argv[index], "--node", "usage: test-example.mjs [--node <binary>]...");
  assert.ok(process.argv[index + 1], "--node needs a binary");
  extraNodes.push(resolve(process.argv[index + 1]));
}

/**
 * The limit for the client of the example without React, minified and compressed. It has 35 KB with
 * one zod whose unused parts are dropped, and 101 KB as soon as anything imports `{ z }`.
 */
const maxBrowserBytes = 45000;
const rootVersion = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).version;
const source = join(repository, "examples/board");
const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-example-")));
const options = { cwd: directory, maxBuffer: 16 * 1024 * 1024, timeout: 300000 };
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const registry = await startPackageRegistry();

try {
  await cp(source, directory, {
    recursive: true,
    filter: (path) => !/[\\/](node_modules|dist)(?:[\\/]|$)/u.test(path.slice(source.length)),
  });
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    if (name.startsWith("@pqe-pro/")) {
      // The example pins the released version; it must follow every version bump.
      assert.equal(version, rootVersion, `examples/board pins ${name}`);
    }
  }
  await writeFile(join(directory, ".npmrc"), registry.npmrc);
  await execute(npm, ["install", "--no-audit", "--no-fund", "--ignore-scripts"], options);

  const copies = registry.copies(
    JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8")),
  );
  const installed = [...copies].filter(([name]) => name.startsWith("@pqe-pro/"));
  assert.ok(installed.length >= 5, "the example installs at least five @pqe-pro packages");
  for (const [name, versions] of installed) {
    assert.deepEqual(versions, [rootVersion], `one copy of ${name}`);
  }
  assert.deepEqual(copies.get("zod"), [manifest.dependencies.zod], "one copy of zod");

  await execute(npm, ["run", "build"], options);
  for (const node of [process.execPath, ...extraNodes]) {
    const { stdout } = await execute(node, ["scripts/smoke.mjs"], options);
    process.stdout.write(stdout);
  }

  const bundle = await build({
    stdin: { contents: 'export * from "./src/board.tsx";', resolveDir: directory },
    absWorkingDir: directory,
    bundle: true,
    minify: true,
    write: false,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    external: ["react", "react/*"],
  });
  const bytes = gzipSync(bundle.outputFiles[0].contents, { level: 9 }).length;
  assert.ok(bytes <= maxBrowserBytes, `browser code: ${bytes} of ${maxBrowserBytes} bytes`);
  process.stdout.write(`Browser code of the example without React: ${bytes} bytes with gzip\n`);

  // As .cts files, these modules load the packages and zod with require(). zod then gives them its
  // CommonJS build and the packages its ES modules, so the schemas of one have to work in the other.
  const commonjs = ["contract", "engine"];
  const sources = join(directory, "src");
  for (const file of await readdir(sources)) {
    const path = join(sources, file);
    const code = await readFile(path, "utf8");
    await writeFile(
      path,
      commonjs.reduce((text, name) => text.replaceAll(`"./${name}.ts"`, `"./${name}.cts"`), code),
    );
  }
  for (const name of commonjs) {
    await rename(join(sources, `${name}.ts`), join(sources, `${name}.cts`));
  }
  await rm(join(directory, "dist"), { recursive: true });
  await execute(npm, ["run", "build", "--", "--verbatimModuleSyntax", "false"], options);
  assert.match(
    await readFile(join(directory, "dist/engine.cjs"), "utf8"),
    /require\("@pqe-pro\/node"\)/u,
  );
  const { stdout } = await execute(process.execPath, ["scripts/smoke.mjs"], options);
  process.stdout.write(`With a CommonJS server: ${stdout}`);
} catch (error) {
  // Child output explains a failed install, build or smoke run.
  if (error && typeof error === "object" && ("stdout" in error || "stderr" in error)) {
    process.stderr.write(`${error.stdout ?? ""}${error.stderr ?? ""}`);
  }
  throw error;
} finally {
  await registry.close();
  await rm(directory, { recursive: true, force: true });
}
