import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseBoundedJson } from "../application/bounded-json.ts";

/** Open once, reject symlinks and broad permissions, and bound reads before parsing private configuration. */
export async function readPrivateConfiguration(path: string): Promise<unknown> {
  const maximum = 131072;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > maximum || before.mode & 0o077) {
      throw new Error("PRIVATE_CONFIGURATION_PERMISSIONS_OR_SIZE");
    }
    const buffer = Buffer.alloc(maximum + 1);
    let bytes = 0;
    for (;;) {
      const read = await file.read(buffer, bytes, buffer.length - bytes, bytes);
      bytes += read.bytesRead;
      if (bytes > maximum) {
        throw new Error("PRIVATE_CONFIGURATION_SIZE");
      }
      if (!read.bytesRead) {
        break;
      }
    }
    const after = await file.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes !== after.size) {
      throw new Error("PRIVATE_CONFIGURATION_CHANGED_DURING_READ");
    }
    if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      throw new Error("PRIVATE_CONFIGURATION_BOM");
    }
    return parseBoundedJson(
      new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes)),
      {
        maxDepth: 16,
        maxKeys: 4096,
        maxArrayItems: 256,
      },
    );
  } finally {
    await file.close();
  }
}
