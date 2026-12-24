// Installs every packed @pqe-pro package alone (`npm run pack:private` first), as an application
// that names only this one package, and loads all of its entries with import and with require().
// Kept free of syntax and APIs newer than the oldest Node the packages claim, so the CI matrix can
// run it with each Node and npm.
//
//   node scripts/test-install.mjs [<package directory name>]...
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startPackageRegistry } from "./package-registry.mjs";

const execute = promisify(execFile);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// Four installations at once keep the run short without filling a small runner.
const parallel = 4;

// Loads every entry as an ES module and with require(), which has to give the same instance.
const loadEntries = `
const { readFileSync } = require("node:fs");
const name = process.argv[2];
const manifest = JSON.parse(readFileSync("node_modules/" + name + "/package.json", "utf8"));
const entries = Object.keys(manifest.exports).filter((subpath) => !subpath.includes("*"));
(async () => {
  for (const subpath of entries) {
    const entry = name + subpath.slice(1);
    const imported = await import(entry);
    const required = require(entry);
    const names = Object.keys(imported);
    if (!names.length) throw new Error("EMPTY_ENTRY: " + entry);
    if (names.some((key) => required[key] !== imported[key])) {
      throw new Error("REQUIRE_DIFFERS: " + entry);
    }
  }
  process.stdout.write(String(entries.length));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

const registry = await startPackageRegistry();
const selected = process.argv.slice(2).map((directory) => `@pqe-pro/${directory}`);
const names = selected.length ? selected : [...registry.manifests.keys()];
const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-install-")));

async function check(name) {
  const manifest = registry.manifests.get(name);
  assert.ok(manifest, `not a packed package: ${name}`);
  const directory = join(root, manifest.name.slice("@pqe-pro/".length));
  await mkdir(directory);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "pqe-install-check",
      private: true,
      type: "module",
      dependencies: { [name]: manifest.version },
    }),
  );
  await writeFile(join(directory, ".npmrc"), registry.npmrc);
  await writeFile(join(directory, "load.cjs"), loadEntries);
  const options = { cwd: directory, maxBuffer: 16 * 1024 * 1024, timeout: 300000 };
  await execute(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund"], options);

  const copies = registry.copies(
    JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8")),
  );
  for (const [dependency, range] of Object.entries(manifest.dependencies)) {
    const installed = copies.get(dependency);
    assert.equal(installed?.length, 1, `${name}: one installed copy of ${dependency}`);
    if (dependency !== "zod") {
      assert.deepEqual(installed, [range], `${name}: the tested version of ${dependency}`);
    }
  }
  assert.equal(copies.get("zod")?.length, 1, `${name}: one installed copy of zod`);
  const { stdout } = await execute(process.execPath, ["load.cjs", name], options);
  process.stdout.write(`${name}: ${stdout} entries, ${copies.size} installed packages\n`);
}

const failures = [];
const pending = [...names];
try {
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      for (let name = pending.shift(); name; name = pending.shift()) {
        try {
          await check(name);
        } catch (error) {
          failures.push(name);
          process.stderr.write(
            `${name} failed: ${error.message}\n${error.stdout ?? ""}${error.stderr ?? ""}\n`,
          );
        }
      }
    }),
  );
} finally {
  await registry.close();
  await rm(root, { recursive: true, force: true });
}
assert.deepEqual(failures, [], "every package installs and loads alone");
process.stdout.write(
  `${names.length} packages work when installed alone on Node ${process.version}\n`,
);
