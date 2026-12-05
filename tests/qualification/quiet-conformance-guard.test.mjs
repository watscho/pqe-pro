import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  realpath,
  rename,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertQuietConformanceGuard,
  captureQuietConformanceGuard,
  quietConformanceGuardSchema,
} from "../pro/quiet-audit-conformance-worker.ts";

const body = "custody A\n";

async function fixture(context) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-quiet-conformance-guard-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "operator.lock");
  await writeFile(path, body, { mode: 0o600, flag: "wx" });

  return { path, captured: await captureQuietConformanceGuard(path) };
}

test("retained conformance guard identity survives a change-time update without any write", async (t) => {
  const { path, captured } = await fixture(t);
  const before = await lstat(path);

  await delay(20);
  await chmod(path, 0o400);
  await chmod(path, 0o600);
  const after = await lstat(path);

  assert.ok(after.ctimeMs > before.ctimeMs, "the fixture must move the change time");
  assert.equal(after.mtimeMs, before.mtimeMs);
  await assertQuietConformanceGuard(captured);

  assert.deepEqual(Object.keys(captured.identity).sort(), [
    "dev",
    "gid",
    "ino",
    "mode",
    "mtimeMs",
    "size",
    "uid",
  ]);
  assert.equal(
    quietConformanceGuardSchema.safeParse({
      ...captured,
      identity: { ...captured.identity, ctimeMs: before.ctimeMs },
    }).success,
    false,
  );
});

for (const [name, change, expected] of [
  [
    "rewritten bytes",
    (path) => writeFile(path, "custody B\n"),
    /QUIET_CONFORMANCE_GUARD_BYTES_CHANGED/u,
  ],
  ["truncation", (path) => truncate(path, 3), /QUIET_CONFORMANCE_GUARD_BYTES_CHANGED/u],
  [
    "replacement by an equal file",
    async (path) => {
      await writeFile(`${path}.next`, body, { mode: 0o600, flag: "wx" });
      await rename(`${path}.next`, path);
    },
    /QUIET_CONFORMANCE_GUARD_METADATA_CHANGED/u,
  ],
  [
    "a moved modification time",
    async (path) => {
      const current = await lstat(path);
      await utimes(path, current.atime, new Date(current.mtimeMs + 5000));
    },
    /QUIET_CONFORMANCE_GUARD_METADATA_CHANGED/u,
  ],
  ["wider permissions", (path) => chmod(path, 0o640), /QUIET_CONFORMANCE_GUARD_MODE/u],
  ["a hard link", (path) => link(path, `${path}.alias`), /QUIET_CONFORMANCE_GUARD_FILE/u],
]) {
  test(`retained conformance guard identity still detects ${name}`, async (t) => {
    const { path, captured } = await fixture(t);

    await change(path);

    await assert.rejects(assertQuietConformanceGuard(captured), expected);
  });
}
