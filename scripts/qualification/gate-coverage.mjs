import {
  validateBrowserVerificationPair,
  requiresReferenceBrowser,
} from "./reference-browser-contract.ts";
import { activeQualification } from "../../tests/pro/active-qualification.ts";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { releaseReviewPaths } from "./plan.mjs";
import {
  EvidenceReader,
  inspectReviewReceipt,
  inspectPipelineBrowser,
  typedProofRequiredPaths,
} from "./final-receipts.mjs";

const gateId = z.string().regex(/^PRO-(?:0[1-9]|1[0-9]|2[0-5])$/u);
const tuple = z.strictObject({
  id: z
    .string()
    .max(128)
    .regex(/^PRO-(?:0[1-9]|1[0-9]|2[0-5])\/[a-z0-9-]+$/u),
  stepId: z.string().min(1).max(128),
  producer: z.string().min(1).max(512),
  assertionId: z.string().min(1).max(512),
  proofKind: z.enum(["node-test", "typed-result"]),
});
const inventorySchema = z.strictObject({
  version: z.literal(1),
  gates: z
    .array(z.strictObject({ id: gateId, obligations: z.array(tuple).min(1).max(256) }))
    .length(25),
});
const assertion = z.strictObject({
  version: z.literal(1),
  event: z.literal("test:pass"),
  file: z.string().min(1).max(512),
  name: z.string().min(1).max(512),
  status: z.literal("passed"),
  nesting: z.number().int().nonnegative(),
});

function requireProof(value, code) {
  if (!value) {
    throw new Error(code);
  }
}

/** Inventory is data only; no source text or arbitrary assertion expression is evaluated. */
export function validateObligationInventory(raw, source, steps) {
  const inventory = inventorySchema.parse(raw);
  const gates = new Set();
  const ids = new Set();
  for (const gate of inventory.gates) {
    requireProof(!gates.has(gate.id), "GATE_INVENTORY_DUPLICATE_GATE");
    gates.add(gate.id);
    for (const item of gate.obligations) {
      requireProof(
        item.id.startsWith(gate.id + "/") &&
          !ids.has(item.id) &&
          ids.size < 2048 &&
          Object.hasOwn(source.files, item.producer) &&
          steps.has(item.stepId),
        "GATE_INVENTORY_UNBOUND_OBLIGATION",
      );
      ids.add(item.id);
    }
  }
  return inventory;
}

export function matchAssertionRecords(records, obligations, source) {
  const found = new Set();
  for (const raw of records) {
    const value = assertion.parse(raw);
    requireProof(Object.hasOwn(source.files, value.file), "GATE_ASSERTION_FOREIGN_PRODUCER");
    const key = JSON.stringify([value.file, value.name]);
    requireProof(!found.has(key), "GATE_ASSERTION_DUPLICATE");
    found.add(key);
  }
  requireProof(records.length > 0, "GATE_ASSERTION_EMPTY");
  for (const item of obligations) {
    requireProof(
      found.has(JSON.stringify([item.producer, item.assertionId])),
      "GATE_ASSERTION_MISSING",
    );
  }
}

/** Coverage is provisional until the final collector independently revalidates every raw proof. */
export async function prepareGateCoverage(directory, outcome, source) {
  const reader = new EvidenceReader();
  await inspectPipelineBrowser(reader, outcome);
  const target = (await reader.path(directory)).path;
  const steps = new Map(outcome.steps.map((step) => [step.id, step]));
  requireProof(
    outcome.profile === "release" &&
      outcome.sourceSha256 === source.sha256 &&
      outcome.steps.every((step) => step.exitCode === 0) &&
      outcome.imageArtifact &&
      outcome.packageArtifact,
    "GATE_COVERAGE_PREREQUISITES",
  );
  const inventoryPath = "ops/ci/gate-obligations.json";
  const inventoryEvidencePath = join(target, "gate-obligations.json");
  const inventoryBytes = await reader.bytes(join(target, "source", inventoryPath), 1024 * 1024);
  const inventorySource = reader.entries.get(join(target, "source", inventoryPath));
  requireProof(
    inventorySource.sha256 === source.files[inventoryPath],
    "GATE_INVENTORY_SOURCE_DRIFT",
  );
  const inventory = validateObligationInventory(
    await reader.json(join(target, "source", inventoryPath)),
    source,
    steps,
  );
  const nativeRuns = new Map();
  const nodeReports = new Map();
  async function native(stepId) {
    if (nativeRuns.has(stepId)) {
      return nativeRuns.get(stepId);
    }
    const step = steps.get(stepId);
    requireProof(step && /^(?:native|release)-/u.test(stepId), "GATE_NATIVE_STEP");
    const suite = step.args.at(-1);
    const log = await reader.text(join(target, `${stepId}.log`));
    const matches = [
      ...log.matchAll(/^\[pqe\] ([a-z0-9-]+) passed; evidence: ([^\r\n]+)$/gmu),
    ].filter((match) => match[1] === suite);
    requireProof(matches.length === 1, "GATE_NATIVE_EVIDENCE_LINK");
    const selected = (await reader.path(matches[0][2])).path;
    const manifest = await reader.json(join(selected, "manifest.json"));
    const result = await reader.json(join(selected, "outcome.json"));
    requireProof(
      manifest.suite === suite &&
        manifest.runId === result.runId &&
        manifest.environment?.qualificationSet === activeQualification.qualificationSet &&
        result.passed === true &&
        result.exitCode === 0 &&
        Array.isArray(result.sourceDrift) &&
        result.sourceDrift.length === 0,
      "GATE_NATIVE_OUTCOME",
    );
    if (requiresReferenceBrowser(suite)) {
      validateBrowserVerificationPair(
        manifest.referenceBrowser,
        result.referenceBrowser,
        manifest.runId,
      );
    }
    const value = { directory: selected, manifest, result };
    nativeRuns.set(stepId, value);
    return value;
  }
  async function nodeReport(stepId) {
    if (nodeReports.has(stepId)) {
      return nodeReports.get(stepId);
    }
    const path = /^(?:native|release)-/u.test(stepId)
      ? join((await native(stepId)).directory, "assertions.jsonl")
      : join(target, `${stepId}-assertions.jsonl`);
    const records = [];
    await reader.jsonl(path, (record) => {
      requireProof(records.length < 32768, "GATE_ASSERTION_COUNT");
      records.push(record);
    });
    const value = { path, records };
    nodeReports.set(stepId, value);
    return value;
  }
  const reviewPaths = {
    "review/bounded-attribution": releaseReviewPaths.baseReview,
    "review/independent-security": releaseReviewPaths.security,
  };
  const proofContext = {
    directory: target,
    nativeRuns,
    reviewPaths: {
      security: reviewPaths["review/independent-security"],
      base: reviewPaths["review/bounded-attribution"],
    },
    reviews: {},
  };
  async function typedPaths(item) {
    if (item.assertionId === "artifact/private-package") {
      const manifest = await reader.json(join(target, "package-manifest.json"));
      requireProof(
        manifest.private === true && manifest.sha256 === outcome.packageSha256,
        "GATE_PACKAGE_RESULT",
      );
      return typedProofRequiredPaths(item.assertionId, proofContext);
    }
    if (item.assertionId === "artifact/production-images") {
      const images = await reader.json(join(target, "image-manifest.json"), 4 * 1024 * 1024);
      requireProof(
        images.passed === true &&
          images.executed === true &&
          images.packageSha256 === outcome.packageSha256,
        "GATE_IMAGE_RESULT",
      );
      return typedProofRequiredPaths(item.assertionId, proofContext);
    }
    if (Object.hasOwn(reviewPaths, item.assertionId)) {
      const path = reviewPaths[item.assertionId];
      const kind =
        item.assertionId === "review/independent-security"
          ? "independent-security"
          : "explicit-base-attribution-review";
      const review = await inspectReviewReceipt(reader, path, kind, outcome);
      proofContext.reviews[
        item.assertionId === "review/independent-security" ? "security" : "base"
      ] = review;
      return typedProofRequiredPaths(item.assertionId, proofContext);
    }
    if (item.assertionId === "artifact/reference-fencing") {
      const run = await native("release-image-conformance");
      const paths = [];
      for (const profile of ["pg17", "pg18"]) {
        const path = join(run.directory, `${profile}-image-conformance.json`);
        const records = await reader.json(path);
        requireProof(
          Array.isArray(records) &&
            records.some(
              (value) =>
                value.productionRoleImagesBoundToReceipts === true &&
                value.packageSha256 === outcome.packageSha256 &&
                value.receipts?.length === 5,
            ),
          "GATE_IMAGE_FENCING_RESULT",
        );
        paths.push(path);
      }
      return typedProofRequiredPaths(item.assertionId, proofContext);
    }
    if (item.assertionId === "operations/offline-observability") {
      const logPath = join(target, "offline-observability.log");
      const log = await reader.text(logPath);
      const matches = [
        ...log.matchAll(/^\[pqe\] offline observability passed; evidence: ([^\r\n]+)$/gmu),
      ];
      requireProof(matches.length === 1, "GATE_OBSERVABILITY_LINK");
      const path = join((await reader.path(matches[0][1])).path, "outcome.json");
      const result = await reader.json(path);
      requireProof(
        result.passed === true &&
          result.cleanupConfirmed === true &&
          result.steps?.length === 4 &&
          result.steps.every((step) => step.passed === true),
        "GATE_OBSERVABILITY_RESULT",
      );
      proofContext.observabilityDirectory = (await reader.path(matches[0][1])).path;
      return typedProofRequiredPaths(item.assertionId, proofContext);
    }
    const performance = /^performance\/(comparison|soak)-(pg17|pg18)$/u.exec(item.assertionId);
    requireProof(performance, "GATE_TYPED_RESULT_NOT_ALLOWLISTED");
    const modes = performance[1] === "comparison" ? ["comparison", "stress", "skew"] : ["soak"];
    const paths = [];
    for (const mode of modes) {
      const run = await native(`release-performance-${performance[2]}-${mode}`);
      const result = await reader.json(join(run.directory, "performance-result.json"));
      requireProof(
        result.status === "passed" &&
          result.profile === performance[2] &&
          result.mode === mode &&
          result.failure === null &&
          Array.isArray(result.violations) &&
          result.violations.length === 0,
        "GATE_PERFORMANCE_RESULT",
      );
      paths.push(
        ...[
          "manifest.json",
          "outcome.json",
          "performance-frozen.json",
          "performance-result.json",
          "performance.jsonl",
        ].map((name) => join(run.directory, name)),
      );
    }
    return typedProofRequiredPaths(item.assertionId, proofContext);
  }
  async function reference(path) {
    if (!reader.entries.has(path)) {
      await reader.file(path, 1024 ** 3, async (chunks) => {
        for await (const chunk of chunks) {
          requireProof(chunk.length > 0, "GATE_EVIDENCE_EMPTY_CHUNK");
        }
      });
    }
    return reader.entries.get(path);
  }
  const gates = [];
  for (const gate of inventory.gates) {
    const obligations = [];
    for (const item of gate.obligations) {
      let paths;
      if (item.proofKind === "node-test") {
        const report = await nodeReport(item.stepId);
        matchAssertionRecords(report.records, [item], source);
        paths = [report.path];
      } else {
        paths = await typedPaths(item);
      }
      const unique = [...new Set(paths)];
      requireProof(unique.length > 0 && unique.length <= 64, "GATE_EVIDENCE_COUNT");
      obligations.push({
        ...item,
        status: "passed",
        evidence: await Promise.all(unique.map(reference)),
      });
    }
    gates.push({ id: gate.id, obligations });
  }
  const coverage = {
    version: 1,
    verificationRunId: outcome.runId,
    sourceSha256: outcome.sourceSha256,
    packageSha256: outcome.packageSha256,
    imageManifestSha256: outcome.imageArtifact.manifestSha256,
    gates,
  };
  async function writeExclusive(path, bytes) {
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await reference(path);
  }
  await writeExclusive(inventoryEvidencePath, inventoryBytes);
  const coveragePath = join(target, "gate-coverage.json");
  await writeExclusive(coveragePath, JSON.stringify(coverage, null, 2) + "\n");
  return {
    inventoryPath,
    inventoryEvidencePath,
    inventorySha256: reader.entries.get(inventoryEvidencePath).sha256,
    coveragePath,
    coverageSha256: reader.entries.get(coveragePath).sha256,
  };
}
