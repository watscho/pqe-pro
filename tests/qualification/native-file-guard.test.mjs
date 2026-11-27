import assert from "node:assert/strict";
import test from "node:test";
import { realpathSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNativeFileGuard } from "../pro/native-file-guard.ts";

async function fixture(context) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-native-guard-test-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "guard");
  const body = "immutable custody 🧭\n";
  await writeFile(path, body, { mode: 0o600, flag: "wx" });
  const info = await lstat(path);
  const expected = { path, body, device: info.dev, inode: info.ino, uid: info.uid, mode: 0o600 };
  return { directory, path, body, expected };
}

test("native custody verification repeatedly checks the exact private file", async (context) => {
  const value = await fixture(context);
  for (let index = 0; index < 100; index += 1) {
    assertNativeFileGuard(value.expected);
  }
  assert.equal((await lstat(value.path)).ino, value.expected.inode);
});

for (const field of ["uid", "device", "inode", "mode"]) {
  test(`native custody rejects changed ${field}`, async (context) => {
    const value = await fixture(context);
    assert.throws(() =>
      assertNativeFileGuard({ ...value.expected, [field]: value.expected[field] + 1 }),
    );
  });
}

for (const body of ["", "x".repeat(4097), "same-size different!\n", "short", "x".repeat(8192)]) {
  test(`native custody rejects invalid or changed body (${body.length} characters)`, async (context) => {
    const value = await fixture(context);
    if (body.length === 0 || body.length === 4097) {
      assert.throws(() => assertNativeFileGuard({ ...value.expected, body }));
    } else {
      await writeFile(value.path, body);
      assert.throws(() => assertNativeFileGuard(value.expected));
    }
  });
}

for (const name of ["mode", "hard link", "symlink", "replacement", "missing"]) {
  test(`native custody rejects ${name} without accepting stale identity`, async (context) => {
    const value = await fixture(context);
    const other = join(value.directory, "other");
    if (name === "mode") {
      await chmod(value.path, 0o644);
    } else if (name === "hard link") {
      await link(value.path, other);
    } else {
      await rename(value.path, other);
      if (name === "symlink") {
        await symlink(other, value.path);
      } else if (name === "replacement") {
        await writeFile(value.path, value.body, { mode: 0o600, flag: "wx" });
      }
    }
    assert.throws(() => assertNativeFileGuard(value.expected));
  });
}

test("native custody rejects tampering at the same byte length", async (context) => {
  const value = await fixture(context);
  const changed = value.body.replace("immutable", "Immutable");
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(value.body));
  await writeFile(value.path, changed);
  assert.throws(() => assertNativeFileGuard(value.expected));
});

test("native custody rejects a parent symlink even with identical leaf inode and body", async (context) => {
  const value = await fixture(context);
  const alias = join(value.directory, "parent-alias");
  await symlink(value.directory, alias, "dir");
  const aliasPath = join(alias, "guard");
  assert.equal((await lstat(aliasPath)).ino, value.expected.inode);
  assertNativeFileGuard(value.expected);
  assert.throws(
    () => assertNativeFileGuard({ ...value.expected, path: aliasPath }),
    /NATIVE_FILE_GUARD_CANONICAL_PATH/u,
  );
});

test("native custody rechecks canonical parents after reading the original descriptor", async (context) => {
  const value = await fixture(context);
  const parent = join(value.directory, "parent");
  const moved = join(value.directory, "moved-parent");
  await mkdir(parent, { mode: 0o700 });
  const path = join(parent, "guard");
  await rename(value.path, path);
  const expected = { ...value.expected, path };
  const originalRealpath = realpathSync.native;
  let swapped = false;
  let resolutions = 0;
  const mocked = context.mock.method(realpathSync, "native", (input) => {
    const result = originalRealpath(input);
    if (input === path) {
      resolutions += 1;
      if (!swapped) {
        renameSync(parent, moved);
        symlinkSync(moved, parent, "dir");
        swapped = true;
      }
    }
    return result;
  });

  try {
    assert.throws(() => assertNativeFileGuard(expected), /NATIVE_FILE_GUARD_CANONICAL_PATH/u);
    assert.equal(swapped, true);
    assert.equal(resolutions, 2);
  } finally {
    mocked.mock.restore();
    if (swapped) {
      unlinkSync(parent);
      renameSync(moved, parent);
    }
  }
  assertNativeFileGuard(expected);
});

test("native custody compares bytes before replacement decoding can collapse unequal contents", async (context) => {
  const value = await fixture(context);
  const body = "\uFFFD";
  const unequal = Buffer.from([0xf0, 0x9f, 0x8f]);
  const expected = { ...value.expected, body };
  await writeFile(value.path, Buffer.from(body, "utf8"));
  assertNativeFileGuard(expected);
  assert.equal(unequal.length, Buffer.byteLength(body));
  assert.equal(unequal.toString("utf8"), body);
  assert.equal(unequal.equals(Buffer.from(body, "utf8")), false);
  await writeFile(value.path, unequal);
  assert.throws(() => assertNativeFileGuard(expected), /NATIVE_FILE_GUARD_BYTES/u);
});

for (const name of ["body", "path"]) {
  test(`native custody refuses a Buffer ${name} instead of coercing it`, async (context) => {
    const value = await fixture(context);
    const expected = { ...value.expected, [name]: Buffer.from(value.expected[name]) };
    assert.throws(
      () => assertNativeFileGuard(expected),
      name === "body" ? /NATIVE_FILE_GUARD_BODY_REQUIRED/u : /NATIVE_FILE_GUARD_PATH_REQUIRED/u,
    );
  });
}
