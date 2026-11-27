import assert from "node:assert/strict";
import { test, mock } from "node:test";
import fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  baseAttributionPins,
  assertBaseAttributionModel,
  loadBaseAttribution,
  loadBaseAttributionDirectory,
  readReviewedBaseAttributionFiles,
} from "../../scripts/qualification/base-attribution.mjs";

const directory = fileURLToPath(new URL("../../ops/containers/base-attribution/", import.meta.url));
const manifestBytes = await fs.readFile(join(directory, "integration-manifest.json"));
const reviewed = JSON.parse(manifestBytes);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Model witnesses exercise cross-field rules; they never bypass the loader's actual inventory digest. */
function inventoryWitness() {
  const files = new Map(reviewed.files.map((file) => [file.path, file]));
  const notice = (path) => {
    const file = files.get(path);
    return { path: "/LICENSE", sha256: file.sha256, bytes: file.bytes };
  };
  return {
    node: "v24.16.0",
    packages: reviewed.osComponents.map((component) => ({
      ...component,
      noticeRecord: notice(component.notice),
    })),
    bundledTools: [
      {
        name: "node",
        version: "24.16.0",
        noticeRecord: notice(reviewed.node.aggregateNotice),
        components: structuredClone(reviewed.node.observedComponents),
      },
    ],
    embeddedPackageInventory: {
      packages: reviewed.installedComponents.map((component) => ({
        path: component.installedPath,
        name: component.name,
        version: component.version,
        manifest: { sha256: component.manifestSha256 },
        declaredLicense: structuredClone(component.declaredLicense),
        declaredLicenses: structuredClone(component.declaredLicenses),
        licenseDisposition: component.originalDisposition,
        notices: component.notices.map(notice),
      })),
      embeddedBundles: reviewed.aggregates.flatMap((aggregate) =>
        aggregate.members.map((member) => ({
          path: member.installedPath,
          sha256: member.sha256,
          bytes: member.bytes,
        })),
      ),
    },
  };
}

async function fixture() {
  const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pqe-attribution-loader-")));
  const path = join(parent, "reviewed");
  await fs.cp(directory, path, { recursive: true, dereference: false, errorOnExist: true });
  return { parent, path, close: () => fs.rm(parent, { recursive: true }) };
}

test("reviewed assets retain exact pins, payload bytes and immutable omission metadata", async () => {
  assert.equal(hash(manifestBytes), baseAttributionPins.manifestSha256);
  const result = await readReviewedBaseAttributionFiles(directory);
  assert.equal(result.manifestSha256, baseAttributionPins.manifestSha256);
  assert.equal(result.files.length, 253);
  assert.equal(result.payloadFileCount, 252);
  assert.equal(result.payloadBytes, 1034769);
  assert.equal(result.totalBytes, 1414257);
  assert.equal(result.inventorySha256, undefined, "Asset inspection alone must not attest a base");
  assert.ok(
    result.files.every(
      (file) => hash(file.contents) === file.sha256 && file.contents.length === file.byteLength,
    ),
  );
  assert.equal(result.metadata.humanLegalReviewPassed, false);
  assert.equal(result.metadata.baseLicenseReviewPassed, false);
  assert.ok(Object.isFrozen(result.metadata.aggregates[0]));
  assert.ok(
    result.metadata.publisherDeclarations.every(
      (declaration) => declaration.standaloneNoticeMembers.length === 0,
    ),
  );
  assertBaseAttributionModel(reviewed, inventoryWitness());
  result.files[0].contents[0] ^= 1;
  const second = await readReviewedBaseAttributionFiles(directory);
  assert.equal(
    hash(second.files[0].contents),
    baseAttributionPins.manifestSha256,
    "Returned byte buffers have a caller owner and are not cached",
  );
});

test("foreign, oversized or coerced inventory fails before any filesystem access", async () => {
  const original = fs.lstat;
  let calls = 0;
  const mocked = mock.method(fs, "lstat", (...args) => {
    calls++;
    return original(...args);
  });
  try {
    await assert.rejects(loadBaseAttribution(Buffer.from("{}")), /INVENTORY_DIGEST/u);
    await assert.rejects(
      loadBaseAttributionDirectory(Buffer.from("{}"), "/no-such-reviewed-tree"),
      /INVENTORY_DIGEST/u,
    );
    await assert.rejects(loadBaseAttribution("{}"), /INVENTORY_BYTES/u);
    await assert.rejects(loadBaseAttribution(Buffer.alloc(8388609)), /INVENTORY_BYTES/u);
    assert.equal(calls, 0);
  } finally {
    mocked.mock.restore();
  }
});

test("duplicate payloads, instances, OS identities and bundle members are rejected before Map construction", () => {
  for (const corrupt of [
    (value) => {
      value.files[1] = structuredClone(value.files[0]);
    },
    (value) => {
      value.installedComponents[1] = structuredClone(value.installedComponents[0]);
    },
    (value) => {
      value.osComponents[1] = structuredClone(value.osComponents[0]);
    },
    (value) => {
      value.aggregates[0].members[1] = structuredClone(value.aggregates[0].members[0]);
    },
    (value) => {
      value.aggregates[1] = structuredClone(value.aggregates[0]);
    },
  ]) {
    const value = structuredClone(reviewed);
    corrupt(value);
    assert.throws(() => assertBaseAttributionModel(value, inventoryWitness()), /DUPLICATE/u);
  }
});

test("traversal, relaxed sizes, unlisted references and invented acceptance flags fail model validation", () => {
  for (const corrupt of [
    (value) => {
      value.files[0].path = "payload/../outside.txt";
    },
    (value) => {
      value.files[0].path = "/absolute.txt";
    },
    (value) => {
      value.files[0].bytes = 1048577;
    },
    (value) => {
      value.files[0].bytes++;
    },
    (value) => {
      value.limits.maxTotalBytes++;
    },
    (value) => {
      value.files[0].sha256 = "0".repeat(64);
    },
    (value) => {
      value.supplements[0].file = "payload/" + "0".repeat(64) + ".txt";
    },
    (value) => {
      value.baseLicenseReviewPassed = true;
    },
    (value) => {
      value.humanLegalReviewPassed = true;
    },
    (value) => {
      value.aggregates[0].individualVendorVersionCompletenessClaimed = true;
    },
    (value) => {
      value.aggregates[1].completePerVendorRightsClearanceClaimed = true;
    },
    (value) => {
      value.publisherDeclarations[0].standaloneNoticeMembers = ["LICENSE"];
    },
    (value) => {
      value.node.observedComponents.find((component) => component.version === "").version = "1.0.0";
    },
  ]) {
    const value = structuredClone(reviewed);
    corrupt(value);
    assert.throws(
      () => assertBaseAttributionModel(value, inventoryWitness()),
      /BASE_ATTRIBUTION_/u,
    );
  }
});

test("every installed instance, OS version, bundle digest and observed unknown must match the supplied model", () => {
  for (const corrupt of [
    (value) => {
      value.packages[0].version = "foreign";
    },
    (value) => {
      delete value.packages[0].noticeRecord.sha256;
    },
    (value) => {
      value.embeddedPackageInventory.packages[0].manifest.sha256 = "0".repeat(64);
    },
    (value) => {
      value.embeddedPackageInventory.packages[0].version = "9.9.9";
    },
    (value) => {
      value.embeddedPackageInventory.packages[0].declaredLicense = "invented";
    },
    (value) => {
      value.embeddedPackageInventory.embeddedBundles[0].sha256 = "0".repeat(64);
    },
    (value) => {
      value.embeddedPackageInventory.embeddedBundles[0].bytes++;
    },
    (value) => {
      value.embeddedPackageInventory.embeddedBundles.pop();
    },
    (value) => {
      value.bundledTools[0].components.find((component) => component.version === "").version =
        "unknown-but-invented";
    },
    (value) => {
      delete value.bundledTools[0].noticeRecord;
    },
  ]) {
    const value = inventoryWitness();
    corrupt(value);
    assert.throws(() => assertBaseAttributionModel(reviewed, value), /BASE_ATTRIBUTION_/u);
  }
});

test("modified or duplicate-key manifest bytes never reach interpretation past their pinned digest", async () => {
  const owner = await fixture();
  try {
    await fs.writeFile(join(owner.path, "integration-manifest.json"), '{"version":1,"version":2}');
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /MANIFEST_DIGEST/u);
    await fs.truncate(join(owner.path, "integration-manifest.json"), 1048577);
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_TYPE_OR_SIZE/u);
  } finally {
    await owner.close();
  }
});

test("payload corruption, wrong lengths and oversized sparse files fail without truncation", async () => {
  const owner = await fixture();
  const path = join(owner.path, reviewed.files[0].path);
  try {
    const original = await fs.readFile(path);
    const corrupted = Buffer.from(original);
    corrupted[0] ^= 1;
    await fs.writeFile(path, corrupted);
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /PAYLOAD_DIGEST_OR_LENGTH/u);
    await fs.writeFile(path, Buffer.concat([original, Buffer.from("\n")]));
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /PAYLOAD_DIGEST_OR_LENGTH/u);
    await fs.truncate(path, 1048577);
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_TYPE_OR_SIZE/u);
  } finally {
    await owner.close();
  }
});

test("extra root/payload files and missing files fail exact-set admission", async () => {
  const owner = await fixture();
  try {
    await fs.writeFile(join(owner.path, "private-script.mjs"), "not allowed");
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_SET/u);
    await fs.rm(join(owner.path, "private-script.mjs"));
    await fs.writeFile(join(owner.path, "payload/unlisted.txt"), "not allowed");
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_SET/u);
    await fs.rm(join(owner.path, "payload/unlisted.txt"));
    await fs.rm(join(owner.path, reviewed.files[0].path));
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_SET/u);
  } finally {
    await owner.close();
  }
});

test("symlink, hardlink, directory substitution and symlinked roots fail file ownership checks", async () => {
  for (const kind of ["symlink", "hardlink", "directory", "root-link", "manifest-link"]) {
    const owner = await fixture();
    const path = join(owner.path, reviewed.files[0].path);
    try {
      if (kind === "symlink") {
        await fs.rm(path);
        await fs.writeFile(join(owner.parent, "outside"), "outside content");
        await fs.symlink(join(owner.parent, "outside"), path);
      } else if (kind === "hardlink") {
        await fs.link(path, join(owner.parent, "other-link"));
      } else if (kind === "directory") {
        await fs.rm(path);
        await fs.mkdir(path);
      } else if (kind === "manifest-link") {
        await fs.link(
          join(owner.path, "integration-manifest.json"),
          join(owner.parent, "manifest-alias"),
        );
      } else {
        await fs.symlink(owner.path, join(owner.parent, "root-alias"));
        await assert.rejects(
          readReviewedBaseAttributionFiles(join(owner.parent, "root-alias")),
          /DIRECTORY_TYPE/u,
        );
        continue;
      }
      await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_TYPE_OR_SIZE/u);
    } finally {
      await owner.close();
    }
  }
});

test("a deterministic mutation after reading is rejected and its descriptor is closed", async () => {
  const owner = await fixture();
  const target = join(owner.path, reviewed.files[0].path);
  const originalOpen = fs.open;
  let mutation = false;
  let closed = 0;
  const replacement = mock.method(fs, "open", async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] !== target) {
      return handle;
    }
    return {
      stat: (...values) => handle.stat(...values),
      read: async (...values) => {
        const part = await handle.read(...values);
        if (!mutation) {
          mutation = true;
          await fs.chmod(target, 0o400);
        }
        return part;
      },
      close: async () => {
        closed++;
        await handle.close();
      },
    };
  });
  try {
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_CHANGED/u);
    assert.equal(mutation, true);
    assert.equal(closed, 1);
  } finally {
    replacement.mock.restore();
    await owner.close();
  }
});

test("a late unlisted payload is rejected after reading and all file descriptors settle", async () => {
  const owner = await fixture();
  const target = join(owner.path, reviewed.files[0].path);
  const originalOpen = fs.open;
  let inserted = false;
  let opened = 0;
  let closed = 0;
  const replacement = mock.method(fs, "open", async (...args) => {
    const handle = await originalOpen(...args);
    opened++;
    if (args[0] === target && !inserted) {
      inserted = true;
      await fs.writeFile(join(owner.path, "payload/late-unlisted.txt"), "late");
    }
    return {
      stat: (...values) => handle.stat(...values),
      read: (...values) => handle.read(...values),
      close: async () => {
        closed++;
        await handle.close();
      },
    };
  });
  try {
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /FILE_SET_CHANGED/u);
    assert.equal(inserted, true);
    assert.equal(opened, closed);
  } finally {
    replacement.mock.restore();
    await owner.close();
  }
});

test("directory entry accumulation is bounded before any manifest read", async () => {
  const owner = await fixture();
  try {
    for (const name of ["unlisted-a", "unlisted-b", "unlisted-c"]) {
      await fs.writeFile(join(owner.path, name), "extra");
    }
    await assert.rejects(readReviewedBaseAttributionFiles(owner.path), /DIRECTORY_BOUND/u);
  } finally {
    await owner.close();
  }
});
