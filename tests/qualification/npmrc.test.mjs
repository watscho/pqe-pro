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
