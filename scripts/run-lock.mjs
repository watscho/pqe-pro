import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const runLockPath = resolve(".runtime/resilience.lock");

async function parentOf(pid) {
  const result = await execute("/bin/ps", ["-o", "ppid=", "-p", String(pid)], {
    timeout: 1000,
    maxBuffer: 128,
    killSignal: "SIGKILL",
  });
  const parent = result.stdout.trim();
  if (!/^[1-9][0-9]{0,9}$/u.test(parent)) {
    throw new Error("RUN_LOCK_PARENT_UNKNOWN");
  }
  return Number(parent);
}

/** True only when the lock owner is this process or one of its real ancestors. */
export async function isAncestor(pid, parent = parentOf) {
  if (pid === process.pid) {
    return true;
  }

  const seen = new Set();
  let current = process.ppid;
  for (let depth = 0; depth < 16 && current > 1 && !seen.has(current); depth++) {
    if (current === pid) {
      return true;
    }
    seen.add(current);
    current = await parent(current);
  }

  return false;
}

async function readOwner(path) {
  const status = await lstat(path);
  if (!status.isFile() || status.nlink !== 1 || status.size > 4096) {
    throw new Error("RUN_LOCK_INVALID");
  }
  const body = await readFile(path, "utf8");
  const owner = JSON.parse(body);
  if (typeof owner?.pid !== "number" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    throw new Error("RUN_LOCK_INVALID");
  }
  return { body, pid: owner.pid };
}

/**
 * A held lock is acceptable only when a real ancestor holds it and handed its exact body down in
 * PQE_REFERENCE_BROWSER_GUARD, as verify-pro and tests/pro/run.mjs do for their child suites.
 */
async function borrowed(path, expected, parent) {
  if (expected === undefined) {
    return false;
  }
  const owner = await readOwner(path);
  return owner.body === expected && (await isAncestor(owner.pid, parent));
}

/**
 * Refuses before any load when another session holds the shared run lock. It takes no lock itself,
 * because suites that drive a running comparison (test:e2e, benchmark) take the lock after it started.
 */
export async function assertRunLockFree(options = {}) {
  const path = options.path ?? runLockPath;
  const expected = options.expected ?? process.env.PQE_REFERENCE_BROWSER_GUARD;
  try {
    await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!(await borrowed(path, expected, options.parent ?? parentOf))) {
    throw new Error("RUN_LOCK_HELD");
  }
}

/**
 * Takes the shared run lock exclusively, or borrows it from an ancestor that handed it down.
 * release() removes only a lock this process created and whose body is unchanged.
 */
export async function claimRunLock(target, options = {}) {
  const path = options.path ?? runLockPath;
  const expected = options.expected ?? process.env.PQE_REFERENCE_BROWSER_GUARD;
  if (expected !== undefined) {
    if (!(await borrowed(path, expected, options.parent ?? parentOf))) {
      throw new Error("RUN_LOCK_HELD");
    }
    return Object.freeze({ owned: false, async release() {} });
  }

  const body = JSON.stringify({ pid: process.pid, runId: randomUUID(), target }) + "\n";
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
  } finally {
    await handle.close();
  }

  let released = false;
  return Object.freeze({
    owned: true,
    async release() {
      if (released) {
        return;
      }
      released = true;
      if ((await readOwner(path)).body !== body) {
        throw new Error("RUN_LOCK_OWNERSHIP_CHANGED");
      }
      await unlink(path);
    },
  });
}
