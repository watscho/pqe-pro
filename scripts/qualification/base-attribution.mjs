import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const baseAttributionPins = Object.freeze({
  manifestSha256: "145e8b7ec621b2959634be3758435587a6d5e57532381815724e0f2b30a9c565",
  inventorySha256: "4623eceec6c4ca6369f7b50b60587eb3f4385bbad8c696c45f41a47787166a90",
  payloadFiles: 252,
  payloadBytes: 1034769,
  installedInstances: 146,
  osRecords: 88,
  bundleFiles: 10,
});
const bounds = Object.freeze({
  manifestBytes: 1048576,
  inventoryBytes: 8388608,
  payloadFiles: 512,
  fileBytes: 1048576,
  payloadBytes: 8388608,
});
const defaultDirectory = fileURLToPath(
  new URL("../../ops/containers/base-attribution/", import.meta.url),
);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const gitDigest = z.string().regex(/^[a-f0-9]{40}$/u);
const text = z.string().min(1).max(4096);
const payloadPath = z.string().regex(/^payload\/[a-f0-9]{64}\.txt$/u);
const integrity = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u);
const provenanceKeys = [
  "acknowledgedBy",
  "artifactCorrespondence",
  "bundleSha256",
  "canonicalInstalledPath",
  "component",
  "componentPath",
  "gitBlobSha",
  "gitHead",
  "installedBundle",
  "installedPath",
  "integrity",
  "inventorySha256",
  "line",
  "member",
  "memberIdentity",
  "previousEvidence",
  "previousEvidenceSha256",
  "registryMetadata",
  "role",
  "scope",
  "source",
  "sourceVersion",
  "characterOffset",
];
const provenance = z.strictObject(
  Object.fromEntries(
    provenanceKeys.map((key) => [
      key,
      z.union([text, z.number().int().nonnegative().max(16777216)]).optional(),
    ]),
  ),
);
const sourceKinds = z.enum([
  "existing-os-notice-verbatim",
  "existing-installed-package-notice-verbatim",
  "embedded-comment-candidate-verbatim-not-legal-classification",
  "publisher-declaration-or-acknowledgements-verbatim",
  "recovered-upstream-or-canonical-supplement-verbatim",
  "existing-node-aggregate-notice-verbatim",
  "source-lock-and-comment-corresponding-supplement-verbatim",
  "acknowledged-source-notice-verbatim",
]);
const manifestSchema = z.strictObject({
  version: z.literal(1),
  reviewDate: z.literal("2026-10-27"),
  scope: text,
  input: z.strictObject({ path: text, sha256: z.literal(baseAttributionPins.inventorySha256) }),
  limits: z.strictObject({
    maxFiles: z.literal(bounds.payloadFiles),
    maxFileBytes: z.literal(bounds.fileBytes),
    maxTotalBytes: z.literal(bounds.payloadBytes),
  }),
  payloadUsage: z.strictObject({
    files: z.literal(baseAttributionPins.payloadFiles),
    bytes: z.literal(baseAttributionPins.payloadBytes),
  }),
  files: z
    .array(
      z.strictObject({
        path: payloadPath,
        sha256: digest,
        bytes: z.number().int().positive().max(bounds.fileBytes),
        kinds: z.array(sourceKinds).min(1).max(8),
        provenance: z.array(provenance).min(1).max(64),
      }),
    )
    .length(baseAttributionPins.payloadFiles),
  osComponents: z
    .array(z.strictObject({ name: text, version: text, architecture: text, notice: payloadPath }))
    .length(baseAttributionPins.osRecords),
  installedComponents: z
    .array(
      z.strictObject({
        name: text,
        version: text,
        installedPath: text,
        manifestSha256: digest,
        declaredLicense: text.nullable(),
        declaredLicenses: z
          .array(z.strictObject({ type: text }))
          .max(8)
          .nullable(),
        notices: z.array(payloadPath).max(64),
        originalDisposition: text,
      }),
    )
    .length(baseAttributionPins.installedInstances),
  node: z.strictObject({
    version: z.literal("24.16.0"),
    aggregateNotice: payloadPath,
    observedComponents: z
      .array(
        z.strictObject({
          name: text,
          version: z.string().max(256),
          source: z.literal("process.versions"),
          disposition: text,
        }),
      )
      .max(128),
    unknownVersionsPreserved: z.literal(true),
  }),
  supplements: z.array(z.strictObject({ source: text, file: payloadPath })).max(16),
  publisherDeclarations: z
    .array(
      z.strictObject({
        name: z.enum(["@npmcli/agent", "v8-compile-cache"]),
        publishedVersion: text,
        gitHead: gitDigest,
        archiveSha256: digest,
        archiveIntegrity: integrity,
        files: z.array(payloadPath).length(2),
        standaloneNoticeMembers: z.array(z.never()).length(0),
        disposition: text,
      }),
    )
    .length(2),
  exactSourceProof: z.strictObject({
    sourcePackage: z.literal("v8-compile-cache@2.0.0"),
    archiveSha256: digest,
    sourceGitHead: gitDigest,
    installedPath: text,
    fileSha256: digest,
    byteIdenticalPublishedSource: z.literal(true),
    pinnedYarnLockClaim: text,
    pinnedYarnBuildScript: text,
    inferenceLimit: text,
  }),
  agentSourceMatches: z
    .array(
      z.strictObject({
        member: text,
        sha256: digest,
        upstream: text,
        rightsMarkerPresent: z.literal(false),
      }),
    )
    .length(6),
  aggregates: z
    .array(
      z.strictObject({
        name: z.enum(["yarn", "corepack"]),
        version: text,
        archiveUrl: text,
        archiveSha256: digest,
        archiveIntegrity: integrity,
        gitHead: gitDigest,
        members: z
          .array(
            z.strictObject({
              installedPath: text,
              bytes: z.number().int().positive().max(16777216),
              sha256: digest,
            }),
          )
          .min(1)
          .max(10),
        originalBundleRetentionRequired: z.literal(true),
        commentPayloads: z.array(payloadPath).max(168),
        aggregateDisposition: text,
        individualVendorVersionCompletenessClaimed: z.literal(false),
        completePerVendorRightsClearanceClaimed: z.literal(false),
        sourceLocksAreBuildContextOnly: z.literal(true),
        humanReviewPassed: z.literal(false),
      }),
    )
    .length(2),
  disposition: z.strictObject({ ATTR01: text, ATTR02: text }),
  technicalAcceptanceRecommendation: text,
  actualRemainingLimitations: z.array(text).length(3),
  humanLegalReviewPassed: z.literal(false),
  baseLicenseReviewPassed: z.literal(false),
});

function requireInvariant(condition, code) {
  if (!condition) {
    throw new Error("BASE_ATTRIBUTION_" + code);
  }
}

function boundedJsonTree(value, maximumStringBytes) {
  const pending = [{ value, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const item = pending.pop();
    count++;
    requireInvariant(count <= 100000 && item.depth <= 24, "STRUCTURE");
    const current = item.value;
    if (typeof current === "string") {
      requireInvariant(Buffer.byteLength(current) <= maximumStringBytes, "STRING_BOUND");
    } else if (current !== null && typeof current === "object") {
      const array = Array.isArray(current);
      requireInvariant(
        array ||
          Object.getPrototypeOf(current) === Object.prototype ||
          Object.getPrototypeOf(current) === null,
        "PLAIN_JSON",
      );
      const descriptors = Object.getOwnPropertyDescriptors(current);
      const keys = Reflect.ownKeys(descriptors);
      requireInvariant(keys.length <= 4097, "STRUCTURE");
      if (array) {
        requireInvariant(
          current.length <= 4096 && keys.length === current.length + 1,
          "ARRAY_STRUCTURE",
        );
      }
      for (const key of keys) {
        requireInvariant(typeof key === "string", "PLAIN_JSON");
        if (array && key === "length") {
          continue;
        }
        const descriptor = descriptors[key];
        requireInvariant(Object.hasOwn(descriptor, "value") && descriptor.enumerable, "PLAIN_JSON");
        pending.push({ value: descriptor.value, depth: item.depth + 1 });
      }
    } else {
      requireInvariant(
        current === null ||
          typeof current === "boolean" ||
          (typeof current === "number" && Number.isFinite(current)),
        "PLAIN_JSON",
      );
    }
  }
}

function unique(rows, key, code) {
  requireInvariant(Array.isArray(rows), code);
  const ids = new Set();
  for (const row of rows) {
    const id = key(row);
    requireInvariant(typeof id === "string" && !ids.has(id), code);
    ids.add(id);
  }
}

/** Pure model invariant witness; filesystem admission always enforces both immutable byte pins separately. */
export function assertBaseAttributionModel(value, inventory) {
  boundedJsonTree(value, 4096);
  boundedJsonTree(inventory, 1048576);
  const parsed = manifestSchema.safeParse(value);
  requireInvariant(parsed.success, "SCHEMA");
  const manifest = parsed.data;
  requireInvariant(
    inventory !== null && typeof inventory === "object" && !Array.isArray(inventory),
    "INVENTORY_MODEL",
  );
  unique(manifest.files, (file) => file.path, "DUPLICATE_PAYLOAD");
  unique(
    manifest.installedComponents,
    (component) => component.installedPath,
    "DUPLICATE_INSTANCE",
  );
  unique(
    manifest.osComponents,
    (component) => `${component.name}/${component.architecture}`,
    "DUPLICATE_OS",
  );
  unique(manifest.aggregates, (aggregate) => aggregate.name, "DUPLICATE_AGGREGATE");
  unique(
    manifest.publisherDeclarations,
    (declaration) => declaration.name,
    "DUPLICATE_DECLARATION",
  );
  const files = new Map(manifest.files.map((file) => [file.path, file]));
  let totalBytes = 0;
  for (const file of manifest.files) {
    requireInvariant(file.path === `payload/${file.sha256}.txt`, "PAYLOAD_IDENTITY");
    totalBytes += file.bytes;
  }
  requireInvariant(
    totalBytes === manifest.payloadUsage.bytes && totalBytes <= bounds.payloadBytes,
    "TOTAL_BYTES",
  );
  const reference = (path, expectedSha, expectedLength) => {
    const file = files.get(path);
    requireInvariant(
      file &&
        (expectedSha === undefined || file.sha256 === expectedSha) &&
        (expectedLength === undefined || file.bytes === expectedLength),
      "NOTICE_REFERENCE",
    );
  };
  requireInvariant(
    Array.isArray(inventory.packages) &&
      inventory.packages.length === baseAttributionPins.osRecords,
    "OS_PROFILE",
  );
  unique(
    inventory.packages,
    (component) => `${component.name}/${component.architecture}`,
    "INVENTORY_DUPLICATE_OS",
  );
  const os = new Map(
    inventory.packages.map((component) => [
      `${component.name}/${component.architecture}`,
      component,
    ]),
  );
  for (const component of manifest.osComponents) {
    const original = os.get(`${component.name}/${component.architecture}`);
    requireInvariant(
      original &&
        original.version === component.version &&
        original.noticeRecord &&
        digest.safeParse(original.noticeRecord.sha256).success &&
        Number.isSafeInteger(original.noticeRecord.bytes) &&
        original.noticeRecord.bytes > 0,
      "OS_PROFILE",
    );
    reference(component.notice, original.noticeRecord.sha256, original.noticeRecord.bytes);
  }
  const installed = inventory.embeddedPackageInventory?.packages;
  requireInvariant(
    Array.isArray(installed) && installed.length === baseAttributionPins.installedInstances,
    "INSTALLED_PROFILE",
  );
  unique(installed, (component) => component.path, "INVENTORY_DUPLICATE_INSTANCE");
  const instances = new Map(installed.map((component) => [component.path, component]));
  for (const component of manifest.installedComponents) {
    const original = instances.get(component.installedPath);
    requireInvariant(
      original &&
        original.name === component.name &&
        original.version === component.version &&
        original.manifest?.sha256 === component.manifestSha256 &&
        original.licenseDisposition === component.originalDisposition &&
        isDeepStrictEqual(original.declaredLicense, component.declaredLicense) &&
        isDeepStrictEqual(original.declaredLicenses, component.declaredLicenses),
      "INSTALLED_PROFILE",
    );
    requireInvariant(Array.isArray(original.notices), "INSTALLED_NOTICES");
    const notices = original.notices.filter((notice) => !/\.(?:js|ts)$/u.test(notice.path));
    requireInvariant(
      isDeepStrictEqual(
        component.notices,
        notices.map((notice) => `payload/${notice.sha256}.txt`),
      ),
      "INSTALLED_NOTICES",
    );
    for (const notice of notices) {
      reference(`payload/${notice.sha256}.txt`, notice.sha256, notice.bytes);
    }
  }
  requireInvariant(Array.isArray(inventory.bundledTools), "NODE_PROFILE");
  const node = inventory.bundledTools.find((tool) => tool.name === "node");
  requireInvariant(
    inventory.node === "v24.16.0" &&
      node?.version === manifest.node.version &&
      isDeepStrictEqual(node.components, manifest.node.observedComponents) &&
      node.noticeRecord &&
      digest.safeParse(node.noticeRecord.sha256).success &&
      Number.isSafeInteger(node.noticeRecord.bytes),
    "NODE_PROFILE",
  );
  reference(manifest.node.aggregateNotice, node.noticeRecord.sha256, node.noticeRecord.bytes);
  const sourceBundles = inventory.embeddedPackageInventory?.embeddedBundles;
  requireInvariant(
    Array.isArray(sourceBundles) && sourceBundles.length === baseAttributionPins.bundleFiles,
    "BUNDLE_PROFILE",
  );
  unique(sourceBundles, (bundle) => bundle.path, "INVENTORY_DUPLICATE_BUNDLE");
  const bundleMembers = manifest.aggregates.flatMap((aggregate) => aggregate.members);
  requireInvariant(bundleMembers.length === baseAttributionPins.bundleFiles, "BUNDLE_PROFILE");
  unique(bundleMembers, (bundle) => bundle.installedPath, "DUPLICATE_BUNDLE");
  const bundleIndex = new Map(sourceBundles.map((bundle) => [bundle.path, bundle]));
  for (const aggregate of manifest.aggregates) {
    const original = installed.find((component) => component.name === aggregate.name);
    requireInvariant(original?.version === aggregate.version, "AGGREGATE_VERSION");
    for (const member of aggregate.members) {
      const bundle = bundleIndex.get(member.installedPath);
      requireInvariant(
        bundle &&
          bundle.sha256 === member.sha256 &&
          bundle.bytes === member.bytes &&
          member.installedPath.startsWith(original.path + "/"),
        "BUNDLE_PROFILE",
      );
    }
    for (const path of aggregate.commentPayloads) {
      reference(path);
    }
  }
  const exactSource = bundleIndex.get(manifest.exactSourceProof.installedPath);
  requireInvariant(exactSource?.sha256 === manifest.exactSourceProof.fileSha256, "EXACT_SOURCE");
  for (const supplement of manifest.supplements) {
    reference(supplement.file);
  }
  for (const declaration of manifest.publisherDeclarations) {
    for (const path of declaration.files) {
      reference(path);
    }
  }
  return manifest;
}

// The change time is not compared: on the reference host it moves without any write by this project.
function sameStat(before, after) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mode === after.mode &&
    before.nlink === after.nlink &&
    before.mtimeNs === after.mtimeNs
  );
}

async function directoryEntries(path, maximum, observations) {
  const before = await fs.lstat(path, { bigint: true });
  requireInvariant(
    before.isDirectory() && !before.isSymbolicLink() && (await fs.realpath(path)) === path,
    "DIRECTORY_TYPE",
  );
  const directory = await fs.opendir(path, { bufferSize: 32 });
  const names = [];
  try {
    for (;;) {
      const entry = await directory.read();
      if (!entry) {
        break;
      }
      requireInvariant(names.length < maximum, "DIRECTORY_BOUND");
      names.push(entry.name);
    }
  } finally {
    await directory.close();
  }
  requireInvariant(sameStat(before, await fs.lstat(path, { bigint: true })), "DIRECTORY_CHANGED");
  observations.push({ path, information: before });
  return names.sort();
}

async function boundedFile(path, maximum, observations) {
  const before = await fs.lstat(path, { bigint: true });
  requireInvariant(
    before.isFile() &&
      before.nlink === 1n &&
      before.size > 0n &&
      before.size <= BigInt(maximum) &&
      (await fs.realpath(path)) === path,
    "FILE_TYPE_OR_SIZE",
  );
  const file = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    requireInvariant(sameStat(before, await file.stat({ bigint: true })), "FILE_CHANGED");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let count = 0;
    for (;;) {
      const part = await file.read(buffer, count, buffer.length - count, count);
      count += part.bytesRead;
      requireInvariant(count <= Number(before.size), "FILE_CHANGED");
      if (!part.bytesRead) {
        break;
      }
    }
    requireInvariant(
      count === Number(before.size) &&
        sameStat(before, await file.stat({ bigint: true })) &&
        sameStat(before, await fs.lstat(path, { bigint: true })),
      "FILE_CHANGED",
    );
    observations.push({ path, information: before });
    return buffer.subarray(0, count);
  } finally {
    await file.close();
  }
}

function parseJson(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (error) {
    throw new Error("BASE_ATTRIBUTION_JSON", { cause: error });
  }
}

function freezeMetadata(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      freezeMetadata(child);
    }
    Object.freeze(value);
  }
  return value;
}

/** Reviewed asset inspection only: this result does not attest any current base inventory. */
export async function readReviewedBaseAttributionFiles(directory) {
  const root = resolve(directory);
  const observations = [];
  const rootNames = await directoryEntries(root, 4, observations);
  requireInvariant(
    isDeepStrictEqual(rootNames, ["integration-manifest.json", "payload"]),
    "FILE_SET",
  );
  const manifestBytes = await boundedFile(
    join(root, "integration-manifest.json"),
    bounds.manifestBytes,
    observations,
  );
  requireInvariant(sha(manifestBytes) === baseAttributionPins.manifestSha256, "MANIFEST_DIGEST");
  const raw = parseJson(manifestBytes);
  boundedJsonTree(raw, 4096);
  const parsed = manifestSchema.safeParse(raw);
  requireInvariant(parsed.success, "SCHEMA");
  const metadata = parsed.data;
  unique(metadata.files, (file) => file.path, "DUPLICATE_PAYLOAD");
  const expected = metadata.files.map((file) => file.path.slice("payload/".length)).sort();
  const actual = await directoryEntries(join(root, "payload"), bounds.payloadFiles, observations);
  requireInvariant(isDeepStrictEqual(actual, expected), "FILE_SET");
  const files = [
    {
      path: "integration-manifest.json",
      sha256: baseAttributionPins.manifestSha256,
      byteLength: manifestBytes.length,
      contents: manifestBytes,
    },
  ];
  let payloadBytes = 0;
  for (const entry of metadata.files) {
    const contents = await boundedFile(join(root, entry.path), bounds.fileBytes, observations);
    payloadBytes += contents.length;
    requireInvariant(
      payloadBytes <= bounds.payloadBytes &&
        contents.length === entry.bytes &&
        sha(contents) === entry.sha256,
      "PAYLOAD_DIGEST_OR_LENGTH",
    );
    files.push({ path: entry.path, sha256: entry.sha256, byteLength: contents.length, contents });
  }
  requireInvariant(payloadBytes === baseAttributionPins.payloadBytes, "TOTAL_BYTES");
  requireInvariant(
    isDeepStrictEqual(await directoryEntries(root, 4, []), rootNames) &&
      isDeepStrictEqual(
        await directoryEntries(join(root, "payload"), bounds.payloadFiles, []),
        expected,
      ),
    "FILE_SET_CHANGED",
  );
  for (const observation of observations) {
    requireInvariant(
      sameStat(observation.information, await fs.lstat(observation.path, { bigint: true })) &&
        (await fs.realpath(observation.path)) === observation.path,
      "OBSERVED_FILE_CHANGED",
    );
  }
  return Object.freeze({
    manifestSha256: baseAttributionPins.manifestSha256,
    payloadFileCount: metadata.files.length,
    payloadBytes,
    totalBytes: manifestBytes.length + payloadBytes,
    files: Object.freeze(files.map((file) => Object.freeze(file))),
    metadata: freezeMetadata(metadata),
  });
}

/** Directory port keeps both fixed pins; no caller can replace a digest or relax a bound. */
export async function loadBaseAttributionDirectory(baseInventoryBytes, directory) {
  requireInvariant(
    baseInventoryBytes instanceof Uint8Array &&
      baseInventoryBytes.byteLength > 0 &&
      baseInventoryBytes.byteLength <= bounds.inventoryBytes,
    "INVENTORY_BYTES",
  );
  const inventoryBytes = Buffer.from(baseInventoryBytes);
  requireInvariant(sha(inventoryBytes) === baseAttributionPins.inventorySha256, "INVENTORY_DIGEST");
  const inventory = parseJson(inventoryBytes);
  const result = await readReviewedBaseAttributionFiles(directory);
  const metadata = assertBaseAttributionModel(result.metadata, inventory);
  return Object.freeze({
    ...result,
    inventorySha256: baseAttributionPins.inventorySha256,
    metadata: freezeMetadata(metadata),
  });
}

/** Caller owns the returned byte buffers; no cache, network, image execution or legal acceptance is introduced. */
export function loadBaseAttribution(baseInventoryBytes) {
  return loadBaseAttributionDirectory(baseInventoryBytes, defaultDirectory);
}
