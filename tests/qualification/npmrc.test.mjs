import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

void test("the project npm configuration disables dependency lifecycle scripts", async () => {
  const lines = (await readFile(new URL("../../.npmrc", import.meta.url), "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(lines.includes("ignore-scripts=true"));
  assert.equal(
    lines.some((line) => /^ignore-scripts\s*=\s*false$/u.test(line)),
    false,
  );
});

// A registry in the configuration of the user would otherwise end up in the lockfile. CI and other
// machines cannot read a private one, and its address does not belong in a public repository.
void test("every locked package comes from the public npm registry", async () => {
  const registry = "https://registry.npmjs.org/";
  const npmrc = await readFile(new URL("../../.npmrc", import.meta.url), "utf8");
  assert.ok(npmrc.split("\n").includes(`registry=${registry}`));
  const lock = JSON.parse(
    await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
  );
  const foreign = Object.entries(lock.packages)
    .filter(([, { link, resolved }]) => resolved && !link && !resolved.startsWith(registry))
    .map(([name]) => name);
  assert.deepEqual(foreign, []);
});
