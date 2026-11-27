import { readdir, lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

/** Finder metadata is never a runtime/build input; every other regular file remains integrity-bound. */
export async function artifactFileHashes(directory, prefix = "") {
  const result = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") {
      continue;
    }
    const path = join(directory, entry.name);
    const relative = prefix + entry.name;
    const information = await lstat(path);
    if (information.isSymbolicLink() || (!information.isDirectory() && !information.isFile())) {
      throw new Error("IMAGE_CONTEXT_NON_REGULAR_FILE");
    }
    if (information.isDirectory()) {
      Object.assign(result, await artifactFileHashes(path, relative + "/"));
    } else {
      result[relative] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    }
  }
  return Object.fromEntries(
    Object.entries(result).sort(([left], [right]) => left.localeCompare(right)),
  );
}
