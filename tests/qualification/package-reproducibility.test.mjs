import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizePackageMetadata } from "../../scripts/qualification/package-metadata.mjs";

const execute = promisify(execFile);
async function temporary(work) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-package-metadata-")));
  try {
    await work(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await test("public package staging normalizes restrictive and permissive modes without changing bytes or private sources", async () => {
  await temporary(async (root) => {
    const source = join(root, "private-dist");
    await mkdir(source, { mode: 0o700 });
    const bytes = Buffer.from([0, 255, 1, 10, 13, 240, 159, 152, 128]);
    const original = join(source, "module.js");
    await writeFile(original, bytes, { mode: 0o600 });
    const sourceBefore = await lstat(original);
    const privateBefore = await lstat(root);
    const snapshots = [];
    for (const initial of [0o600, 0o644, 0o666, 0o755]) {
      const outer = join(root, String(initial));
      const staging = join(outer, "package");
      const directory = join(staging, "dist");
      await mkdir(directory, { recursive: true });
      await chmod(outer, 0o700);
      await chmod(staging, initial === 0o600 ? 0o700 : 0o755);
      await chmod(directory, initial === 0o600 ? 0o700 : 0o777);
      const compiled = join(directory, "module.js");
      await cp(original, compiled);
      const generated = join(staging, "package.json");
      await writeFile(generated, '{"private":true}\n');
      for (const path of [compiled, generated]) {
        await chmod(path, initial);
        await utimes(path, 1234, 5678);
      }
      const before = await lstat(compiled);
      assert.deepEqual(await normalizePackageMetadata(staging), {
        files: 2,
        directories: 2,
        fileMode: 0o644,
        directoryMode: 0o755,
      });
      for (const path of [compiled, generated]) {
        assert.equal((await lstat(path)).mode & 0o7777, 0o644);
      }
      for (const path of [staging, directory]) {
        assert.equal((await lstat(path)).mode & 0o7777, 0o755);
      }
      assert.equal((await lstat(outer)).mode & 0o7777, 0o700);
      assert.equal((await lstat(compiled)).mtimeMs, before.mtimeMs);
      assert.deepEqual(await readFile(compiled), bytes);
      assert.equal(await readFile(generated, "utf8"), '{"private":true}\n');
      snapshots.push({
        file: (await lstat(compiled)).mode & 0o7777,
        directory: (await lstat(directory)).mode & 0o7777,
        bytes: await readFile(compiled),
      });
      await normalizePackageMetadata(staging);
      assert.deepEqual(await readFile(compiled), bytes);
    }
    assert.ok(
      snapshots.every((snapshot) => snapshot.file === 0o644 && snapshot.directory === 0o755),
    );
    assert.equal((await lstat(original)).mode, sourceBefore.mode);
    assert.equal((await lstat(original)).mtimeMs, sourceBefore.mtimeMs);
    assert.equal((await lstat(root)).mode, privateBefore.mode);
    assert.deepEqual(await readFile(original), bytes);
  });
});

await test("symlinks and shared hard links reject the entire staging tree before any chmod or foreign access", async () => {
  await temporary(async (root) => {
    const foreign = join(root, "foreign");
    await mkdir(foreign, { mode: 0o700 });
    const target = join(foreign, "private.txt");
    await writeFile(target, "private foreign bytes", { mode: 0o600 });
    const before = await lstat(target);
    for (const kind of ["file-link", "directory-link", "dangling-link", "hard-link"]) {
      const staging = join(root, kind, "package");
      await mkdir(staging, { recursive: true });
      await chmod(staging, 0o700);
      const regular = join(staging, "a-regular");
      await writeFile(regular, "must remain private", { mode: 0o600 });
      const invalid = join(staging, "z-invalid");
      if (kind === "hard-link") {
        await link(target, invalid);
      } else {
        let linkDestination = target;
        if (kind === "directory-link") {
          linkDestination = foreign;
        } else if (kind === "dangling-link") {
          linkDestination = join(foreign, "absent");
        }
        await symlink(linkDestination, invalid);
      }
      await assert.rejects(
        normalizePackageMetadata(staging),
        /PACKAGE_STAGING_NON_REGULAR_OR_SHARED_ENTRY/u,
      );
      assert.equal((await lstat(staging)).mode & 0o7777, 0o700);
      assert.equal((await lstat(regular)).mode & 0o7777, 0o600);
      assert.equal((await lstat(target)).mode, before.mode);
      assert.equal(await readFile(target, "utf8"), "private foreign bytes");
      await rm(invalid);
    }
    const rootLink = join(root, "package");
    await symlink(foreign, rootLink);
    await assert.rejects(normalizePackageMetadata(rootLink), /PACKAGE_STAGING_ROOT/u);
    assert.equal((await lstat(foreign)).mode & 0o7777, 0o700);
  });
});

await test("special FIFO entries reject without opening or chmod and private outer directories remain untouched", async () => {
  await temporary(async (root) => {
    const staging = join(root, "package");
    await mkdir(staging, { mode: 0o700 });
    const regular = join(staging, "a-regular");
    await writeFile(regular, "unchanged", { mode: 0o600 });
    const fifo = join(staging, "z-pipe");
    await execute("mkfifo", ["-m", "600", fifo]);
    const before = await lstat(fifo);
    await assert.rejects(
      normalizePackageMetadata(staging),
      /PACKAGE_STAGING_NON_REGULAR_OR_SHARED_ENTRY/u,
    );
    assert.equal((await lstat(fifo)).isFIFO(), true);
    assert.equal((await lstat(fifo)).mode, before.mode);
    assert.equal((await lstat(regular)).mode & 0o7777, 0o600);
    assert.equal((await lstat(staging)).mode & 0o7777, 0o700);
    await assert.rejects(normalizePackageMetadata(root), /PACKAGE_STAGING_ROOT/u);
  });
});
