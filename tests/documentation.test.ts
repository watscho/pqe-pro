import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

// Every session reads this page before any work. Move results out instead of raising the limit.
void test("the current state stays short enough to read in every session", async () => {
  const { byteLength } = await readFile("docs/qualification/state.md");
  assert.ok(byteLength > 0 && byteLength <= 6000, `state.md is ${byteLength} bytes, limit 6000`);
});
