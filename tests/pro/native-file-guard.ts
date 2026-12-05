import assert from "node:assert/strict";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { resolve } from "node:path";

interface NativeFileGuard {
  readonly path: string;
  readonly body: string;
  readonly device: number;
  readonly inode: number;
  readonly mode: number;
  readonly uid: number;
}

function assertIdentity(info: Stats, expected: NativeFileGuard): void {
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
  assert.equal(info.uid, expected.uid);
  assert.equal(info.dev, expected.device);
  assert.equal(info.ino, expected.inode);
  assert.equal(info.mode & 0o777, expected.mode);
  assert.equal(expected.mode, 0o600);
}

/** Verify tiny local custody files without repeated asynchronous thread-pool handoffs. */
export function assertNativeFileGuard(expected: NativeFileGuard): void {
  const path = expected.path;
  const body = expected.body;

  assert.equal(typeof path, "string", "NATIVE_FILE_GUARD_PATH_REQUIRED");
  assert.equal(typeof body, "string", "NATIVE_FILE_GUARD_BODY_REQUIRED");

  const bytes = Buffer.byteLength(body);
  assert.ok(bytes > 0 && bytes <= 4096, "NATIVE_FILE_GUARD_BODY_BOUND");

  const expectedBytes = Buffer.from(body, "utf8");
  const canonicalPath = resolve(path);

  assert.equal(realpathSync.native(path), canonicalPath, "NATIVE_FILE_GUARD_CANONICAL_PATH");
  assertIdentity(lstatSync(path), expected);

  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    const before = fstatSync(descriptor);
    assertIdentity(before, expected);
    assert.equal(before.size, bytes, "NATIVE_FILE_GUARD_SIZE");

    const buffer = Buffer.alloc(bytes + 1);
    let offset = 0;

    while (offset < buffer.length) {
      const read = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (read === 0) {
        break;
      }
      offset += read;
    }

    assert.equal(offset, bytes, "NATIVE_FILE_GUARD_SIZE");
    assert.equal(buffer.subarray(0, offset).equals(expectedBytes), true, "NATIVE_FILE_GUARD_BYTES");

    const after = fstatSync(descriptor);
    assertIdentity(after, expected);
    assert.equal(after.size, before.size);
    // The change time is not compared: on the reference host it moves without any write by this project.
    assert.equal(after.mtimeMs, before.mtimeMs);
    assertIdentity(lstatSync(path), expected);
    assert.equal(realpathSync.native(path), canonicalPath, "NATIVE_FILE_GUARD_CANONICAL_PATH");
  } finally {
    closeSync(descriptor);
  }
}
