import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";

const require = createRequire(import.meta.url);
const consumer = JSON.parse(await readFile("package.json", "utf8"));
const names = Object.keys(consumer.dependencies).filter((name) => name.startsWith("@pqe-pro/"));
assert.ok(names.length > 0, "The consumer installs at least one @pqe-pro package");

/** The installed directory of a package, found from its main entry. */
async function packageRootOf(name, from = require) {
  let directory = dirname(from.resolve(name));
  for (;;) {
    try {
      const current = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      if (current.name === name) {
        return await realpath(directory);
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    const parent = dirname(directory);
    assert.notEqual(parent, directory, `Package root not found: ${name}`);
    directory = parent;
  }
}

const roots = new Map();
for (const name of names) {
  roots.set(name, await packageRootOf(name));
}

for (const name of names) {
  const metadata = JSON.parse(await readFile(join(roots.get(name), "package.json"), "utf8"));
  for (const subpath of Object.keys(metadata.exports)) {
    if (subpath.includes("*")) {
      continue;
    }
    const facet = subpath === "." ? name : `${name}/${subpath.slice(2)}`;
    const api = await import(facet);
    if (!Object.keys(api).length) {
      throw new Error(`EMPTY_PACKAGE_FACET: ${facet}`);
    }
  }
}

process.stdout.write("All explicit ESM exports imported without network/database startup I/O\n");

for (const name of names) {
  const packageRoot = roots.get(name);
  const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.equal(metadata.private, undefined);
  assert.equal(metadata.license, "MIT");
  assert.equal(metadata.repository?.url, "git+https://github.com/watscho/pqe-pro.git");
  // The npm page carries the user README (packages/README.md), not the contributor README.
  const readme = await readFile(join(packageRoot, "README.md"), "utf8");
  assert.ok(readme.startsWith("# Progressive Query Engine\n"), `${name} README title`);
  assert.ok(readme.includes("npm install @pqe-pro/core"), `${name} README install line`);
  assert.ok(!readme.includes("AGENTS.md"), `${name} README must not be the contributor README`);
  assert.deepEqual(metadata.scripts ?? {}, {});
  assert.deepEqual(metadata.devDependencies ?? {}, {});
  const dependencyRequire = createRequire(join(packageRoot, "package.json"));
  // Sibling packages resolve to the single installed copy, so every module exists exactly once.
  for (const dependency of Object.keys(metadata.dependencies ?? {})) {
    if (dependency.startsWith("@pqe-pro/")) {
      assert.ok(roots.has(dependency), `${name} needs ${dependency} installed by the consumer`);
      assert.equal(
        await packageRootOf(dependency, dependencyRequire),
        roots.get(dependency),
        `${name} must resolve the consumer's copy of ${dependency}`,
      );
    }
  }
  const lock = JSON.parse(await readFile(join(packageRoot, "npm-shrinkwrap.json"), "utf8"));
  for (const [path, info] of Object.entries(lock.packages)) {
    if (!path) {
      continue;
    }
    const dependency = path.split("node_modules/").at(-1);
    let directory = dirname(dependencyRequire.resolve(dependency));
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
      if (current?.name === dependency) {
        assert.equal(current.version, info.version, `Runtime shrinkwrap drift: ${dependency}`);
        found = true;
        break;
      }
      directory = dirname(directory);
    }
    assert.equal(
      found,
      true,
      `A locked dependency must resolve inside the isolated consumer: ${dependency}`,
    );
  }
}
process.stdout.write("Private runtime shrinkwrap and installed dependency versions match\n");
