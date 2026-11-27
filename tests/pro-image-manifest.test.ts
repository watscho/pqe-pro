import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  validateProductionImageManifest,
  verifyRecordedArtifact,
} from "./pro/runtime-artifacts.ts";
import { referenceNodeImage } from "./pro/artifact-fixture.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const image = (value: string) => `sha256:${hash(value)}`;

function fixture() {
  const buildProfile = {
    network: "none",
    pull: false,
    sourceDateEpoch: 0,
    automaticProvenance: false,
    automaticSbom: false,
    exporter:
      "type=image,push=false,rewrite-timestamp=true,compression=gzip,compression-level=6,force-compression=true,oci-mediatypes=true,unpack=false",
    directoryMode: 0o755,
    fileMode: 0o644,
    rebuild: "fresh-context-no-cache-after-primary-completion-second",
    evidence: "separate-content-hashed-manifest-and-cyclonedx",
  };
  const packageSha256 = hash("synthetic private package");
  const baseInventorySha256 = hash("synthetic base inventory");
  const noticeManifestSha256 = hash("synthetic attribution manifest");
  const base = `node@${referenceNodeImage}`;
  return {
    version: 1,
    runId: "00000000-0000-4000-8000-000000000001",
    packageSha256,
    base,
    expectedBaseImageId: referenceNodeImage,
    executed: true,
    scope: "Synthetic producer/consumer metadata only",
    rcCertified: false,
    publication: "not performed",
    dockerDaemonId: "synthetic-local-daemon",
    baseInventorySha256,
    baseAttribution: {
      version: 1,
      manifestSha256: noticeManifestSha256,
      inventorySha256: baseInventorySha256,
      payloadFiles: 1,
      payloadBytes: 12,
      totalBytes: 24,
      representation: "reviewed-aggregate-with-explicit-upstream-omissions",
      legalAssurance: false,
    },
    buildProfile,
    buildEnvironment: {
      builder: "desktop-linux",
      driver: "docker",
      endpoint: "desktop-linux",
      buildkit: "v0.25.2",
    },
    passed: true,
    nonInputMetadata: [".DS_Store"],
    images: (["worker", "control", "provider"] as const).map((role) => {
      const entrypoint = `dist/reference${role === "worker" ? "" : `-${role}`}/main.js`;
      const contextHashes = {
        [entrypoint]: hash(`compiled ${role}`),
        "runtime/third-party-notices/base/integration-manifest.json": noticeManifestSha256,
        [`runtime/third-party-notices/base/payload/${hash("notice")}.txt`]: hash("notice"),
      };
      const configId = image(`config ${role}`);
      const imageId = image(`manifest ${role}`);
      const entries: Record<string, [number, number]> = { ".": [0o755, 0] };
      for (const path of Object.keys(contextHashes)) {
        entries[path] = [0o644, 0];
        const parts = path.split("/");
        while (parts.length > 1) {
          parts.pop();
          entries[parts.join("/")] = [0o755, 0];
        }
      }
      const contextMetadata = Object.fromEntries(
        Object.entries(entries).sort(([left], [right]) => left.localeCompare(right)),
      );
      return {
        role,
        entrypoint,
        preparedHashes: contextHashes,
        contextHashes,
        contextMetadata,
        artifactHash: hash(
          JSON.stringify({
            role,
            packageSha256,
            base,
            buildProfile,
            contextHashes,
            contextMetadata,
          }),
        ),
        imageId,
        configId,
        independentRebuildImageId: imageId,
        independentRebuildConfigId: configId,
        reproducibility: {
          primaryContext: role,
          rebuildContext: `${role}-rebuild-context`,
          primaryStartedAt: "2026-10-27T00:00:00.000Z",
          primaryCompletedAt: "2026-10-27T00:00:00.500Z",
          rebuildStartedAt: "2026-10-27T00:00:01.000Z",
          distinctContext: true,
          distinctCompletionSecond: true,
          contextHashesEqual: true,
          contextMetadataEqual: true,
          rebuildContextHashes: { ...contextHashes },
          rebuildContextMetadata: structuredClone(contextMetadata),
          noCache: true,
          rebuildCompletedAt: "2026-10-27T00:00:01.500Z",
        },
        tag: `pqe-private-${role}:synthetic`,
        architecture: "arm64",
        rootFsDiffIds: [image("base layer")],
        invalidConfigurationExit: 2,
        nativeSourceQualification: "not executed",
        runtimeContents: {
          root: "/opt/pqe",
          files: 3,
          directories: 1,
          metadataFiles: 0,
          projectSourcesAbsent: true,
          projectTestsAbsent: true,
          noticeFiles: 2,
          noticeBytes: 24,
          baseAttributionManifestSha256: noticeManifestSha256,
        },
      };
    }),
  };
}

void test("production manifest accepts explicit inventory/build metadata and rejects unknown fields and changed recipe identities", () => {
  const valid = fixture();
  assert.equal(validateProductionImageManifest(valid).images.length, 3);
  assert.throws(() => validateProductionImageManifest({ ...valid, unreviewedField: true }));
  assert.throws(() =>
    validateProductionImageManifest({ ...valid, baseInventorySha256: "invalid" }),
  );
  for (const change of [
    { inventorySha256: hash("foreign inventory") },
    { manifestSha256: hash("foreign notices") },
    { payloadFiles: 2 },
    { totalBytes: 25 },
    { legalAssurance: true },
  ]) {
    assert.throws(() =>
      validateProductionImageManifest({
        ...valid,
        baseAttribution: { ...valid.baseAttribution, ...change },
      }),
    );
  }
  assert.throws(() =>
    validateProductionImageManifest({ ...valid, packageSha256: hash("foreign package") }),
  );
  assert.throws(() =>
    validateProductionImageManifest({
      ...valid,
      buildProfile: { ...valid.buildProfile, pull: true },
    }),
  );
  assert.throws(() =>
    validateProductionImageManifest({
      ...valid,
      buildEnvironment: { ...valid.buildEnvironment, endpoint: "foreign-builder" },
    }),
  );
});

void test("reproducible image profile rejects historical exporters and missing fresh-context proof", () => {
  const valid = fixture();
  for (const change of [
    { exporter: "type=image,push=false" },
    { exporter: valid.buildProfile.exporter.replace(",unpack=false", "") },
    { exporter: valid.buildProfile.exporter.replace("unpack=false", "unpack=true") },
    { exporter: valid.buildProfile.exporter.replace("compression-level=6", "compression-level=9") },
    { fileMode: 0o600 },
    { directoryMode: 0o700 },
    { rebuild: "same-context-immediate" },
  ]) {
    assert.throws(() =>
      validateProductionImageManifest({
        ...valid,
        buildProfile: { ...valid.buildProfile, ...change },
      }),
    );
  }
  const historical = structuredClone(valid);
  Reflect.deleteProperty(historical.buildProfile, "exporter");
  assert.throws(() => validateProductionImageManifest(historical));
  for (const key of ["contextMetadata", "reproducibility"]) {
    const changed = structuredClone(valid);
    const first = changed.images[0];
    assert.ok(first);
    Reflect.deleteProperty(first, key);
    assert.throws(() => validateProductionImageManifest(changed));
  }
});

void test("fresh-context proof independently rejects copied flags, same seconds and changed metadata or bytes", () => {
  const original = fixture();
  const first = original.images[0];
  assert.ok(first);
  for (const proof of [
    { distinctContext: false },
    { noCache: false },
    { primaryContext: "provider" },
    { rebuildContext: "provider-rebuild-context" },
    { primaryStartedAt: "2026-10-27T00:00:02.000Z" },
    { rebuildStartedAt: "2026-10-27T00:00:00.999Z" },
    { rebuildCompletedAt: "2026-10-27T00:00:00.000Z" },
    { rebuildContextHashes: { ...first.contextHashes, [first.entrypoint]: hash("foreign bytes") } },
    { rebuildContextMetadata: { ...first.contextMetadata, ".": [0o700, 0] } },
    { contextHashesEqual: false },
    { contextMetadataEqual: false },
  ]) {
    assert.throws(() =>
      validateProductionImageManifest({
        ...original,
        images: original.images.map((entry) =>
          entry.role === "worker"
            ? {
                ...entry,
                reproducibility: { ...entry.reproducibility, ...proof },
              }
            : entry,
        ),
      }),
    );
  }
  const metadataCases: Record<string, [number, number]>[] = [
    { ...first.contextMetadata, ".": [0o755, 1] },
    { ...first.contextMetadata, [first.entrypoint]: [0o755, 0] },
    { ...first.contextMetadata, "extra-file": [0o644, 0] },
    { ...first.contextMetadata, "../foreign": [0o755, 0] },
    Object.fromEntries(
      Object.entries(first.contextMetadata).filter(([path]) => path !== "runtime"),
    ),
  ];
  for (const metadata of metadataCases) {
    const changed = structuredClone(original);
    const selected = changed.images[0];
    assert.ok(selected);
    selected.contextMetadata = metadata;
    selected.reproducibility.rebuildContextMetadata = structuredClone(metadata);
    selected.artifactHash = hash(
      JSON.stringify({
        role: selected.role,
        packageSha256: changed.packageSha256,
        base: changed.base,
        buildProfile: changed.buildProfile,
        contextHashes: selected.contextHashes,
        contextMetadata: metadata,
      }),
    );
    assert.throws(
      () => validateProductionImageManifest(changed),
      "Self-consistent hashes cannot excuse invalid metadata",
    );
  }
});

void test("production manifest requires both full manifest and config rebuild identity for every unique role", () => {
  const valid = fixture();
  const first = valid.images[0];
  assert.ok(first);
  assert.throws(() =>
    validateProductionImageManifest({
      ...valid,
      images: valid.images.map((entry) =>
        entry.role === "worker"
          ? { ...entry, independentRebuildConfigId: image("foreign config") }
          : entry,
      ),
    }),
  );
  assert.throws(() =>
    validateProductionImageManifest({
      ...valid,
      images: valid.images.map((entry) =>
        entry.role === "worker"
          ? { ...entry, independentRebuildImageId: image("foreign manifest") }
          : entry,
      ),
    }),
  );
  assert.throws(() => validateProductionImageManifest({ ...valid, images: [first, first, first] }));
});

void test("inventory and SBOM checksum binding rejects changed bytes, substituted hashes and duplicate receipt paths", () => {
  const bytes = Buffer.from("Recorded inventory bytes");
  const expected = hash(bytes.toString("utf8"));
  const entry = `${expected}  base-os-notices.json`;
  verifyRecordedArtifact("base-os-notices.json", bytes, expected, [entry]);
  assert.throws(() =>
    verifyRecordedArtifact("base-os-notices.json", Buffer.from("Changed bytes"), expected, [entry]),
  );
  assert.throws(() =>
    verifyRecordedArtifact("base-os-notices.json", bytes, expected, [
      `${hash("substituted")}  base-os-notices.json`,
    ]),
  );
  assert.throws(() =>
    verifyRecordedArtifact("base-os-notices.json", bytes, expected, [entry, entry]),
  );
});
