import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);
void test("native PG17/18 direct SSR hydrates packed React18/19 through Nginx HTTPS without continuation", async () => {
  const directory = process.env.PQE_EVIDENCE_DIR;
  assert.ok(directory);

  for (const profile of ["pg17", "pg18"]) {
    const snapshot = await stat(join(directory, `${profile}-work-ssr.json`));
    assert.ok(snapshot.isFile() && snapshot.size > 0, "The native producer must complete first");
  }

  const packed = z
    .strictObject({
      directory: z.string(),
      path: z.string(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .parse(JSON.parse(await readFile(".runtime/latest-package.json", "utf8")));
  assert.equal(
    createHash("sha256")
      .update(await readFile(packed.path))
      .digest("hex"),
    packed.sha256,
  );
  const artifact = z
    .object({
      compiledHashes: z.record(z.string().regex(/^dist\//u), z.string().regex(/^[a-f0-9]{64}$/u)),
    })
    .parse(JSON.parse(await readFile(join(packed.directory, "manifest.json"), "utf8")));
  for (const facet of [
    "server",
    "protocol",
    "node",
    "postgres",
    "http",
    "coordination",
    "browser",
    "react",
    "telemetry",
  ]) {
    assert.ok(Object.hasOwn(artifact.compiledHashes, `dist/exports/${facet}.js`));
    assert.ok(Object.hasOwn(artifact.compiledHashes, `dist/exports/${facet}.d.ts`));
  }
  for (const [path, expected] of Object.entries(artifact.compiledHashes)) {
    assert.equal(
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
      expected,
      `Native producer and packed consumer compilation must match: ${path}`,
    );
  }
  const result = await execute(
    process.execPath,
    ["scripts/test-consumers.mjs", "--native-ssr", directory],
    { env: process.env, maxBuffer: 1024 * 1024 },
  );
  await writeFile(join(directory, "packed-native-ssr.log"), result.stdout + result.stderr);
  process.stdout.write(result.stdout);
});
