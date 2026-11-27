import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

/** Only the caller's newly copied public staging tree may be normalized, never its source inputs. */
export async function normalizePackageMetadata(staging) {
  const root = resolve(staging);
  const information = await lstat(root);
  if (
    basename(root) !== "package" ||
    !information.isDirectory() ||
    information.isSymbolicLink() ||
    (await realpath(root)) !== root
  ) {
    throw new Error("PACKAGE_STAGING_ROOT");
  }

  const entries = [];
  async function inspect(path) {
    const before = await lstat(path);
    if (
      before.isSymbolicLink() ||
      (!before.isFile() && !before.isDirectory()) ||
      (before.isFile() && before.nlink !== 1) ||
      entries.length >= 8192
    ) {
      throw new Error("PACKAGE_STAGING_NON_REGULAR_OR_SHARED_ENTRY");
    }
    entries.push({ path, directory: before.isDirectory(), device: before.dev, inode: before.ino });
    if (before.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        await inspect(join(path, name));
      }
    }
  }
  // Validate the complete tree before changing any modes, including invalid entries late in traversal.
  await inspect(root);

  let files = 0;
  let directories = 0;
  for (const entry of entries) {
    if ((await realpath(entry.path)) !== entry.path) {
      throw new Error("PACKAGE_STAGING_PATH_CHANGED");
    }
    const handle = await open(
      entry.path,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (entry.directory ? constants.O_DIRECTORY : 0),
    );
    try {
      const before = await handle.stat();
      if (
        before.dev !== entry.device ||
        before.ino !== entry.inode ||
        before.isDirectory() !== entry.directory ||
        (!entry.directory && (!before.isFile() || before.nlink !== 1))
      ) {
        throw new Error("PACKAGE_STAGING_ENTRY_CHANGED");
      }
      const mode = entry.directory ? 0o755 : 0o644;
      await handle.chmod(mode);
      const after = await handle.stat();
      if (
        (after.mode & 0o7777) !== mode ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        (!entry.directory && after.nlink !== 1)
      ) {
        throw new Error("PACKAGE_STAGING_METADATA_UNCONFIRMED");
      }
      if (entry.directory) {
        directories++;
      } else {
        files++;
      }
    } finally {
      await handle.close();
    }
  }
  return { files, directories, fileMode: 0o644, directoryMode: 0o755 };
}
