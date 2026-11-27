import { readFile, writeFile, mkdir, readdir, cp } from "node:fs/promises";
import { resolve, join, basename } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizePackageMetadata } from "./qualification/package-metadata.mjs";
const execute = promisify(execFile);
const root = JSON.parse(await readFile("package.json", "utf8"));
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
if (
  !root.private ||
  root.license ||
  Object.keys(root.scripts).some((name) => /publish|deploy/u.test(name))
) {
  throw new Error("PRIVATE_DISTRIBUTION_BOUNDARY");
}
const components = [];
const notices = [];
const runtimePackages = {};
for (const [path, info] of Object.entries(lock.packages)) {
  if (!path || info.dev || info.devOptional || !path.includes("node_modules/")) {
    continue;
  }
  const meta = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
  if (
    meta.version !== info.version ||
    !info.integrity ||
    !/^https:\/\/registry\.npmjs\.org\//u.test(info.resolved ?? "")
  ) {
    throw new Error("RUNTIME_LOCK_DRIFT");
  }
  runtimePackages[path] = info;
  const name = meta.name;
  const purl = `pkg:npm/${name.replace("@", "%40")}@${info.version}`;
  if (components.some((entry) => entry.purl === purl)) {
    continue;
  }
  const license = typeof meta.license === "string" ? meta.license : "UNRESOLVED";
  if (license === "UNRESOLVED") {
    throw new Error(`DEPENDENCY_NOTICE_REVIEW_REQUIRED: ${name}`);
  }
  components.push({
    type: "library",
    name,
    version: info.version,
    "bom-ref": purl,
    purl,
    licenses: [{ license: { id: license } }],
  });
  const licenseFile = (await readdir(path)).find((name) =>
    /^licen[sc]e(?:\.[a-z]+)?$/iu.test(name),
  );
  notices.push({
    name,
    version: info.version,
    license,
    notice: licenseFile
      ? await readFile(join(path, licenseFile), "utf8")
      : "See the dependency's distributed package metadata.",
  });
}
components.sort((a, b) => a.name.localeCompare(b.name));
notices.sort((a, b) => a.name.localeCompare(b.name));
await writeFile(
  "sbom.cdx.json",
  JSON.stringify(
    {
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      version: 1,
      metadata: {
        component: {
          type: "library",
          name: root.name,
          version: root.version,
          properties: [
            { name: "pqe:distribution", value: "private; licensing undecided; no publication" },
          ],
        },
      },
      components,
    },
    null,
    2,
  ) + "\n",
);
await writeFile(
  "dependency-notices.json",
  JSON.stringify(
    {
      scope: "Runtime dependencies only; React is an optional host-provided peer",
      dependencies: notices,
    },
    null,
    2,
  ) + "\n",
);
const directory = resolve("artifacts/distribution", new Date().toISOString().replaceAll(":", "-"));
await mkdir(directory, { recursive: true });
const staging = join(directory, "package");
await mkdir(staging);
const runtimeManifest = {
  ...root,
  files: [...root.files, "npm-shrinkwrap.json"],
  scripts: {},
  devDependencies: {},
};
await writeFile(join(staging, "package.json"), JSON.stringify(runtimeManifest, null, 2) + "\n");
for (const path of ["dist", "README.md", "NOTICE.md", "dependency-notices.json", "sbom.cdx.json"]) {
  await cp(path, join(staging, path), {
    recursive: true,
    filter: (source) => basename(source) !== ".DS_Store",
  });
}
if (lock.lockfileVersion !== 3) {
  throw new Error("UNSUPPORTED_RUNTIME_LOCK_FORMAT");
}
const shrinkwrap = {
  name: root.name,
  version: root.version,
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": {
      name: root.name,
      version: root.version,
      engines: root.engines,
      dependencies: root.dependencies,
      peerDependencies: root.peerDependencies,
      peerDependenciesMeta: root.peerDependenciesMeta,
    },
    ...runtimePackages,
  },
};
await writeFile(join(staging, "npm-shrinkwrap.json"), JSON.stringify(shrinkwrap, null, 2) + "\n");
await normalizePackageMetadata(staging);
const packed = JSON.parse(
  (
    await execute("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], {
      cwd: staging,
      env: { ...process.env, npm_config_cache: resolve(".runtime/npm-cache") },
    })
  ).stdout,
);
if (packed.length !== 1) {
  throw new Error("UNEXPECTED_PACKAGE_COUNT");
}
const entry = packed[0];
const paths = entry.files.map((entry) => entry.path);
if (
  paths.some(
    (path) =>
      !/^(dist\/|README\.md$|NOTICE\.md$|dependency-notices\.json$|sbom\.cdx\.json$|package\.json$|npm-shrinkwrap\.json$)/u.test(
        path,
      ),
  ) ||
  paths.some((path) => /(?:\.runtime|fixtures?|lab-identities|simulator|tests?\/)/u.test(path))
) {
  throw new Error("UNEXPECTED_PACKED_FILE");
}
if (!paths.includes("npm-shrinkwrap.json")) {
  throw new Error("MISSING_RUNTIME_LOCK");
}
const sha256 = createHash("sha256")
  .update(await readFile(join(directory, entry.filename)))
  .digest("hex");
const compiledHashes = {};
for (const path of paths.filter((path) => path.startsWith("dist/"))) {
  compiledHashes[path] = createHash("sha256")
    .update(await readFile(join(staging, path)))
    .digest("hex");
}
await writeFile(
  join(directory, "manifest.json"),
  JSON.stringify(
    {
      package: root.name,
      version: root.version,
      private: true,
      filename: entry.filename,
      sha256,
      compiledHashes,
      files: paths,
      runtimeDependencies: components.map((component) => ({
        name: component.name,
        version: component.version,
      })),
      publication: "not performed",
    },
    null,
    2,
  ) + "\n",
);
await writeFile(join(directory, "SHA256SUMS"), `${sha256}  ${entry.filename}\n`);
await writeFile(
  ".runtime/latest-package.json",
  JSON.stringify({ directory, path: join(directory, entry.filename), sha256 }) + "\n",
);
process.stdout.write(
  `[pqe] private tarball: ${join(directory, entry.filename)}; sha256 ${sha256}\n`,
);
