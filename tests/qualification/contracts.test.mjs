import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sharedBuildLock } from "../../scripts/qualification/locks.mjs";
import { packageArchive } from "../../scripts/qualification/archive.mjs";
import {
  runtimeClosure,
  verifiedPackage,
  sha256,
} from "../../scripts/qualification/image-context.mjs";
import {
  assertNoDiagnosticEnvironment,
  diagnosticEnvironmentSelectors,
  verificationPlan,
  validateFinalGates,
  releaseReviewPaths,
} from "../../scripts/qualification/plan.mjs";
import { suites } from "../pro/suite-registry.mjs";

function archive(entries) {
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    const content = Buffer.from(entry.content ?? "");
    header.write(entry.path);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(content.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.fill(32, 148, 156);
    header[156] = entry.type ?? 48;
    header.write("ustar\0", 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test("package extraction rejects path traversal, links, duplicates and corrupt framing before writes", () => {
  assert.equal(
    packageArchive(archive([{ path: "package/dist/entry.js", content: "valid" }]))
      .get("dist/entry.js")
      .toString(),
    "valid",
  );
  for (const entries of [
    [{ path: "package/../secret" }],
    [{ path: "/package/absolute" }],
    [{ path: "package/link", type: 50 }],
    [{ path: "package/hardlink", type: 49 }],
    [{ path: "package/pax", type: 120 }],
    [{ path: "package/a" }, { path: "package/a" }],
    [{ path: "package/a\\b" }],
  ]) {
    assert.throws(() => packageArchive(archive(entries)), /PACKAGE_TAR/u);
  }
  assert.throws(() => packageArchive(gzipSync(Buffer.alloc(511))), /TRUNCATED/u);
});

test("runtime closure includes only reachable compiled production modules", () => {
  const files = new Map([
    ["dist/reference/main.js", Buffer.from('import "../shared/start.js";')],
    [
      "dist/shared/start.js",
      Buffer.from('import { readFile } from "node:fs/promises"; import "zod";'),
    ],
    ["dist/unused.js", Buffer.from("throw Error('not reachable');")],
    ["dist/reference/main.d.ts", Buffer.from("export {};")],
  ]);
  assert.deepEqual(
    [...runtimeClosure(files, "worker").keys()],
    ["dist/reference/main.js", "dist/shared/start.js"],
  );
  for (const content of [
    'import "../execution/docker-fencer.js";',
    'import "../../escape.js";',
    "import(variable);",
    'import "react";',
  ]) {
    const corrupted = new Map(files);
    corrupted.set("dist/reference/main.js", Buffer.from(content));
    corrupted.set("dist/execution/docker-fencer.js", Buffer.from("export {}"));
    assert.throws(() => runtimeClosure(corrupted, "worker"), /IMAGE_/u);
  }
});

test("private image input binds archive bytes, file set and every compiled module", () => {
  const compressed = archive([
    { path: "package/dist/reference/main.js", content: "export {};" },
    {
      path: "package/package.json",
      content: JSON.stringify({ private: true, scripts: {}, dependencies: { pg: "8.23.1" } }),
    },
    {
      path: "package/npm-shrinkwrap.json",
      content: JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies: { pg: "8.23.1" } } },
      }),
    },
  ]);
  const manifest = {
    private: true,
    sha256: sha256(compressed),
    files: ["dist/reference/main.js", "package.json", "npm-shrinkwrap.json"],
    compiledHashes: { "dist/reference/main.js": sha256(Buffer.from("export {};")) },
  };
  assert.equal(verifiedPackage(compressed, manifest).runtime.private, true);
  assert.throws(
    () => verifiedPackage(compressed, { ...manifest, sha256: "0".repeat(64) }),
    /DIGEST/u,
  );
  assert.throws(() => verifiedPackage(compressed, { ...manifest, files: [] }), /FILE_SET/u);
  assert.throws(
    () => verifiedPackage(compressed, { ...manifest, compiledHashes: {} }),
    /COMPILED_DIGEST/u,
  );
});

test("qualification plan serializes exact guarded bootstrap prerequisites and preserves native runner locks", () => {
  const plan = verificationPlan("release", "node@sha256:" + "a".repeat(64), "artifact");
  const ids = plan.map((step) => step.id);
  assert.ok(ids.indexOf("control-v2") < ids.indexOf("control-v3"));
  assert.ok(ids.indexOf("control-v3") < ids.indexOf("provider-v4"));
  assert.ok(ids.indexOf("provider-v4") < ids.indexOf("control-v5"));
  assert.equal(plan.find((step) => step.id === "control-v5").sharedLock, false);
  assert.ok(ids.indexOf("control-v5") < ids.indexOf("control-v6"));
  assert.ok(ids.indexOf("control-v6") < ids.indexOf("control-outcome-lookup"));
  assert.ok(ids.indexOf("control-outcome-lookup") < ids.indexOf("control-v7"));
  assert.ok(ids.indexOf("control-v7") < ids.indexOf("control-outcome-lookup-v2"));
  assert.ok(ids.indexOf("control-outcome-lookup-v2") < ids.indexOf("native-control-v6-native"));
  assert.deepEqual(plan.find((step) => step.id === "control-outcome-lookup").args, [
    "tests/pro/bootstrap-control-lookup.mjs",
    "--install",
  ]);
  assert.equal(plan.find((step) => step.id === "control-outcome-lookup").sharedLock, false);
  assert.ok(ids.indexOf("control-v6") < ids.indexOf("native-control-v6-native"));
  assert.ok(
    ids.indexOf("native-control-v6-native") < ids.indexOf("native-control-lookup-settlement"),
  );
  assert.ok(ids.indexOf("native-control-lookup-settlement") < ids.indexOf("native-coordination"));
  assert.deepEqual(plan.find((step) => step.id === "control-v6").args, [
    "tests/pro/bootstrap-control-v6.mjs",
    "--install",
    "--provision-pg18-control-only",
  ]);
  assert.equal(plan.find((step) => step.id === "control-v6").sharedLock, false);
  assert.deepEqual(suites["control-v6-native"], ["tests/pro/control-v6-native.test.ts"]);
  assert.deepEqual(suites["fingerprint-window"], ["tests/pro/native-fingerprint-window.test.ts"]);
  assert.deepEqual(suites["control-lookup-settlement"], [
    "tests/pro/native-fingerprint-window.test.ts",
    "tests/pro/control-lookup-settlement.test.ts",
  ]);
  for (const id of [
    "control-v6",
    "control-v7",
    "control-outcome-lookup-v2",
    "native-control-v6-native",
    "native-control-lookup-settlement",
  ]) {
    assert.equal(ids.filter((candidate) => candidate === id).length, 1);
  }
  assert.deepEqual(plan.find((step) => step.id === "native-control-lookup-settlement").args, [
    "tests/pro/run.mjs",
    "control-lookup-settlement",
  ]);
  assert.ok(plan.filter((step) => step.id.startsWith("native-")).every((step) => !step.sharedLock));
  assert.deepEqual(ids.slice(-4), [
    "release-performance-pg17-soak",
    "release-performance-pg18-soak",
    "release-postgres-interruption-terminal",
    "final-receipts",
  ]);
  for (const profile of ["pg17", "pg18"]) {
    for (const campaign of ["comparison", "stress", "skew", "soak"]) {
      assert.equal(
        ids.filter((id) => id === `release-performance-${profile}-${campaign}`).length,
        1,
      );
    }
  }
  assert.ok(
    plan.every(
      (step) => !/publish|deploy|prune|reset/u.test([step.command, ...step.args].join(" ")),
    ),
  );
  assert.ok(
    !verificationPlan("component", "base", "artifact").some((step) =>
      step.id.startsWith("release-"),
    ),
  );
  assert.throws(() => verificationPlan("quick-pass", "base", "artifact"), /PROFILE/u);
});

test("qualification refuses every inherited diagnostic selector before any stage", () => {
  assert.deepEqual(diagnosticEnvironmentSelectors, [
    "PQE_PRO_COMPARISON_CPU_PROFILE",
    "PQE_PRO_V8_PROFILE",
    "PQE_PRO_WORKER_CPU_INDEX",
    "PQE_PRO_PROVIDER_TRANSPORT",
  ]);
  assertNoDiagnosticEnvironment({ PQE_PRO_QUALIFICATION_SET: "candidate-20261112-m5-rc12" });

  for (const name of diagnosticEnvironmentSelectors) {
    for (const value of ["1", "0", ""]) {
      assert.throws(
        () => assertNoDiagnosticEnvironment({ [name]: value }),
        /QUALIFICATION_DIAGNOSTIC_ENVIRONMENT/u,
      );
    }
  }
});

test("release receipt arguments select the new exact review without rewriting historical selections", () => {
  const directory =
    "docs/evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/rc12-final-review-v8";
  const expected = {
    security: directory + "/security.json",
    baseReview: directory + "/base-review.json",
  };
  const plan = verificationPlan("release", "node@sha256:" + "a".repeat(64), "artifact");
  const receipts = plan.filter((step) => step.id === "final-receipts");

  assert.equal(Object.isFrozen(releaseReviewPaths), true);
  assert.deepEqual(releaseReviewPaths, expected);
  assert.equal(receipts.length, 1);
  assert.equal(plan.at(-1), receipts[0]);
  assert.deepEqual(receipts[0].args, [
    "scripts/qualification/final-receipts.mjs",
    "--verification",
    "<verification-evidence-directory>",
    "--security",
    expected.security,
    "--base-review",
    expected.baseReview,
    "--execute",
  ]);
  assert.equal(
    verificationPlan("component", "base", "artifact").some((step) => step.id === "final-receipts"),
    false,
  );
});

test("quiet restoration conformance precedes control fixtures in the guarded qualification pipeline", () => {
  const plan = verificationPlan("release", "node@sha256:" + "a".repeat(64), "artifact");
  const identifiers = plan.map((step) => step.id);
  const selected = plan.find((step) => step.id === "native-quiet-audit-conformance");

  assert.deepEqual(suites["quiet-audit-conformance"], [
    "tests/pro/quiet-audit-conformance.test.ts",
  ]);
  assert.ok(selected);
  assert.deepEqual(selected.args, ["tests/pro/run.mjs", "quiet-audit-conformance"]);
  assert.equal(selected.sharedLock, false);
  assert.equal(identifiers.filter((id) => id === selected.id).length, 1);
  assert.ok(identifiers.indexOf("registered-session-v1") < identifiers.indexOf(selected.id));
  assert.ok(identifiers.indexOf(selected.id) < identifiers.indexOf("native-control-v6-native"));
});

for (const profile of ["component", "release"]) {
  test(`${profile} installs exact additive v7/v2 prerequisites before native execution`, () => {
    const plan = verificationPlan(profile, "node@sha256:" + "a".repeat(64), "artifact");
    const ids = plan.map((step) => step.id);

    for (const [id, script, prerequisite] of [
      ["control-v7", "tests/pro/bootstrap-control-v7.mjs", "control-outcome-lookup"],
      ["control-outcome-lookup-v2", "tests/pro/bootstrap-control-lookup-v2.mjs", "control-v7"],
    ]) {
      const step = plan.find((candidate) => candidate.id === id);
      assert.deepEqual(step.args, [script, "--install"]);
      assert.equal(step.command, process.execPath);
      assert.equal(step.sharedLock, false);
      assert.equal(ids.filter((candidate) => candidate === id).length, 1);
      assert.ok(ids.indexOf(prerequisite) < ids.indexOf(id));
      assert.ok(ids.indexOf(id) < ids.indexOf("native-control-v6-native"));
    }
  });
}

test("image build lock is idempotent and preserves foreign or replaced owners", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-qualification-lock-"));
  const path = join(directory, "lock");
  try {
    const release = await sharedBuildLock(path);
    await assert.rejects(sharedBuildLock(path), /OWNED_ELSEWHERE/u);
    await release();
    await release();
    const changed = await sharedBuildLock(path);
    await writeFile(path, "foreign-owner\n");
    await assert.rejects(changed(), /SHARED_LOCK_CHANGED/u);
    assert.equal(await readFile(path, "utf8"), "foreign-owner\n");
  } finally {
    await rm(directory, { recursive: true });
  }
});

function comparisons() {
  const metric = {
    rootP95Ms: 20,
    fullP95Ms: 500,
    cpuPerAttemptMs: 10,
    rssBytes: 100000,
    businessCallsPerAttempt: 5,
    failureSkipRate: 0,
  };
  return ["pg17", "pg18"].flatMap((profile) =>
    ["catalog", "work-items"].map((domain) => ({
      profile,
      domain,
      b: { ...metric, firstP95Ms: 500 },
      c: { ...metric, firstP95Ms: 20, httpBoundaries: 1, authBoundaries: 1 },
      d: { ...metric, firstP95Ms: 20, httpBoundaries: 2, authBoundaries: 2 },
    })),
  );
}

function gates() {
  return {
    version: 1,
    sourceSha256: "a".repeat(64),
    packageSha256: "b".repeat(64),
    gates: Array.from({ length: 25 }, (_, index) => ({
      id: `PRO-${String(index + 1).padStart(2, "0")}`,
      status: "passed",
      evidence: [{ path: "docs/evidence/pro/frozen/outcome.json", sha256: "c".repeat(64) }],
      ...(index === 20
        ? {
            productionImageConformance: true,
            trustedFencerBoundToImages: true,
            baseLicenseReviewPassed: true,
            imagePackageSha256: "b".repeat(64),
            imageIds: ["d", "e", "f"].map((character) => `sha256:${character.repeat(64)}`),
          }
        : {}),
      ...(index === 21
        ? {
            recordsPerDomain: 100000,
            tenants: 4,
            recordsPerTenantPerDomain: 25000,
            nominalLogicalQueriesPerSecond: 30,
            stressSteps: [15, 30, 60, 120],
            repetitions: 3,
            balancedDomainAndVariantMix: true,
            tenantSkewCampaignPassed: true,
            comparisons: comparisons(),
          }
        : {}),
      ...(index === 22 || index === 23
        ? {
            activeSeconds: 7200,
            uninterrupted: true,
            forcedGcDuringActive: false,
            sourceSettlementVerified: true,
            profile: index === 22 ? "pg17" : "pg18",
            nominalLogicalQueriesPerSecond: 30,
            cancellationIntentAndOutcomesRecorded: true,
            outcomeClassificationFrozen: true,
            rssMaxBytes: 768 * 1024 * 1024,
            heapMaxBytes: 384 * 1024 * 1024,
            retainedHeapGrowthBytes: 16 * 1024 * 1024,
          }
        : {}),
      ...(index === 24 ? { independentReview: true, unresolvedBlockers: 0 } : {}),
    })),
  };
}

test("release receipts reject missing gates, shortened soaks, relaxed bounds, missing review and stale artifact hashes", () => {
  validateFinalGates(gates(), "a".repeat(64), "b".repeat(64));
  for (const corrupt of [
    (value) => {
      value.gates[20].imageIds.pop();
    },
    (value) => {
      value.gates[20].baseLicenseReviewPassed = false;
    },
    (value) => {
      value.gates[21].comparisons[0].c.cpuPerAttemptMs = 12;
    },
    (value) => {
      value.gates[21].comparisons[0].c.businessCallsPerAttempt = 6;
    },
    (value) => {
      value.gates[21].comparisons[0].c.firstP95Ms = 40;
    },
    (value) => {
      value.gates[21].comparisons[1].profile = "pg18";
    },
    (value) => {
      value.gates.pop();
    },
    (value) => {
      value.gates[1].id = "PRO-01";
    },
    (value) => {
      value.gates[22].activeSeconds = 7199;
    },
    (value) => {
      value.gates[23].forcedGcDuringActive = true;
    },
    (value) => {
      value.gates[22].rssMaxBytes++;
    },
    (value) => {
      delete value.gates[22].heapMaxBytes;
    },
    (value) => {
      value.gates[24].independentReview = false;
    },
    (value) => {
      value.gates[24].unresolvedBlockers = 1;
    },
    (value) => {
      value.packageSha256 = "d".repeat(64);
    },
    (value) => {
      value.gates[0].evidence[0].path = "docs/evidence/pro/../private";
    },
  ]) {
    const value = gates();
    corrupt(value);
    assert.throws(() => validateFinalGates(value, "a".repeat(64), "b".repeat(64)), /RELEASE_/u);
  }
});
