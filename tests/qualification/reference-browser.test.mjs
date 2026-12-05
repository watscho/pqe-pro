import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, realpath, rm, lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  referenceBrowser,
  referenceBrowserSchema,
  browserArtifactFor,
  validateBrowserVerificationPair,
  requiresReferenceBrowser,
  requireReferenceBrowserGuardToken,
} from "../../scripts/qualification/reference-browser-contract.ts";
import { referenceBrowserProofs } from "../../scripts/qualification/reference-browser-proofs.ts";
import {
  launchQualificationBrowser,
  closeQualificationBrowser,
  assertQualificationBrowsersClosed,
  referenceChromiumLaunchOptions,
  openReferenceBrowserGuard,
  sameGuardFile,
} from "../../scripts/qualification/reference-browser.ts";
import {
  EvidenceReader,
  inspectPipelineBrowser,
  scanPerformanceJournal,
} from "../../scripts/qualification/final-receipts.mjs";

const runId = "00000000-0000-4000-8000-000000000001";
const receipt = (phase, second) => ({
  version: 1,
  runId,
  phase,
  startedAt: `2026-11-13T13:00:0${second}.000Z`,
  completedAt: `2026-11-13T13:00:0${second + 1}.000Z`,
  artifact: referenceBrowser,
  wholeBundleVerified: true,
});
const before = receipt("before", 1);
const after = receipt("after", 5);
const pipeline = {
  runId,
  startedAt: "2026-11-13T13:00:00.000Z",
  referenceBrowserBefore: before,
  referenceBrowserAfter: after,
  steps: [
    {
      id: "browser",
      startedAt: "2026-11-13T13:00:03.000Z",
      completedAt: "2026-11-13T13:00:04.000Z",
    },
  ],
};
const profile = {
  type: "browser_profile",
  browserVersion: referenceBrowser.browserVersion,
  artifact: referenceBrowser,
  proxyProtocol: { browser: "h2", upstream: "http/1.1", maximumConcurrentStreams: 128 },
  measurement: "browser_dom_commit",
  tlsBypass: false,
};
const plan = { id: "identity-order-only", rate: 1, durationSeconds: 1 };

test("expected parent custody never creates a missing lock or falls back to standalone acquisition", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-browser-guard-")));
  t.after(async () => {
    await rm(root, { recursive: true });
  });
  const path = join(root, "resilience.lock");
  for (const expected of ["fresh parent token", ""]) {
    await assert.rejects(openReferenceBrowserGuard(path, expected), { code: "ENOENT" });
    await assert.rejects(lstat(path), { code: "ENOENT" });
  }
});

test("standalone custody is exclusive and borrowing leaves the existing parent's bytes intact", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-browser-guard-")));
  t.after(async () => {
    await rm(root, { recursive: true });
  });
  const path = join(root, "resilience.lock");
  const first = await openReferenceBrowserGuard(path, undefined);
  try {
    await first.writeFile("fresh parent token");
    await first.sync();
    await assert.rejects(openReferenceBrowserGuard(path, undefined), { code: "EEXIST" });
    const borrowed = await openReferenceBrowserGuard(path, "fresh parent token");
    try {
      assert.equal(await borrowed.readFile("utf8"), "fresh parent token");
      await assert.rejects(borrowed.writeFile("replacement"), { code: "EBADF" });
    } finally {
      await borrowed.close();
    }
    assert.equal(await readFile(path, "utf8"), "fresh parent token");
  } finally {
    await first.close();
  }
});

test("borrowing requires the fresh parent's exact owner token even when the PID is reused", () => {
  const body = JSON.stringify({ pid: 123, runId, target: "verification-release" }) + "\n";
  assert.doesNotThrow(() => requireReferenceBrowserGuardToken(body, body));
  for (const expected of [
    undefined,
    "",
    JSON.stringify({
      pid: 123,
      runId: "00000000-0000-4000-8000-000000000002",
      target: "verification-release",
    }) + "\n",
    JSON.stringify({ pid: 123, runId, target: "pro-ssr" }) + "\n",
    body.trim(),
  ]) {
    assert.throws(
      () => requireReferenceBrowserGuardToken(body, expected),
      /REFERENCE_BROWSER_GUARD_TOKEN_MISMATCH/u,
    );
  }
});

test("Chromium launch pins the executable and retains ownership after rejected or incomplete close", async () => {
  let closeFailure = true;
  let connected = true;
  const browser = {
    version: () => referenceBrowser.browserVersion,
    isConnected: () => connected,
    async close() {
      if (closeFailure) {
        throw new Error("synthetic close rejection");
      }
    },
  };
  let options;
  const launched = await launchQualificationBrowser({
    name: () => "chromium",
    async launch(value) {
      options = value;
      return browser;
    },
  });
  try {
    assert.deepEqual(options, { headless: true, ...referenceChromiumLaunchOptions });
    assert.throws(assertQualificationBrowsersClosed, /CLEANUP_UNCONFIRMED_GUARD_RETAINED/u);
    await assert.rejects(closeQualificationBrowser(launched), /synthetic close rejection/u);
    assert.throws(assertQualificationBrowsersClosed, /CLEANUP_UNCONFIRMED_GUARD_RETAINED/u);
    closeFailure = false;
    await assert.rejects(closeQualificationBrowser(launched), /REFERENCE_BROWSER_STILL_CONNECTED/u);
    assert.throws(assertQualificationBrowsersClosed, /CLEANUP_UNCONFIRMED_GUARD_RETAINED/u);
  } finally {
    closeFailure = false;
    connected = false;
    await closeQualificationBrowser(launched);
  }
  assert.doesNotThrow(assertQualificationBrowsersClosed);
});

test("a wrong Chromium version is closed before returning a browser owner", async () => {
  let closed = false;
  await assert.rejects(
    launchQualificationBrowser({
      name: () => "chromium",
      async launch() {
        return {
          version: () => "156.0.8078.5",
          isConnected: () => !closed,
          async close() {
            closed = true;
          },
        };
      },
    }),
    /REFERENCE_BROWSER_VERSION_MISMATCH/u,
  );
  assert.equal(closed, true);
  assert.doesNotThrow(assertQualificationBrowsersClosed);
});

test("reference browser identity rejects stock-version substitution and every changed proof binding", () => {
  assert.deepEqual(referenceBrowserSchema.parse(referenceBrowser), referenceBrowser);
  assert.deepEqual(
    browserArtifactFor("chromium", referenceBrowser.browserVersion),
    referenceBrowser,
  );
  assert.equal(browserArtifactFor("webkit", "27.2"), null);
  assert.throws(
    () => browserArtifactFor("chromium", "156.0.8078.5"),
    /REFERENCE_BROWSER_VERSION_MISMATCH/u,
  );
  for (const key of Object.keys(referenceBrowser)) {
    assert.throws(() => referenceBrowserSchema.parse({ ...referenceBrowser, [key]: "unreviewed" }));
    const missing = { ...referenceBrowser };
    delete missing[key];
    assert.throws(() => referenceBrowserSchema.parse(missing));
  }
  assert.throws(() =>
    referenceBrowserSchema.parse({ ...referenceBrowser, executablePath: "/other/browser" }),
  );
});

test("reference browser receipts require the same run, complete scans and chronological before/after ownership", () => {
  assert.deepEqual(validateBrowserVerificationPair(before, after, runId), { before, after });
  for (const [first, last, owner] of [
    [undefined, after, runId],
    [before, undefined, runId],
    [after, before, runId],
    [before, after, "00000000-0000-4000-8000-000000000002"],
    [{ ...before, wholeBundleVerified: false }, after, runId],
    [{ ...before, startedAt: after.startedAt }, after, runId],
    [before, { ...after, startedAt: before.startedAt }, runId],
    [before, { ...after, completedAt: before.completedAt }, runId],
    [before, { ...after, artifact: { ...referenceBrowser, sealSha256: "a".repeat(64) } }, runId],
  ]) {
    assert.throws(() => validateBrowserVerificationPair(first, last, owner));
  }
});

test("all native browser suites require artifact scans while database-only suites remain independent", () => {
  for (const suite of [
    "browser",
    "browser-trust",
    "ssr",
    "image-conformance",
    "performance-pg17-comparison",
    "performance-pg18-stress",
    "performance-pg17-soak",
    "performance-pg18-soak",
  ]) {
    assert.equal(requiresReferenceBrowser(suite), true);
  }
  for (const suite of ["postgres", "provider", "metrics", "control-v6-native"]) {
    assert.equal(requiresReferenceBrowser(suite), false);
  }
});

async function scan(records, artifact = referenceBrowser) {
  return await scanPerformanceJournal(
    {
      async jsonl(_path, consume) {
        for (const record of records) {
          consume(record);
        }
      },
    },
    "synthetic-identity-only",
    [plan],
    undefined,
    { browserArtifact: artifact },
  );
}

test("journal rejects absent or late browser identity before accepting the first offered attempt or window", async () => {
  for (const type of ["attempt", "active_window_start", "active_window_end"]) {
    await assert.rejects(
      scan([{ type }, profile]),
      /FINAL_BROWSER_PROFILE_REQUIRED_BEFORE_TRAFFIC/u,
    );
  }
  await assert.rejects(scan([]), /FINAL_JOURNAL_INCOMPLETE/u);
});

test("journal rejects duplicated identity and mismatched artifact, version, protocol or TLS policy", async () => {
  await assert.rejects(scan([profile, profile]), /FINAL_BROWSER_PROFILE_ORDER/u);
  for (const change of [
    { artifact: undefined },
    { artifact: { ...referenceBrowser, inventorySha256: "0".repeat(64) } },
    { browserVersion: "156.0.8078.5" },
    { tlsBypass: true },
    { measurement: "fetch-complete" },
    { proxyProtocol: { ...profile.proxyProtocol, browser: "http/1.1" } },
    { proxyProtocol: { ...profile.proxyProtocol, maximumConcurrentStreams: 256 } },
    { unknown: true },
  ]) {
    await assert.rejects(scan([{ ...profile, ...change }]));
  }
  await assert.rejects(scan([profile], { ...referenceBrowser, executableSha256: "f".repeat(64) }));
  // A valid identity alone is insufficient: every existing workload/cleanup gate remains required.
  await assert.rejects(scan([profile]), /FINAL_JOURNAL_INCOMPLETE/u);
});

test("pipeline browser checks reject traffic outside artifact verification before reading historical proof", async () => {
  const reader = {
    async verify() {
      assert.fail("No proof read before interval validation");
    },
  };
  for (const step of [
    { ...pipeline.steps[0], startedAt: pipeline.startedAt },
    { ...pipeline.steps[0], completedAt: after.completedAt },
  ]) {
    await assert.rejects(
      inspectPipelineBrowser(reader, { ...pipeline, steps: [step] }),
      /FINAL_PIPELINE_BROWSER_INTERVAL/u,
    );
  }
});

test("pipeline rejects changed historical verifier bytes even when the version and artifact receipts match", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-browser-proof-")));
  t.after(async () => {
    await rm(root, { recursive: true });
  });
  const proof = referenceBrowserProofs[0];
  const path = join(root, proof.path);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "changed verifier bytes\n");
  await assert.rejects(
    inspectPipelineBrowser(new EvidenceReader(root), pipeline),
    /FINAL_EVIDENCE_HASH_MISMATCH/u,
  );
});

test("session lock identity ignores host change-time updates and still detects replacement or tampering", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-guard-identity-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "resilience.lock");
  await writeFile(path, "owner\n", { mode: 0o600, flag: "wx" });
  const initial = await lstat(path);

  assert.equal(sameGuardFile(initial, await lstat(path)), true);
  assert.equal(
    sameGuardFile(initial, { ...initial, ctimeMs: initial.ctimeMs + 1404, ctime: new Date() }),
    true,
  );

  for (const change of [
    { dev: initial.dev + 1 },
    { ino: initial.ino + 1 },
    { size: initial.size + 1 },
    { mtimeMs: initial.mtimeMs + 1 },
    { mode: initial.mode ^ 0o040 },
    { uid: initial.uid + 1 },
    { nlink: 2 },
  ]) {
    assert.equal(sameGuardFile(initial, { ...initial, ...change }), false);
  }
});
