import { constants } from "node:fs";
import { open, lstat, realpath, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { z } from "zod";
import type { Browser, BrowserType } from "@playwright/test";
import {
  referenceBrowser,
  browserArtifactFor,
  browserVerificationSchema,
  requireReferenceBrowserGuardToken,
} from "./reference-browser-contract.ts";
import { referenceBrowserProofs } from "./reference-browser-proofs.ts";

const execute = promisify(execFile);
const project = resolve(import.meta.dirname, "../..");
const lockPath = resolve(project, ".runtime/resilience.lock");
export const referenceChromiumLaunchOptions = Object.freeze({
  executablePath: resolve(
    project,
    ".runtime/chromium-goaway-f842f52e/src/out/PQEGoAway/Chromium.app/Contents/MacOS/Chromium",
  ),
});
const ownedBrowsers = new Set<Browser>();
let unsettledLaunches = 0;

export function assertQualificationBrowsersClosed() {
  if (ownedBrowsers.size !== 0 || unsettledLaunches !== 0) {
    throw new Error("REFERENCE_BROWSER_CLEANUP_UNCONFIRMED_GUARD_RETAINED");
  }
}

/** A rejected close retains ownership even when the protocol connection already disconnected. */
export async function closeQualificationBrowser(browser: Browser) {
  await browser.close();
  if (browser.isConnected()) {
    throw new Error("REFERENCE_BROWSER_STILL_CONNECTED");
  }

  ownedBrowsers.delete(browser);
}

export async function launchQualificationBrowser(type: BrowserType) {
  // A rejected launch may have created a process; it cannot authorize releasing the guard.
  unsettledLaunches++;
  const browser = await type.launch({
    headless: true,
    ...(type.name() === "chromium" ? referenceChromiumLaunchOptions : {}),
  });
  ownedBrowsers.add(browser);
  unsettledLaunches--;
  try {
    browserArtifactFor(type.name(), browser.version());
    return browser;
  } catch (error) {
    await closeQualificationBrowser(browser);
    throw error;
  }
}
const ownerSchema = z.strictObject({
  pid: z.number().int().positive(),
  runId: z.uuid(),
  target: z.string().min(1).max(128),
});

// The change time is not compared: on the reference host it moves without any write by this project.
function sameFile(
  left: Awaited<ReturnType<typeof lstat>>,
  right: Awaited<ReturnType<typeof lstat>>,
) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.mode === right.mode &&
    left.nlink === right.nlink
  );
}

/**
 * The session lock is held across a whole browser run. On the reference host the change time of a
 * recently created file has moved without any write by this project, and the acting component is
 * not identified, so ctime is not part of the lock's identity; replacement, rewriting and
 * permission, owner or link changes are.
 */
export function sameGuardFile(
  left: Awaited<ReturnType<typeof lstat>>,
  right: Awaited<ReturnType<typeof lstat>>,
) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.nlink === right.nlink
  );
}

async function boundedFile(path: string, maximum = 4 * 1024 * 1024, same = sameFile) {
  if ((await realpath(path)) !== path) {
    throw new Error("REFERENCE_BROWSER_PROOF_SYMLINK");
  }

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const initial = await handle.stat();
    if (!initial.isFile() || initial.nlink !== 1 || initial.size > maximum) {
      throw new Error("REFERENCE_BROWSER_PROOF_BOUND");
    }

    const bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) {
        throw new Error("REFERENCE_BROWSER_PROOF_TRUNCATED");
      }
      offset += read.bytesRead;
    }

    if (!same(initial, await handle.stat()) || !same(initial, await lstat(path))) {
      throw new Error("REFERENCE_BROWSER_PROOF_CHANGED");
    }

    return bytes;
  } finally {
    await handle.close();
  }
}

/** Nested npm/Playwright consumers may borrow only a real ancestor's verification or SSR guard. */
async function ancestorOwns(pid: number, target: string) {
  if (pid === process.pid) {
    return true;
  }

  if (!["verification-component", "verification-release", "pro-ssr"].includes(target)) {
    return false;
  }

  const seen = new Set<number>();
  let current = process.ppid;
  for (let depth = 0; depth < 16 && current > 1 && !seen.has(current); depth++) {
    if (current === pid) {
      return true;
    }

    seen.add(current);
    const result = await execute("/bin/ps", ["-o", "ppid=", "-p", String(current)], {
      timeout: 1000,
      maxBuffer: 128,
      killSignal: "SIGKILL",
    });
    const parent = z
      .string()
      .regex(/^[1-9][0-9]{0,9}$/u)
      .parse(result.stdout.trim());
    current = Number(parent);
  }

  return false;
}

/** Expected custody is never replaced by a fresh standalone lock when the parent file is absent. */
export async function openReferenceBrowserGuard(path: string, expectedOwner: string | undefined) {
  return await open(
    path,
    expectedOwner === undefined ? "wx" : constants.O_RDONLY | constants.O_NOFOLLOW,
    0o600,
  );
}

async function browserGuard(expectedOwner: string | undefined) {
  const owned = expectedOwner === undefined;
  const ownBody =
    JSON.stringify({
      pid: process.pid,
      runId: randomUUID(),
      target: "reference-browser-verification",
    }) + "\n";
  const handle = await openReferenceBrowserGuard(lockPath, expectedOwner);
  try {
    if (owned) {
      await handle.writeFile(ownBody);
      await handle.sync();
    }

    const initial = await handle.stat();
    const bytes = await boundedFile(lockPath, 4096, sameGuardFile);
    requireReferenceBrowserGuardToken(bytes.toString("utf8"), owned ? ownBody : expectedOwner);
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    const owner = ownerSchema.parse(parsed);
    if (
      initial.uid !== process.getuid?.() ||
      (initial.mode & 0o777) !== 0o600 ||
      !(await ancestorOwns(owner.pid, owner.target))
    ) {
      throw new Error("REFERENCE_BROWSER_GUARD_OWNED_ELSEWHERE");
    }

    async function check() {
      if (
        !sameGuardFile(initial, await lstat(lockPath)) ||
        !bytes.equals(await boundedFile(lockPath, 4096, sameGuardFile))
      ) {
        throw new Error("REFERENCE_BROWSER_GUARD_CHANGED");
      }
    }

    return {
      check,
      async release() {
        try {
          await check();
        } finally {
          await handle.close();
        }
        if (owned) {
          await unlink(lockPath);
        }
      },
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

const verificationOutput = z.strictObject({
  mode: z.literal("--verify"),
  sealSha256: z.literal(referenceBrowser.sealSha256),
  entryCount: z.literal(683),
  regularFileBytes: z.literal(731255764),
  inventorySha256: z.literal(referenceBrowser.inventorySha256),
  verified: z.literal(true),
});

async function inspectBundle(runId: string, phase: "before" | "after", check: () => Promise<void>) {
  await check();
  const startedAt = new Date().toISOString();
  for (const proof of referenceBrowserProofs) {
    const bytes = await boundedFile(resolve(project, proof.path));
    if (createHash("sha256").update(bytes).digest("hex") !== proof.sha256) {
      throw new Error("REFERENCE_BROWSER_PROOF_HASH");
    }
  }

  const sealer = referenceBrowserProofs[0];
  const result = await execute("/usr/bin/python3", [resolve(project, sealer.path), "--verify"], {
    cwd: project,
    timeout: 30000,
    maxBuffer: 65536,
    killSignal: "SIGKILL",
  });
  const raw: unknown = JSON.parse(result.stdout);
  verificationOutput.parse(raw);
  if (result.stderr.length !== 0) {
    throw new Error("REFERENCE_BROWSER_VERIFIER_STDERR");
  }

  await check();
  return browserVerificationSchema.parse({
    version: 1,
    runId,
    phase,
    startedAt,
    completedAt: new Date().toISOString(),
    artifact: referenceBrowser,
    wholeBundleVerified: true,
  });
}

/** The caller owns all browser work between these checks and joins it before finish. */
export async function referenceBrowserSession(runId: string = randomUUID()) {
  const guard = await browserGuard(process.env.PQE_REFERENCE_BROWSER_GUARD);
  try {
    const before = await inspectBundle(runId, "before", guard.check);
    let finishing: Promise<{ before: typeof before; after: typeof before }> | undefined;
    return {
      before,
      finish() {
        finishing ??= (async () => {
          // Do not scan or release while a browser owner has uncertain physical cleanup.
          assertQualificationBrowsersClosed();
          try {
            const after = await inspectBundle(runId, "after", guard.check);
            if (!isDeepStrictEqual(before.artifact, after.artifact)) {
              throw new Error("REFERENCE_BROWSER_ARTIFACT_CHANGED");
            }
            return { before, after };
          } finally {
            await guard.release();
          }
        })();
        return finishing;
      },
    };
  } catch (error) {
    await guard.release();
    throw error;
  }
}

/** Pipeline snapshots release their temporary guard before native runners acquire their own. */
export async function verifyReferenceBrowser(
  runId: string,
  phase: "before" | "after",
  expectedOwner?: string,
) {
  const guard = await browserGuard(expectedOwner);
  try {
    return await inspectBundle(runId, phase, guard.check);
  } finally {
    await guard.release();
  }
}
