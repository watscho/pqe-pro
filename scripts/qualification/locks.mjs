import { open, readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";

/** Only a direct verification parent may lend its shared lock; all other existing locks fail closed. */
export async function sharedBuildLock(path, target = "private-image-build") {
  const owner = JSON.stringify({ pid: process.pid, runId: randomUUID(), target }) + "\n";
  let file;
  try {
    file = await open(path, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw error;
    }
    const existing = JSON.parse(await readFile(path, "utf8"));
    if (
      existing.pid !== process.ppid ||
      !["verification-component", "verification-release"].includes(existing.target)
    ) {
      throw new Error("IMAGE_SHARED_LOCK_OWNED_ELSEWHERE", { cause: error });
    }
    return async () => {};
  }
  await file.writeFile(owner);
  await file.sync();
  let closing;
  return () =>
    (closing ??= (async () => {
      await file.close();
      if ((await readFile(path, "utf8")) !== owner) {
        throw new Error("IMAGE_SHARED_LOCK_CHANGED");
      }
      await unlink(path);
    })());
}
