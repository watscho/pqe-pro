import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, link } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inventoryInstalledTools, inventoryBaseFromRows } from "../../ops/containers/inventory.mjs";

const versions = Object.freeze({ node: "24.16.0", uv: "1.51.0", openssl: "3.5.4" });
const npmPath = "usr/local/lib/node_modules/npm";
const yarnPath = "opt/yarn-v1.22.22";
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function file(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function installed(root, path, manifest, license = "Existing license text\n") {
  await file(root, `${path}/package.json`, JSON.stringify(manifest, null, 2));
  if (license !== null) {
    await file(root, `${path}/LICENSE`, license);
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pqe-base-inventory-"));
  await file(root, "usr/local/LICENSE", "Node aggregate license\n");
  await installed(root, npmPath, {
    name: "npm",
    version: "11.9.0",
    license: "Artistic-2.0",
    keywords: ["package", "manager"],
    dependencies: { flat: "^1.0.0", "@scope/dep": "^2.0.0", shared: "^2.0.0" },
    optionalDependencies: { absent: "^1.0.0" },
    peerDependencies: { "missing-peer": "*" },
  });
  await installed(root, `${npmPath}/node_modules/flat`, {
    name: "flat",
    version: "1.2.3",
    license: "MIT",
    dependencies: { shared: "^3.0.0", "@scope/dep": "^2.0.0" },
  });
  await installed(root, `${npmPath}/node_modules/flat/node_modules/shared`, {
    name: "shared",
    version: "3.1.0",
    license: "ISC",
  });
  await installed(root, `${npmPath}/node_modules/shared`, {
    name: "shared",
    version: "2.0.1",
    license: "ISC",
  });
  await installed(root, `${npmPath}/node_modules/@scope/dep`, {
    name: "@scope/dep",
    version: "2.4.0",
    license: { type: "MIT", url: "https://example.invalid/license" },
  });
  await installed(root, yarnPath, {
    name: "yarn",
    version: "1.22.22",
    license: "BSD-2-Clause",
    dependencies: { "bundled-only": "^1.0.0" },
  });
  await file(
    root,
    `${yarnPath}/lib/cli.js`,
    "// Synthetic bundle without attributable package manifests\n",
  );
  await file(root, `${npmPath}/node_modules/.package-lock.json`, "manager metadata");
  await mkdir(join(root, npmPath, "node_modules/.bin"));
  await symlink("../../../../../../outside", join(root, npmPath, "node_modules/.bin/ignored-link"));
  return { root, close: () => rm(root, { recursive: true }) };
}

function collect(root, limits = {}) {
  return inventoryInstalledTools({ root, versions, limits });
}

test("empty observed Node component versions remain explicit unknowns without inventing SBOM versions", async () => {
  const owner = await fixture();
  try {
    const observed = { ...versions, nghttp3: "", ngtcp2: "" };
    const inventory = inventoryInstalledTools({ root: owner.root, versions: observed });
    const node = inventory.tools.find((tool) => tool.name === "node");
    assert.deepEqual(
      node.components.filter((component) => !component.version),
      [
        {
          name: "nghttp3",
          version: "",
          source: "process.versions",
          disposition: "empty-observed-component-version-review-required",
        },
        {
          name: "ngtcp2",
          version: "",
          source: "process.versions",
          disposition: "empty-observed-component-version-review-required",
        },
      ],
    );
    assert.equal(inventory.reviewPassed, false);
    assert.throws(
      () => inventoryInstalledTools({ root: owner.root, versions: { ...observed, node: "" } }),
      /BASE_NODE_VERSION_TABLE/u,
    );
  } finally {
    await owner.close();
  }
});

test("installed inventory preserves exact scoped/nested manifests, hashes, notices and dependency resolution deterministically", async () => {
  const owner = await fixture();
  try {
    const first = collect(owner.root);
    const second = collect(owner.root);
    assert.deepEqual(second, first);
    assert.equal(first.packages.length, 6);
    assert.deepEqual(
      first.tools.map((tool) => [tool.name, tool.version]),
      [
        ["node", "24.16.0"],
        ["npm", "11.9.0"],
        ["yarn", "1.22.22"],
      ],
    );
    assert.ok(first.packages.every((record) => record.reviewPassed === false));
    const flat = first.packages.find((entry) => entry.name === "flat");
    assert.equal(
      flat.dependencies.find((entry) => entry.name === "shared").installed.version,
      "3.1.0",
    );
    assert.equal(
      flat.dependencies.find((entry) => entry.name === "@scope/dep").installed.version,
      "2.4.0",
    );
    assert.equal(first.packages.filter((entry) => entry.name === "shared").length, 2);
    const bytes = await readFile(join(owner.root, npmPath, "package.json"));
    const npm = first.packages.find((entry) => entry.name === "npm");
    assert.equal(npm.manifest.sha256, digest(bytes));
    assert.equal(npm.manifest.text, bytes.toString("utf8"));
    assert.equal(npm.notices[0].sha256, digest(Buffer.from("Existing license text\n")));
    assert.equal(
      npm.dependencies.find((entry) => entry.name === "absent").disposition,
      "optional-dependency-not-installed",
    );
    assert.equal(npm.dependencies.find((entry) => entry.name === "missing-peer").installed, null);
    assert.equal(first.embeddedBundles.length, 1);
    assert.equal(
      first.embeddedBundles[0].sha256,
      digest(await readFile(join(owner.root, yarnPath, "lib/cli.js"))),
    );
    assert.equal(first.embeddedBundles[0].text, undefined);
    assert.ok(first.ignoredEntries.some((entry) => entry.path.endsWith("/.bin")));
    assert.equal(first.reviewPassed, false);
  } finally {
    await owner.close();
  }
});

test("missing and ambiguous license material remains explicit without manufactured approval", async () => {
  const owner = await fixture();
  try {
    await installed(
      owner.root,
      `${npmPath}/node_modules/missing`,
      { name: "missing", version: "1.0.0" },
      null,
    );
    await installed(
      owner.root,
      `${npmPath}/node_modules/reference`,
      { name: "reference", version: "1.0.0", license: "SEE LICENSE IN docs/legal.txt" },
      null,
    );
    await file(
      owner.root,
      `${npmPath}/node_modules/reference/docs/legal.txt`,
      "Actual referenced terms\n",
    );
    await installed(
      owner.root,
      `${npmPath}/node_modules/broken-reference`,
      { name: "broken-reference", version: "1.0.0", license: "SEE LICENSE IN absent.txt" },
      null,
    );
    const result = collect(owner.root);
    const byName = (name) => result.packages.find((entry) => entry.name === name);
    assert.equal(byName("missing").licenseDisposition, "missing-declaration-and-notice");
    assert.equal(byName("@scope/dep").licenseDisposition, "ambiguous-declaration-review-required");
    assert.deepEqual(byName("@scope/dep").declaredLicense, {
      type: "MIT",
      url: "https://example.invalid/license",
    });
    assert.equal(byName("reference").licenseDisposition, "referenced-notice-review-required");
    assert.equal(byName("reference").notices[0].text, "Actual referenced terms\n");
    assert.equal(byName("broken-reference").licenseDisposition, "missing-referenced-notice");
    assert.equal(
      byName("yarn").dependencies[0].disposition,
      "declared-dependency-not-individually-installed-review-required",
    );
    assert.ok(
      result.tools[0].components.every(
        (entry) =>
          entry.source === "process.versions" && entry.disposition.endsWith("review-required"),
      ),
    );
  } finally {
    await owner.close();
  }
});

test("manifest corruption, duplicate escaped keys, invalid identity, UTF-8 and excessive lexical structure fail closed", async () => {
  const cases = [
    ["{broken", /BASE_MANIFEST_JSON/u],
    ['{"name":"npm","version":"11.9.0","versi\\u006fn":"12.0.0"}', /DUPLICATE_KEY/u],
    ['{"name":"npm","version":"latest"}', /PACKAGE_IDENTITY/u],
    ['{"name":"../escape","version":"1.0.0"}', /PACKAGE_IDENTITY/u],
    [
      '{"name":"npm","version":"11.9.0","dependencies":{"../escape":"*"}}',
      /DEPENDENCY_DECLARATION/u,
    ],
    ["\ufeff{}", /MANIFEST_BOM/u],
    ['{"name":"npm","version":"11.9.0","bad":1e9999}', /MANIFEST_NUMBER/u],
    [Buffer.from([0xff]), /encoded|encoding/iu],
  ];
  for (const [content, expected] of cases) {
    const owner = await fixture();
    try {
      await file(owner.root, `${npmPath}/package.json`, content);
      assert.throws(() => collect(owner.root), expected);
    } finally {
      await owner.close();
    }
  }
});

test("package, manifest, notice and ancestor symlinks plus escaping license references are rejected", async () => {
  for (const kind of ["package", "manifest", "notice", "ancestor", "reference"]) {
    const owner = await fixture();
    try {
      if (kind === "package") {
        await symlink("flat", join(owner.root, npmPath, "node_modules/link"));
      } else if (kind === "manifest") {
        await rm(join(owner.root, npmPath, "package.json"));
        await symlink("../../../../../outside", join(owner.root, npmPath, "package.json"));
      } else if (kind === "notice") {
        await rm(join(owner.root, npmPath, "LICENSE"));
        await symlink("../../../../../outside", join(owner.root, npmPath, "LICENSE"));
      } else if (kind === "ancestor") {
        await rm(join(owner.root, npmPath, "node_modules"), { recursive: true });
        await symlink("../../../../../outside", join(owner.root, npmPath, "node_modules"));
      } else {
        await installed(owner.root, `${npmPath}/node_modules/escape`, {
          name: "escape",
          version: "1.0.0",
          license: "SEE LICENSE IN ../LICENSE",
        });
      }
      assert.throws(() => collect(owner.root), /BASE_(?:TREE_SYMLINK|LICENSE_REFERENCE_ESCAPE)/u);
    } finally {
      await owner.close();
    }
  }
});

test("entry/package/depth/read/output and per-file bounds fail rather than truncating inventory", async () => {
  const cases = [
    [{ maxEntries: 1 }, /ENTRY_LIMIT/u],
    [{ maxPackages: 1 }, /PACKAGE_LIMIT/u],
    [{ maxDepth: 1 }, /TREE_DEPTH/u],
    [{ maxManifestBytes: 1 }, /FILE_TYPE_OR_SIZE/u],
    [{ maxNoticeBytes: 1 }, /FILE_TYPE_OR_SIZE/u],
    [{ maxBundleBytes: 1 }, /FILE_TYPE_OR_SIZE/u],
    [{ maxReadBytes: 1 }, /TOTAL_READ_LIMIT/u],
    [{ maxOutputBytes: 1 }, /OUTPUT_LIMIT/u],
    [{ maxManifestDepth: 1 }, /MANIFEST_DEPTH/u],
    [{ maxManifestKeys: 1 }, /MANIFEST_KEYS/u],
    [{ maxManifestNodes: 1 }, /MANIFEST_NODES/u],
    [{ maxManifestArrayItems: 1 }, /MANIFEST_ARRAY_ITEMS/u],
  ];
  const owner = await fixture();
  try {
    for (const [limits, expected] of cases) {
      assert.throws(() => collect(owner.root, limits), expected);
    }
    for (const limits of [
      { unknown: 1 },
      { maxEntries: Infinity },
      { maxEntries: 30001 },
      { maxEntries: 0 },
    ]) {
      assert.throws(() => collect(owner.root, limits), /LIMIT_CONFIGURATION/u);
    }
  } finally {
    await owner.close();
  }
});

test("missing tool roots are reported while multiple Yarn roots and nonregular manifests are rejected", async () => {
  const owner = await fixture();
  try {
    await rm(join(owner.root, yarnPath), { recursive: true });
    const missing = collect(owner.root).tools.find((tool) => tool.name === "yarn");
    assert.equal(missing.version, null);
    assert.equal(missing.disposition, "missing-installed-tool-root");
    await installed(owner.root, yarnPath, { name: "yarn", version: "1.22.22" });
    await installed(owner.root, "opt/yarn-v1.22.21", { name: "yarn", version: "1.22.21" });
    assert.throws(() => collect(owner.root), /YARN_ROOT_AMBIGUOUS/u);
    await rm(join(owner.root, "opt/yarn-v1.22.21"), { recursive: true });
    await rm(join(owner.root, npmPath, "package.json"));
    await mkdir(join(owner.root, npmPath, "package.json"));
    assert.throws(() => collect(owner.root), /FILE_TYPE_OR_SIZE/u);
  } finally {
    await owner.close();
  }
});

test("importing inventory is pure even from an evaluated Node module", async () => {
  const url = new URL("../../ops/containers/inventory.mjs", import.meta.url).href;
  const result = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    `await import(${JSON.stringify(url)}); console.log('import-only');`,
  ]);
  assert.equal(result.stdout, "import-only\n");
  assert.equal(result.stderr, "");
});

test("Node's additional global tool trees and bundled code are captured with exact installed manifests", async () => {
  const owner = await fixture();
  try {
    const globalPath = "usr/local/lib/node_modules/corepack";
    await installed(owner.root, globalPath, {
      name: "corepack",
      version: "0.34.2",
      license: "MIT",
    });
    await file(
      owner.root,
      `${globalPath}/dist/lib/corepack.cjs`,
      "// Synthetic embedded corepack dependencies\n",
    );
    const npm = JSON.parse(await readFile(join(owner.root, npmPath, "package.json"), "utf8"));
    npm.dependencies.corepack = "^0.34.0";
    await file(owner.root, `${npmPath}/package.json`, JSON.stringify(npm));
    const result = collect(owner.root);
    assert.equal(result.packages.length, 7);
    assert.deepEqual(result.globalRoots, [
      { name: "corepack", version: "0.34.2", path: "/" + globalPath, reviewPassed: false },
    ]);
    assert.ok(
      result.embeddedBundles.some(
        (entry) => entry.path.endsWith("/corepack.cjs") && entry.tool === "node-global",
      ),
    );
    const root = result.packages.find((entry) => entry.name === "npm");
    assert.equal(
      root.dependencies.find((entry) => entry.name === "corepack").installed.version,
      "0.34.2",
    );
    assert.equal(
      result.tools.length,
      3,
      "Existing Node/npm/Yarn constructor records remain intact",
    );
  } finally {
    await owner.close();
  }
});

test("hardlinked readable material and a symlinked inventory root fail closed", async () => {
  const owner = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "pqe-base-inventory-outside-"));
  try {
    await file(outside, "notice", "Outside the selected tree\n");
    await rm(join(owner.root, npmPath, "LICENSE"));
    await link(join(outside, "notice"), join(owner.root, npmPath, "LICENSE"));
    assert.throws(() => collect(owner.root), /FILE_TYPE_OR_SIZE/u);
    await symlink(owner.root, join(outside, "root-link"));
    assert.throws(() => collect(join(outside, "root-link")), /ROOT_SYMLINK/u);
  } finally {
    await owner.close();
    await rm(outside, { recursive: true });
  }
});

test("the complete constructor preserves OS and bundled-tool fields with bounded in-tree Debian notice aliases", async () => {
  const owner = await fixture();
  try {
    await file(owner.root, "usr/share/doc/shared/copyright", "Existing Debian terms\n");
    await mkdir(join(owner.root, "usr/share/doc/example"));
    await symlink("../shared/copyright", join(owner.root, "usr/share/doc/example/copyright"));
    const output = JSON.parse(
      inventoryBaseFromRows({
        root: owner.root,
        versions,
        architecture: "arm64",
        rows: ["missing\t1.0-1\tall", "example:arm64\t2:1.0+deb1\tarm64"],
      }),
    );
    assert.equal(output.node, "v24.16.0");
    assert.equal(output.architecture, "arm64");
    assert.equal(output.packages.length, 2);
    assert.equal(output.packages[0].notice, "Existing Debian terms\n");
    assert.equal(
      output.packages[0].noticeRecord.sha256,
      digest(Buffer.from("Existing Debian terms\n")),
    );
    assert.equal(output.packages[1].notice, null);
    assert.equal(output.bundledTools.length, 3);
    assert.equal(output.embeddedPackageInventory.packages.length, 6);
    assert.equal(output.embeddedPackageInventory.reviewPassed, false);
  } finally {
    await owner.close();
  }
});

test("the OS constructor rejects escaping copyright aliases, duplicate identities and malformed rows", async () => {
  const owner = await fixture();
  try {
    await file(owner.root, "outside-license", "Not an OS notice\n");
    await mkdir(join(owner.root, "usr/share/doc/example"), { recursive: true });
    await symlink(
      "../../../../outside-license",
      join(owner.root, "usr/share/doc/example/copyright"),
    );
    const base = { root: owner.root, versions, architecture: "arm64" };
    assert.throws(
      () => inventoryBaseFromRows({ ...base, rows: ["example\t1.0\tall"] }),
      /OS_NOTICE_ESCAPE/u,
    );
    await rm(join(owner.root, "usr/share/doc/example/copyright"));
    assert.throws(
      () => inventoryBaseFromRows({ ...base, rows: ["example\t1.0\tall", "example\t2.0\tall"] }),
      /OS_PACKAGE_DUPLICATE/u,
    );
    assert.throws(
      () => inventoryBaseFromRows({ ...base, rows: ["example\t1.0\tall\textra"] }),
      /PACKAGE_NAME/u,
    );
    assert.throws(
      () => inventoryBaseFromRows({ ...base, rows: ["../escape\t1.0\tall"] }),
      /PACKAGE_NAME/u,
    );
  } finally {
    await owner.close();
  }
});
