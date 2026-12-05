import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const packageRequire = createRequire(require.resolve("@pqe-pro/source-postgres"));
const driverRequire = createRequire(packageRequire.resolve("pg"));
const path = await realpath(
  join(dirname(driverRequire.resolve("pg-protocol")), "..", "package.json"),
);
const temporaryRoot =
  process.env.PQE_CONSUMER_BROWSER === "playwright" ? await realpath(tmpdir()) : "/private/tmp";
assert.ok(process.cwd().startsWith(join(temporaryRoot, "pqe-packed-consumer-")));
assert.ok(path.startsWith(process.cwd() + sep));
const original = await readFile(path);
const incompatible = JSON.parse(original.toString("utf8"));
incompatible.version = "0.0.0-unsupported-fixture";
try {
  await writeFile(path, JSON.stringify(incompatible) + "\n");
  await assert.rejects(
    execute(process.execPath, [
      "--input-type=module",
      "-e",
      'await import("@pqe-pro/source-postgres")',
    ]),
    (error) =>
      error.code === 1 && error.stderr.includes("UNSUPPORTED_POSTGRES_DRIVER_DEPENDENCIES"),
  );
} finally {
  await writeFile(path, original);
}
process.stdout.write("An unsupported protocol dependency is rejected before PostgreSQL startup\n");
