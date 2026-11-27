const facets = [
  "server",
  "protocol",
  "node",
  "postgres",
  "http",
  "coordination",
  "browser",
  "react",
  "telemetry",
];

for (const facet of facets) {
  const api = await import(`progressive-query-engine/${facet}`);
  if (!Object.keys(api).length) {
    throw new Error(`EMPTY_PACKAGE_FACET: ${facet}`);
  }
}

process.stdout.write("All explicit ESM exports imported without network/database startup I/O\n");
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve, join, sep } from "node:path";

const require = createRequire(import.meta.url);
const packageRoot = resolve(dirname(require.resolve("progressive-query-engine/server")), "../..");
const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
assert.equal(metadata.private, true);
assert.deepEqual(metadata.scripts, {});
assert.deepEqual(metadata.devDependencies, {});
const lock = JSON.parse(await readFile(join(packageRoot, "npm-shrinkwrap.json"), "utf8"));
const dependencyRequire = createRequire(join(packageRoot, "package.json"));
for (const [path, info] of Object.entries(lock.packages)) {
  if (!path) {
    continue;
  }
  const name = path.split("node_modules/").at(-1);
  let directory = dirname(dependencyRequire.resolve(name));
  let found = false;
  while (directory.startsWith(process.cwd() + sep)) {
    let current;
    try {
      current = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    if (current?.name === name) {
      assert.equal(current.version, info.version, `Runtime shrinkwrap drift: ${name}`);
      found = true;
      break;
    }
    directory = dirname(directory);
  }
  assert.equal(
    found,
    true,
    `A locked dependency must resolve inside the isolated consumer: ${name}`,
  );
}
process.stdout.write("Private runtime shrinkwrap and installed dependency versions match\n");
