import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export const profiles = Object.freeze(["component", "release"]);
export const releaseReviewPaths = Object.freeze({
  security:
    "docs/evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/rc12-final-review-v8/security.json",
  baseReview:
    "docs/evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/rc12-final-review-v8/base-review.json",
});

/** These selectors instrument or redirect a performance stage; no qualification run may inherit them. */
export const diagnosticEnvironmentSelectors = Object.freeze([
  "PQE_PRO_COMPARISON_CPU_PROFILE",
  "PQE_PRO_V8_PROFILE",
  "PQE_PRO_WORKER_CPU_INDEX",
  "PQE_PRO_PROVIDER_TRANSPORT",
]);

export function assertNoDiagnosticEnvironment(environment = process.env) {
  if (diagnosticEnvironmentSelectors.some((name) => Object.hasOwn(environment, name))) {
    throw new Error("QUALIFICATION_DIAGNOSTIC_ENVIRONMENT");
  }
}

export const releaseSuites = Object.freeze([
  "image-conformance",
  "distributed",
  "metrics",
  "feature-containment",
  "backpressure",
  "performance-pg17-comparison",
  "performance-pg18-comparison",
  "performance-pg17-stress",
  "performance-pg18-stress",
  "performance-pg17-skew",
  "performance-pg18-skew",
  "performance-pg17-soak",
  "performance-pg18-soak",
  "postgres-interruption-terminal",
]);
const componentSuites = Object.freeze([
  "native",
  "postgres-races",
  "quiet-audit-conformance",
  "control-v6-native",
  "control-lookup-settlement",
  "coordination",
  "domains",
  "http",
  "provider",
  "application",
  "browser",
  "boundary",
  "control",
  "control-pool",
  "ssr",
  "startup",
  "fleet-control",
  "control-acknowledgement",
  "destructive-cutoff",
  "metrics",
  "feature-containment",
  "mass-cancellation",
  "backpressure",
  "browser-trust",
]);

export function verificationPlan(profile, base, distributionDirectory) {
  if (!profiles.includes(profile)) {
    throw new Error("QUALIFICATION_PROFILE");
  }
  const step = (id, command, args, sharedLock = true) => ({ id, command, args, sharedLock });
  const plan = [
    step("frozen-dependencies", "npm", ["ci", "--ignore-scripts", "--audit=false", "--fund=false"]),
    step("quality", "npm", ["run", "check"]),
    step("specification", "npm", ["run", "check:spec"]),
    step("qualification-contracts", process.execPath, [
      "scripts/qualification/assertion-tests.mjs",
      "--selection",
      "qualification-contracts",
      "--evidence",
      "<verification-evidence-directory>",
    ]),
    step("units", process.execPath, [
      "scripts/qualification/assertion-tests.mjs",
      "--selection",
      "units",
      "--evidence",
      "<verification-evidence-directory>",
    ]),
    step("build", "npm", ["run", "build"]),
    step("offline-observability", process.execPath, [
      "scripts/qualification/observability.mjs",
      "--execute",
    ]),
    step("legacy-owned-database", "npm", ["run", "db:up"]),
    step("legacy-postgres", "npm", ["run", "test:postgres"]),
    step("legacy-proxy-browser", "npm", ["run", "test:e2e"]),
    step("private-package", process.execPath, ["scripts/package.mjs"]),
    step("packed-consumers", process.execPath, [
      "scripts/qualification/assertion-tests.mjs",
      "--selection",
      "packed-consumers",
      "--evidence",
      "<verification-evidence-directory>",
    ]),
    step("reference-images", process.execPath, [
      "scripts/qualification/build-images.mjs",
      "--distribution",
      distributionDirectory,
      "--base",
      base,
      "--execute",
    ]),
    ...["pg17", "pg18", "control"].map((name) =>
      step(`owned-${name}`, process.execPath, ["tests/pro/profiles.mjs", "up", name]),
    ),
    step("control-v2", process.execPath, ["tests/pro/migrate-control.mjs"]),
    step("control-v3", process.execPath, ["tests/pro/bootstrap-control-v3.mjs"]),
    step("provider-v4", process.execPath, ["tests/pro/bootstrap-provider-v4.mjs"]),
    step("control-v5", process.execPath, ["tests/pro/bootstrap-control-v5.mjs"], false),
    step(
      "control-v6",
      process.execPath,
      ["tests/pro/bootstrap-control-v6.mjs", "--install", "--provision-pg18-control-only"],
      false,
    ),
    step(
      "control-outcome-lookup",
      process.execPath,
      ["tests/pro/bootstrap-control-lookup.mjs", "--install"],
      false,
    ),
    step(
      "control-v7",
      process.execPath,
      ["tests/pro/bootstrap-control-v7.mjs", "--install"],
      false,
    ),
    step(
      "control-outcome-lookup-v2",
      process.execPath,
      ["tests/pro/bootstrap-control-lookup-v2.mjs", "--install"],
      false,
    ),
    step(
      "registered-session-v1",
      process.execPath,
      ["tests/pro/bootstrap-registered-session-v1.mjs", "--install"],
      false,
    ),
    step(
      "control-v8",
      process.execPath,
      ["tests/pro/bootstrap-control-v8.mjs", "--install"],
      false,
    ),
    step(
      "registered-session-v2",
      process.execPath,
      ["tests/pro/bootstrap-registered-session-v2.mjs", "--install"],
      false,
    ),
    ...componentSuites.map((name) =>
      step(`native-${name}`, process.execPath, ["tests/pro/run.mjs", name], false),
    ),
  ];
  if (profile === "release") {
    plan.push(
      step("legacy-resilience", "npm", ["run", "test:resilience"], false),
      step("legacy-fleet", "npm", ["run", "test:fleet"], false),
      step("legacy-coordinator-recovery", "npm", ["run", "test:coordinator-recovery"], false),
    );
    plan.push(
      ...releaseSuites.map((name) =>
        step(`release-${name}`, process.execPath, ["tests/pro/run.mjs", name], false),
      ),
    );
    plan.push(
      step("final-receipts", process.execPath, [
        "scripts/qualification/final-receipts.mjs",
        "--verification",
        "<verification-evidence-directory>",
        "--security",
        releaseReviewPaths.security,
        "--base-review",
        releaseReviewPaths.baseReview,
        "--execute",
      ]),
    );
  }
  return plan;
}

/** Include all maintained execution inputs and additions/deletions; generated evidence is separate. */
export async function sourceManifest() {
  const files = {};
  const visit = async (path) => {
    const information = await lstat(path);
    if (information.isSymbolicLink()) {
      throw new Error("QUALIFICATION_SOURCE_SYMLINK");
    }
    if (information.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        if (name !== "node_modules" && name !== ".DS_Store") {
          await visit(join(path, name));
        }
      }
    } else if (information.isFile()) {
      files[path] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    } else {
      throw new Error("QUALIFICATION_SOURCE_KIND");
    }
  };
  for (const directory of ["src", "tests", "scripts", "infra", "ops", ".github"]) {
    await visit(directory);
  }
  for (const name of (await readdir(".")).sort()) {
    if (
      /^(?:package(?:-lock)?\.json|tsconfig.*\.json|eslint\.config\.mjs|playwright\.config\.ts|\.prettierrc(?:\.json)?|\.prettierignore|\.editorconfig|\.npmrc|\.nvmrc)$/u.test(
        name,
      )
    ) {
      await visit(name);
    }
  }
  // Instruction and status documents (AGENTS.md, the plan, the acceptance matrix, the status
  // journal) are not execution inputs, so editing them never makes a different candidate. The
  // specification is executed by check:spec, and README.md and NOTICE.md ship in the package.
  for (const path of [
    "docs/Progressive-Query-Engine-Production-Design.md",
    "README.md",
    "NOTICE.md",
  ]) {
    await visit(path);
  }
  const sorted = Object.fromEntries(
    Object.entries(files).sort(([left], [right]) => left.localeCompare(right)),
  );
  return {
    files: sorted,
    sha256: createHash("sha256").update(JSON.stringify(sorted)).digest("hex"),
  };
}

export function validateFinalGates(value, sourceSha256, packageSha256) {
  if (
    value?.version !== 1 ||
    value.sourceSha256 !== sourceSha256 ||
    value.packageSha256 !== packageSha256 ||
    !Array.isArray(value.gates) ||
    value.gates.length !== 25
  ) {
    throw new Error("RELEASE_GATE_RECEIPT");
  }
  const ids = new Set();
  for (const gate of value.gates) {
    if (
      !/^PRO-(?:0[1-9]|1[0-9]|2[0-5])$/u.test(gate.id) ||
      ids.has(gate.id) ||
      gate.status !== "passed" ||
      !Array.isArray(gate.evidence) ||
      gate.evidence.length === 0 ||
      gate.evidence.length > 64
    ) {
      throw new Error("RELEASE_GATE_UNCONFIRMED");
    }
    ids.add(gate.id);
    for (const entry of gate.evidence) {
      if (
        typeof entry.path !== "string" ||
        !entry.path.startsWith("docs/evidence/pro/") ||
        entry.path.split("/").some((part) => ["", ".", ".."].includes(part)) ||
        !/^[a-f0-9]{64}$/u.test(entry.sha256)
      ) {
        throw new Error("RELEASE_EVIDENCE_PATH");
      }
    }
  }
  const workload = value.gates.find((entry) => entry.id === "PRO-22");
  if (
    workload.recordsPerDomain !== 100000 ||
    workload.tenants !== 4 ||
    workload.recordsPerTenantPerDomain !== 25000 ||
    workload.nominalLogicalQueriesPerSecond !== 30 ||
    JSON.stringify(workload.stressSteps) !== JSON.stringify([15, 30, 60, 120]) ||
    workload.repetitions !== 3 ||
    workload.balancedDomainAndVariantMix !== true ||
    workload.tenantSkewCampaignPassed !== true ||
    !Array.isArray(workload.comparisons) ||
    workload.comparisons.length !== 4
  ) {
    throw new Error("RELEASE_WORKLOAD_UNCONFIRMED");
  }
  const comparisonKeys = new Set();
  for (const comparison of workload.comparisons) {
    const key = `${comparison.profile}/${comparison.domain}`;
    if (!/^(?:pg17|pg18)\/(?:catalog|work-items)$/u.test(key) || comparisonKeys.has(key)) {
      throw new Error("RELEASE_COMPARISON_PROFILE");
    }
    comparisonKeys.add(key);
    for (const variant of [comparison.b, comparison.c, comparison.d]) {
      if (
        !variant ||
        ![
          variant.firstP95Ms,
          variant.rootP95Ms,
          variant.fullP95Ms,
          variant.cpuPerAttemptMs,
          variant.rssBytes,
          variant.businessCallsPerAttempt,
        ].every((number) => Number.isFinite(number) && number > 0) ||
        !Number.isFinite(variant.failureSkipRate) ||
        variant.failureSkipRate < 0 ||
        variant.failureSkipRate > 1
      ) {
        throw new Error("RELEASE_COMPARISON_METRIC");
      }
    }
    const { b, c, d } = comparison;
    const firstBenefit = c.firstP95Ms <= b.firstP95Ms * 0.8 || c.firstP95Ms <= b.firstP95Ms - 100;
    if (
      !firstBenefit ||
      c.rootP95Ms > b.rootP95Ms * 1.05 + 5 ||
      c.fullP95Ms > b.fullP95Ms * 1.05 + 10 ||
      c.cpuPerAttemptMs > b.cpuPerAttemptMs * 1.1 ||
      c.failureSkipRate - b.failureSkipRate > 0.005 ||
      c.firstP95Ms > d.firstP95Ms * 1.05 + 10 ||
      c.fullP95Ms > d.fullP95Ms * 1.05 + 10 ||
      c.cpuPerAttemptMs > d.cpuPerAttemptMs * 1.1 ||
      c.rssBytes > d.rssBytes * 1.2 ||
      c.businessCallsPerAttempt !== b.businessCallsPerAttempt ||
      c.businessCallsPerAttempt !== d.businessCallsPerAttempt ||
      c.httpBoundaries !== 1 ||
      c.authBoundaries !== 1 ||
      d.httpBoundaries !== 2 ||
      d.authBoundaries !== 2
    ) {
      throw new Error("RELEASE_COMPARISON_GUARDRAIL");
    }
  }
  for (const gate of ["PRO-23", "PRO-24"]) {
    const soak = value.gates.find((entry) => entry.id === gate);
    if (
      soak.activeSeconds < 7200 ||
      soak.uninterrupted !== true ||
      soak.forcedGcDuringActive !== false ||
      soak.sourceSettlementVerified !== true ||
      soak.profile !== (gate === "PRO-23" ? "pg17" : "pg18") ||
      soak.nominalLogicalQueriesPerSecond !== 30 ||
      soak.cancellationIntentAndOutcomesRecorded !== true ||
      soak.outcomeClassificationFrozen !== true ||
      soak.rssMaxBytes <= 0 ||
      soak.heapMaxBytes <= 0 ||
      soak.rssMaxBytes > 768 * 1024 * 1024 ||
      soak.heapMaxBytes > 384 * 1024 * 1024 ||
      soak.retainedHeapGrowthBytes > 16 * 1024 * 1024 ||
      ![
        soak.activeSeconds,
        soak.rssMaxBytes,
        soak.heapMaxBytes,
        soak.retainedHeapGrowthBytes,
      ].every(Number.isFinite)
    ) {
      throw new Error("RELEASE_SOAK_UNCONFIRMED");
    }
  }
  const security = value.gates.find((entry) => entry.id === "PRO-25");
  if (security.independentReview !== true || security.unresolvedBlockers !== 0) {
    throw new Error("RELEASE_SECURITY_UNCONFIRMED");
  }
  const images = value.gates.find((entry) => entry.id === "PRO-21");
  if (
    images.productionImageConformance !== true ||
    images.trustedFencerBoundToImages !== true ||
    images.baseLicenseReviewPassed !== true ||
    images.imagePackageSha256 !== packageSha256 ||
    !Array.isArray(images.imageIds) ||
    images.imageIds.length !== 3 ||
    new Set(images.imageIds).size !== 3 ||
    !images.imageIds.every((id) => /^sha256:[a-f0-9]{64}$/u.test(id))
  ) {
    throw new Error("RELEASE_IMAGES_UNCONFIRMED");
  }
}
