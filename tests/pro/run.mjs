import { verifyReferenceBrowser } from "../../scripts/qualification/reference-browser.ts";
import { requiresReferenceBrowser } from "../../scripts/qualification/reference-browser-contract.ts";
import { inspectReferenceDockerHost } from "../../scripts/qualification/docker-host.mjs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, mkdir, readdir, unlink, writeFile, lstat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { suites } from "./suite-registry.mjs";
import { qualificationSet } from "./profiles.mjs";
import { prepareQuietAuditSession } from "./quiet-audit-session.ts";
import { assertNoQuietAuditCustody, quietAuditOperatorPath } from "./quiet-audit-state.ts";
import { waitForHostMemoryReadiness } from "./host-memory-readiness.ts";
import { assertActiveQualification } from "./active-qualification.ts";
const selected = process.argv[2];
if (!Object.hasOwn(suites, selected)) {
  throw new Error(`Use run.mjs <suite>; available: ${Object.keys(suites).join("|")}`);
}
// A scoped run uses only the explicitly named active stand, never the component default.
assertActiveQualification();
await inspectReferenceDockerHost();
const runId = randomUUID();
const directory = resolve(
  "docs/evidence/pro",
  `${new Date().toISOString().replaceAll(":", "-")}-${selected}`,
);
await mkdir(directory, { recursive: true });
await mkdir(".runtime", { recursive: true });
const lockPath = ".runtime/resilience.lock";
const lockBody = JSON.stringify({ pid: process.pid, runId, target: `pro-${selected}` }) + "\n";
await assertNoQuietAuditCustody();
const lock = await open(lockPath, "wx", 0o600);
let code;
let quiet;
let quietRestored = false;
let testStarted = false;
try {
  await lock.writeFile(lockBody);
  await lock.sync();
  const lockIdentity = await lock.stat();
  async function checkRunGuard() {
    const current = await lstat(lockPath);
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.nlink !== 1 ||
      current.uid !== process.getuid() ||
      (current.mode & 0o777) !== 0o600 ||
      current.dev !== lockIdentity.dev ||
      current.ino !== lockIdentity.ino ||
      (await readFile(lockPath, "utf8")) !== lockBody
    ) {
      throw new Error("PRO_RUN_LOCK_OWNERSHIP_CHANGED");
    }
  }
  async function sources(path) {
    const entries = await readdir(path, { withFileTypes: true });
    return (
      await Promise.all(
        entries
          .filter((entry) => entry.name !== "node_modules" && entry.name !== ".DS_Store")
          .map((entry) =>
            entry.isDirectory()
              ? sources(join(path, entry.name))
              : Promise.resolve([join(path, entry.name)]),
          ),
      )
    ).flat();
  }
  const inputPaths = async () =>
    [
      ...(await sources("src")),
      ...(await sources("dist")),
      ...(await sources("tests/pro")),
      ...(await sources("tests/consumers")),
      ...(await sources("scripts")),
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "tsconfig.server.json",
      "tsconfig.browser.json",
      "tsconfig.e2e.json",
      "tsconfig.qualification.json",
      "eslint.config.mjs",
    ].sort();
  const paths = await inputPaths();
  const hashes = {};
  for (const path of paths) {
    hashes[path] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  }
  const assertionPath = join(directory, "assertions.jsonl");
  const assertionReservation = await open(assertionPath, "wx", 0o600);
  await assertionReservation.close();
  const testArguments = [
    "--test",
    "--test-concurrency=1",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=./scripts/qualification/assertion-reporter.mjs",
    `--test-reporter-destination=${assertionPath}`,
    ...suites[selected],
  ];
  const browserBefore = requiresReferenceBrowser(selected)
    ? await verifyReferenceBrowser(runId, "before", lockBody)
    : null;
  const manifest = {
    referenceBrowser: browserBefore,
    runId,
    suite: selected,
    command: [process.execPath, ...testArguments],
    startedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      qualificationSet,
    },
    sourceHashesFrozenBeforeRun: hashes,
    scope:
      "Local component conformance only; this is not the frozen complete RC or two-hour qualification",
  };
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  const hostMemory = await waitForHostMemoryReadiness();
  await writeFile(
    join(directory, "host-memory-readiness.json"),
    JSON.stringify(hostMemory, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  if (hostMemory.status !== "ready") {
    code = 1;
    await writeFile(
      join(directory, "test.log"),
      "HOST_MEMORY_NOT_READY; no test process started\n",
      {
        flag: "wx",
        mode: 0o600,
      },
    );
  } else {
    if (
      (qualificationSet === "candidate-20261029-rc7" ||
        qualificationSet === "candidate-20261031-rc8" ||
        qualificationSet === "candidate-20261101-rc9" ||
        qualificationSet === "candidate-20261104-rc10" ||
        qualificationSet === "candidate-20261104-rc11" ||
        qualificationSet === "candidate-20261112-m5-rc12") &&
      (selected === "control-v6-native" || selected === "control-lookup-settlement")
    ) {
      quiet = await prepareQuietAuditSession({ stage: selected, checkOwner: checkRunGuard });
    }
    const output = await open(join(directory, "test.log"), "wx", 0o600);
    try {
      const child = spawn(process.execPath, testArguments, {
        stdio: ["ignore", output.fd, output.fd],
        env: {
          ...process.env,
          PLAYWRIGHT_BROWSERS_PATH: resolve(".cache/playwright"),
          PQE_EVIDENCE_DIR: directory,
          PQE_REFERENCE_BROWSER_GUARD: lockBody,
        },
      });
      testStarted = true;
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (value, signal) => resolve(value ?? (signal ? 128 : 1)));
      });
      await output.sync();
    } finally {
      await output.close();
    }
    if (quiet) {
      if (code === 0) {
        await quiet.complete();
      } else {
        await quiet.restoreAfterFailure();
      }
      quietRestored = true;
    }
  }
  const browserAfter =
    browserBefore && code === 0 ? await verifyReferenceBrowser(runId, "after", lockBody) : null;
  const drift = [];
  const currentPaths = await inputPaths();
  drift.push(...currentPaths.filter((path) => !Object.hasOwn(hashes, path)));
  for (const [path, hash] of Object.entries(hashes)) {
    if (
      !currentPaths.includes(path) ||
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex") !== hash
    ) {
      drift.push(path);
    }
  }
  if (drift.length) {
    code = 1;
  }
  await writeFile(
    join(directory, "outcome.json"),
    JSON.stringify(
      {
        runId,
        completedAt: new Date().toISOString(),
        exitCode: code,
        sourceDrift: drift,
        referenceBrowser: browserAfter,
        quietAudit: quiet
          ? {
              runId: quiet.runId,
              directory: quiet.directory,
              originalOnRestored: quietRestored,
              businessLoadQualifiedWhileOff: false,
            }
          : null,
        passed: code === 0,
      },
      null,
      2,
    ) + "\n",
  );
  process.stdout.write(
    `[pqe] ${selected} ${code === 0 ? "passed" : "failed"}; evidence: ${directory}\n`,
  );
} finally {
  if (quiet && !quietRestored) {
    try {
      await quiet.restoreAfterFailure();
      quietRestored = true;
    } catch {
      code = 1;
      process.stderr.write("QUIET_AUDIT_RESTORE_OR_OWNERSHIP_UNCONFIRMED; guards preserved\n");
    }
  }
  await lock.close();
  let quietGuardPresent = false;
  try {
    await lstat(quietAuditOperatorPath);
    quietGuardPresent = true;
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT") {
      quietGuardPresent = true;
      code = 1;
      process.stderr.write("QUIET_AUDIT_CUSTODY_UNREADABLE; run lock preserved\n");
    }
  }
  if (requiresReferenceBrowser(selected) && testStarted && code !== 0) {
    process.stderr.write("BROWSER_CHILD_FAILED_OR_CLEANUP_UNCONFIRMED; run lock preserved\n");
    code = 1;
  } else if (quietGuardPresent) {
    process.stderr.write("QUIET_AUDIT_CUSTODY_RETAINED; run lock preserved\n");
    code = 1;
  } else if (selected === "quiet-audit-conformance" && testStarted && code !== 0) {
    process.stderr.write("QUIET_AUDIT_CONFORMANCE_FAILED; run lock preserved\n");
    code = 1;
  } else if ((await readFile(lockPath, "utf8")) !== lockBody) {
    process.stderr.write("PRO_RUN_LOCK_OWNERSHIP_CHANGED; lock preserved\n");
    code = 1;
  } else {
    await unlink(lockPath);
  }
}
process.exitCode = code ?? 1;
