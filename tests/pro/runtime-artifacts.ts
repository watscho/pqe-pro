import {
  m5QualificationSet,
  m5DockerTarget,
  parseReferenceDockerHost,
} from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { parseBoundedJson } from "../../src/shared/application/bounded-json.ts";
import { compiledArtifactHash, referenceNodeImage } from "./artifact-fixture.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const imageId = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const hashes = z.record(z.string().min(1).max(512), digest);
const contextMetadata = z.record(
  z.string().min(1).max(512),
  z.tuple([z.union([z.literal(0o644), z.literal(0o755)]), z.literal(0)]),
);
const timestamp = z.iso.datetime({ precision: 3 });
const imageSchema = z.strictObject({
  role: z.enum(["worker", "control", "provider"]),
  entrypoint: z.string(),
  preparedHashes: hashes,
  contextHashes: hashes,
  contextMetadata,
  artifactHash: digest,
  imageId,
  configId: imageId,
  independentRebuildImageId: imageId,
  independentRebuildConfigId: imageId,
  reproducibility: z.strictObject({
    primaryContext: z.enum(["worker", "control", "provider"]),
    rebuildContext: z.enum([
      "worker-rebuild-context",
      "control-rebuild-context",
      "provider-rebuild-context",
    ]),
    primaryStartedAt: timestamp,
    primaryCompletedAt: timestamp,
    rebuildStartedAt: timestamp,
    distinctContext: z.literal(true),
    distinctCompletionSecond: z.literal(true),
    contextHashesEqual: z.literal(true),
    contextMetadataEqual: z.literal(true),
    rebuildContextHashes: hashes,
    rebuildContextMetadata: contextMetadata,
    noCache: z.literal(true),
    rebuildCompletedAt: timestamp,
  }),
  tag: z.string(),
  architecture: z.literal("arm64"),
  rootFsDiffIds: z.array(imageId).min(1).max(32),
  invalidConfigurationExit: z.literal(2),
  nativeSourceQualification: z.string().max(256),
  runtimeContents: z.strictObject({
    root: z.literal("/opt/pqe"),
    files: z.number().int().min(1).max(32768),
    directories: z.number().int().min(1).max(8192),
    metadataFiles: z.literal(0),
    projectSourcesAbsent: z.literal(true),
    projectTestsAbsent: z.literal(true),
    noticeFiles: z.number().int().min(2).max(513),
    noticeBytes: z
      .number()
      .int()
      .positive()
      .max(9 * 1024 * 1024),
    baseAttributionManifestSha256: digest,
  }),
});
const manifestSchema = z.strictObject({
  version: z.literal(1),
  runId: z.uuid(),
  packageSha256: digest,
  base: z.string().regex(/^node(?::[a-zA-Z0-9_.-]+)?@sha256:[a-f0-9]{64}$/u),
  expectedBaseImageId: z.literal(referenceNodeImage),
  executed: z.literal(true),
  scope: z.string().max(1024),
  rcCertified: z.literal(false),
  publication: z.literal("not performed"),
  images: z.array(imageSchema).length(3),
  dockerDaemonId: z.string().min(1).max(128),
  referenceHost: z
    .strictObject({
      endpoint: z.string().min(1).max(512),
      ID: z.string().min(1).max(128),
      Name: z.string().min(1).max(128),
      OperatingSystem: z.string().min(1).max(128),
      Architecture: z.string().min(1).max(32),
      NCPU: z.number().int().positive(),
      MemTotal: z.number().int().positive(),
      ServerVersion: z.string().min(1).max(64),
      DockerRootDir: z.string().min(1).max(256),
      Driver: z.string().min(1).max(64),
    })
    .optional(),
  baseInventorySha256: digest,
  baseAttribution: z.strictObject({
    version: z.literal(1),
    manifestSha256: digest,
    inventorySha256: digest,
    payloadFiles: z.number().int().positive().max(512),
    payloadBytes: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 * 1024),
    totalBytes: z
      .number()
      .int()
      .positive()
      .max(9 * 1024 * 1024),
    representation: z.literal("reviewed-aggregate-with-explicit-upstream-omissions"),
    legalAssurance: z.literal(false),
  }),
  buildEnvironment: z
    .strictObject({
      builder: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/u),
      driver: z.literal("docker"),
      endpoint: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/u),
      buildkit: z.string().regex(/^[a-zA-Z0-9._+-]{1,64}$/u),
    })
    .refine((environment) => environment.builder === environment.endpoint),
  buildProfile: z.strictObject({
    network: z.literal("none"),
    pull: z.literal(false),
    sourceDateEpoch: z.literal(0),
    automaticProvenance: z.literal(false),
    automaticSbom: z.literal(false),
    exporter: z.literal(
      "type=image,push=false,rewrite-timestamp=true,compression=gzip,compression-level=6,force-compression=true,oci-mediatypes=true,unpack=false",
    ),
    directoryMode: z.literal(0o755),
    fileMode: z.literal(0o644),
    rebuild: z.literal("fresh-context-no-cache-after-primary-completion-second"),
    evidence: z.literal("separate-content-hashed-manifest-and-cyclonedx"),
  }),
  passed: z.literal(true),
  nonInputMetadata: z.tuple([z.literal(".DS_Store")]),
});

function verifyContextMetadata(
  contents: Readonly<Record<string, string>>,
  metadata: Readonly<Record<string, readonly [number, number]>>,
): void {
  assert.deepEqual(metadata["."], [0o755, 0]);
  for (const [path, [mode, mtime]] of Object.entries(metadata)) {
    assert.equal(mtime, 0);
    if (path !== ".") {
      assert.ok(
        !path.includes("\\") && !path.split("/").some((part) => ["", ".", ".."].includes(part)),
      );
    }
    assert.equal(mode, Object.hasOwn(contents, path) ? 0o644 : 0o755);
  }
  for (const path of Object.keys(contents)) {
    assert.deepEqual(metadata[path], [0o644, 0]);
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      assert.deepEqual(metadata[parts.join("/")], [0o755, 0]);
    }
  }
}

export function validateProductionImageManifest(raw: unknown) {
  const manifest = manifestSchema.parse(raw);
  if (manifest.referenceHost !== undefined) {
    assert.equal(
      manifest.referenceHost.ID,
      manifest.dockerDaemonId,
      "IMAGE_REFERENCE_DAEMON_BINDING",
    );
    parseReferenceDockerHost(manifest.referenceHost.endpoint, manifest.referenceHost, {
      PQE_PRO_QUALIFICATION_SET:
        manifest.dockerDaemonId === m5DockerTarget.runtimeId ? m5QualificationSet : "component",
    });
  }
  assert.equal(new Set(manifest.images.map((image) => image.role)).size, 3);
  assert.equal(new Set(manifest.images.map((image) => image.imageId)).size, 3);
  assert.equal(new Set(manifest.images.map((image) => image.artifactHash)).size, 3);
  assert.equal(manifest.baseAttribution.inventorySha256, manifest.baseInventorySha256);
  assert.ok(manifest.baseAttribution.totalBytes > manifest.baseAttribution.payloadBytes);
  for (const image of manifest.images) {
    assert.equal(image.independentRebuildImageId, image.imageId);
    assert.equal(image.independentRebuildConfigId, image.configId);
    const proof = image.reproducibility;
    assert.equal(proof.primaryContext, image.role);
    assert.equal(proof.rebuildContext, `${image.role}-rebuild-context`);
    assert.notEqual(proof.primaryContext, proof.rebuildContext);
    assert.ok(Date.parse(proof.primaryStartedAt) <= Date.parse(proof.primaryCompletedAt));
    assert.ok(
      Math.floor(Date.parse(proof.rebuildStartedAt) / 1000) >
        Math.floor(Date.parse(proof.primaryCompletedAt) / 1000),
    );
    assert.ok(Date.parse(proof.rebuildStartedAt) <= Date.parse(proof.rebuildCompletedAt));
    assert.deepEqual(proof.rebuildContextHashes, image.contextHashes);
    assert.deepEqual(proof.rebuildContextMetadata, image.contextMetadata);
    verifyContextMetadata(image.contextHashes, image.contextMetadata);
    verifyContextMetadata(proof.rebuildContextHashes, proof.rebuildContextMetadata);
    assert.equal(image.runtimeContents.noticeFiles, manifest.baseAttribution.payloadFiles + 1);
    assert.equal(image.runtimeContents.noticeBytes, manifest.baseAttribution.totalBytes);
    assert.ok(image.runtimeContents.files >= image.runtimeContents.noticeFiles);
    assert.equal(
      image.runtimeContents.baseAttributionManifestSha256,
      manifest.baseAttribution.manifestSha256,
    );
    assert.equal(
      image.contextHashes["runtime/third-party-notices/base/integration-manifest.json"],
      manifest.baseAttribution.manifestSha256,
    );
    assert.equal(
      image.artifactHash,
      createHash("sha256")
        .update(
          JSON.stringify({
            role: image.role,
            packageSha256: manifest.packageSha256,
            base: manifest.base,
            buildProfile: manifest.buildProfile,
            contextHashes: image.contextHashes,
            contextMetadata: image.contextMetadata,
          }),
        )
        .digest("hex"),
      "Each role identity binds the exact package/base/profile/context",
    );
  }
  return manifest;
}

async function artifactBytes(path: string, maximum: number): Promise<Buffer> {
  assert.equal(await realpath(path), path, "Artifact files must not traverse symlinks");
  const before = await lstat(path);
  assert.ok(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= maximum);
  const bytes = await readFile(path);
  const after = await lstat(path);
  assert.equal(bytes.byteLength, before.size);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  // The change time is not compared: on the reference host it moves without any write by this project.
  assert.equal(after.mode, before.mode);
  assert.equal(after.nlink, before.nlink);
  return bytes;
}

export function verifyRecordedArtifact(
  name: string,
  bytes: Uint8Array,
  expected: string,
  checksums: readonly string[],
): void {
  assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,127}$/u);
  assert.match(expected, /^[a-f0-9]{64}$/u);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected);
  assert.equal(
    checksums.filter((line) => line.endsWith(`  ${name}`)).length,
    1,
    "A selected artifact must have exactly one recorded checksum",
  );
  assert.ok(
    checksums.includes(`${expected}  ${name}`),
    "Artifact bytes must match their recorded checksum",
  );
}

export interface RuntimeArtifact {
  readonly image: string;
  readonly artifactHash: string;
  readonly production: boolean;
}
export interface RuntimeArtifacts {
  readonly worker: RuntimeArtifact;
  readonly control: RuntimeArtifact;
  readonly provider: RuntimeArtifact;
  readonly production: boolean;
  readonly packageSha256: string | null;
}

/** Only an explicitly selected, locally built private image manifest can replace component mounts. */
export async function runtimeArtifacts(
  selected = process.env.PQE_PRO_IMAGE_MANIFEST,
): Promise<RuntimeArtifacts> {
  if (!selected) {
    const component = Object.freeze({
      image: referenceNodeImage,
      artifactHash: await compiledArtifactHash(),
      production: false,
    });
    return Object.freeze({
      worker: component,
      control: component,
      provider: component,
      production: false,
      packageSha256: null,
    });
  }
  const path = resolve(selected);
  const directory = dirname(path);
  const runId = z.uuid().parse(directory.slice(directory.lastIndexOf("/") + 1));
  assert.equal(directory, resolve("artifacts/images", runId));
  assert.equal(path, join(directory, "manifest.json"));
  assert.equal(await realpath(path), path, "An image selection must not traverse a symlink");
  const bytes = await artifactBytes(path, 4 * 1024 * 1024);
  const manifest = validateProductionImageManifest(
    parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      maxDepth: 8,
      maxKeys: 32768,
      maxArrayItems: 200,
    }),
  );
  assert.equal(manifest.runId, runId);
  if (process.env.PQE_PRO_QUALIFICATION_SET === m5QualificationSet) {
    assert.equal(manifest.dockerDaemonId, m5DockerTarget.runtimeId, "M5_IMAGE_BUILD_DAEMON");
    assert.ok(manifest.referenceHost, "M5_IMAGE_REFERENCE_HOST_REQUIRED");
    parseReferenceDockerHost(manifest.referenceHost.endpoint, manifest.referenceHost);
  }
  const checksums = (await artifactBytes(join(directory, "SHA256SUMS"), 4 * 1024 * 1024))
    .toString("utf8")
    .split("\n");
  verifyRecordedArtifact(
    "manifest.json",
    bytes,
    createHash("sha256").update(bytes).digest("hex"),
    checksums,
  );
  const inventory = await artifactBytes(join(directory, "base-os-notices.json"), 32 * 1024 * 1024);
  verifyRecordedArtifact(
    "base-os-notices.json",
    inventory,
    manifest.baseInventorySha256,
    checksums,
  );
  const attribution = await artifactBytes(join(directory, "base-attribution.json"), 1024 * 1024);
  verifyRecordedArtifact(
    "base-attribution.json",
    attribution,
    manifest.baseAttribution.manifestSha256,
    checksums,
  );
  for (const image of manifest.images) {
    const sbom = await artifactBytes(
      join(directory, `${image.role}.sbom.cdx.json`),
      32 * 1024 * 1024,
    );
    verifyRecordedArtifact(
      `${image.role}.sbom.cdx.json`,
      sbom,
      createHash("sha256").update(sbom).digest("hex"),
      checksums,
    );
  }
  const selectedPackage = z
    .strictObject({
      directory: z.string(),
      path: z.string(),
      sha256: digest,
    })
    .parse(JSON.parse(await readFile(".runtime/latest-package.json", "utf8")));
  const packageDirectory = resolve(selectedPackage.directory);
  assert.ok(packageDirectory.startsWith(resolve("artifacts/distribution") + "/"));
  assert.equal(await realpath(packageDirectory), packageDirectory);
  const packaged = z
    .object({ private: z.literal(true), sha256: digest, compiledHashes: hashes })
    .parse(JSON.parse(await readFile(join(packageDirectory, "manifest.json"), "utf8")));
  assert.equal(packaged.sha256, selectedPackage.sha256);
  assert.equal(
    packaged.sha256,
    manifest.packageSha256,
    "Images must use the current private package",
  );
  for (const [compiledPath, hash] of Object.entries(packaged.compiledHashes)) {
    assert.match(compiledPath, /^dist\/[a-zA-Z0-9/_.-]+\.(?:js|d\.ts)$/u);
    assert.equal(
      createHash("sha256")
        .update(await readFile(compiledPath))
        .digest("hex"),
      hash,
      "Every packaged module must match the current compiled candidate",
    );
  }
  const role = (name: "worker" | "control" | "provider"): RuntimeArtifact => {
    const image = manifest.images.find((entry) => entry.role === name);
    assert.ok(image);
    assert.equal(image.independentRebuildImageId, image.imageId);
    assert.equal(image.entrypoint, `dist/reference${name === "worker" ? "" : `-${name}`}/main.js`);
    return Object.freeze({
      image: image.imageId,
      artifactHash: image.artifactHash,
      production: true,
    });
  };
  return Object.freeze({
    worker: role("worker"),
    control: role("control"),
    provider: role("provider"),
    production: true,
    packageSha256: manifest.packageSha256,
  });
}

/** Historical eligibility uses the verified current worker artifact, never the image named by a receipt. */
export async function latestProductionWorkerArtifact(): Promise<RuntimeArtifact | undefined> {
  let bytes: Buffer;

  try {
    bytes = await artifactBytes(resolve(".runtime/latest-images.json"), 4096);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
      return undefined;
    }

    throw error;
  }

  const selected = z
    .strictObject({ directory: z.string(), manifest: z.string(), packageSha256: digest })
    .parse(
      parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
        maxDepth: 2,
        maxKeys: 3,
        maxArrayItems: 1,
      }),
    );
  assert.equal(resolve(selected.manifest), join(resolve(selected.directory), "manifest.json"));

  const artifacts = await runtimeArtifacts(selected.manifest);
  assert.equal(artifacts.production, true);
  assert.equal(artifacts.packageSha256, selected.packageSha256);

  return artifacts.worker;
}
