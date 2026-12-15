import { readFile, writeFile, mkdir, readdir, cp, stat } from "node:fs/promises";
import { resolve, join, basename } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizePackageMetadata } from "./qualification/package-metadata.mjs";
import { analyzePackages, lockClosure } from "./packages.mjs";
const execute = promisify(execFile);
const root = JSON.parse(await readFile("package.json", "utf8"));
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
if (!root.private || Object.keys(root.scripts).some((name) => /publish|deploy/u.test(name))) {
  // The workspace root is never published; only the packages under packages/ are.
  throw new Error("WORKSPACE_ROOT_BOUNDARY");
}
if (lock.lockfileVersion !== 3) {
  throw new Error("UNSUPPORTED_RUNTIME_LOCK_FORMAT");
}
const graph = analyzePackages(process.cwd());
if (graph.violations.length) {
  throw new Error(`PACKAGE_BOUNDARY_VIOLATIONS:\n${graph.violations.join("\n")}`);
}

/** Lockfile entries of the given third-party dependencies, checked against what is installed. */
async function runtimeClosure(names) {
  const closure = lockClosure(lock, names);
  for (const [path, info] of closure) {
    const meta = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
    if (
      info.dev ||
      meta.version !== info.version ||
      !info.integrity ||
      !/^https:\/\/registry\.npmjs\.org\//u.test(info.resolved ?? "")
    ) {
      throw new Error(`RUNTIME_LOCK_DRIFT: ${path}`);
    }
  }
  return closure;
}

/** CycloneDX components and licence notices for one runtime closure. */
async function bill(closure) {
  const components = [];
  const notices = [];
  for (const [path, info] of closure) {
    const meta = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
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
  return { components, notices };
}

function sbom(name, version, components) {
  return (
    JSON.stringify(
      {
        bomFormat: "CycloneDX",
        specVersion: "1.6",
        version: 1,
        metadata: {
          component: {
            type: "library",
            name,
            version,
            properties: [{ name: "pqe:distribution", value: "MIT; public npm registry" }],
          },
        },
        components,
      },
      null,
      2,
    ) + "\n"
  );
}

function dependencyNotices(scope, notices) {
  return JSON.stringify({ scope, dependencies: notices }, null, 2) + "\n";
}

const directory = resolve("artifacts/distribution", new Date().toISOString().replaceAll(":", "-"));
await mkdir(directory, { recursive: true });
const allowed =
  /^(dist\/|README\.md$|NOTICE\.md$|LICENSE$|dependency-notices\.json$|sbom\.cdx\.json$|package\.json$|npm-shrinkwrap\.json$)/u;
const forbidden = /(?:\.runtime|fixtures?|lab-identities|simulator|tests?\/|reference)/u;
const packed = [];
for (const entry of graph.packages) {
  const manifest = entry.manifest;
  if (
    manifest.private !== undefined ||
    manifest.license !== "MIT" ||
    manifest.publishConfig?.access !== "public" ||
    manifest.publishConfig?.registry !== "https://registry.npmjs.org/" ||
    !manifest.files.includes("LICENSE") ||
    manifest.repository?.url !== "git+https://github.com/watscho/pqe-pro.git" ||
    manifest.repository?.directory !== `packages/${entry.directory}` ||
    !manifest.homepage ||
    !manifest.keywords?.length ||
    manifest.scripts ||
    manifest.devDependencies ||
    manifest.version !== root.version
  ) {
    throw new Error(`PACKAGE_MANIFEST_BOUNDARY: ${entry.name}`);
  }
  const closure = await runtimeClosure(entry.thirdPartyDependencies);
  const { components, notices } = await bill(closure);
  const staging = join(directory, entry.directory, "package");
  await mkdir(staging, { recursive: true });
  await writeFile(
    join(staging, "package.json"),
    JSON.stringify({ ...manifest, files: [...manifest.files, "npm-shrinkwrap.json"] }, null, 2) +
      "\n",
  );
  await cp(join("packages", entry.directory, "dist"), join(staging, "dist"), {
    recursive: true,
    filter: (source) => basename(source) !== ".DS_Store",
  });
  // The npm page shows packages/README.md, written for users; the repository README is for contributors.
  await cp(join("packages", "README.md"), join(staging, "README.md"));
  for (const path of ["NOTICE.md", "LICENSE"]) {
    await cp(path, join(staging, path));
  }
  await writeFile(join(staging, "sbom.cdx.json"), sbom(entry.name, manifest.version, components));
  await writeFile(
    join(staging, "dependency-notices.json"),
    dependencyNotices(
      entry.peerDependencies.length
        ? `Runtime dependencies only; ${entry.peerDependencies.join(", ")} is a host-provided peer`
        : "Runtime dependencies only",
      notices,
    ),
  );
  // The runtime lock pins third-party dependencies only; sibling @pqe-pro packages are exact versions.
  const shrinkwrap = {
    name: entry.name,
    version: manifest.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: entry.name,
        version: manifest.version,
        engines: manifest.engines,
        dependencies: manifest.dependencies,
        ...(manifest.peerDependencies ? { peerDependencies: manifest.peerDependencies } : {}),
      },
      ...Object.fromEntries(closure),
    },
  };
  await writeFile(join(staging, "npm-shrinkwrap.json"), JSON.stringify(shrinkwrap, null, 2) + "\n");
  await normalizePackageMetadata(staging);
  const result = JSON.parse(
    (
      await execute(
        "npm",
        ["pack", "--ignore-scripts", "--json", "--pack-destination", directory],
        {
          cwd: staging,
          env: { ...process.env, npm_config_cache: resolve(".runtime/npm-cache") },
        },
      )
    ).stdout,
  );
  if (result.length !== 1) {
    throw new Error("UNEXPECTED_PACKAGE_COUNT");
  }
  const tarball = result[0];
  const paths = tarball.files.map((file) => file.path);
  if (paths.some((path) => !allowed.test(path)) || paths.some((path) => forbidden.test(path))) {
    throw new Error(`UNEXPECTED_PACKED_FILE: ${entry.name}`);
  }
  if (!paths.includes("npm-shrinkwrap.json")) {
    throw new Error(`MISSING_RUNTIME_LOCK: ${entry.name}`);
  }
  const expectedDist = [...entry.owned].flatMap((source) => {
    const module = source.replace(/^src\//u, "dist/").replace(/\.tsx?$/u, "");
    return [`${module}.js`, `${module}.d.ts`];
  });
  const packedDist = paths.filter((path) => path.startsWith("dist/"));
  if (JSON.stringify(packedDist.sort()) !== JSON.stringify(expectedDist.sort())) {
    throw new Error(`PACKED_MODULES_DIFFER_FROM_OWNED_MODULES: ${entry.name}`);
  }
  const path = join(directory, tarball.filename);
  const sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  const compiledHashes = {};
  for (const file of packedDist) {
    compiledHashes[file] = createHash("sha256")
      .update(await readFile(join(staging, file)))
      .digest("hex");
  }
  packed.push({
    package: entry.name,
    version: manifest.version,
    filename: tarball.filename,
    path,
    size: (await stat(path)).size,
    sha256,
    compiledHashes,
    files: paths,
    dependencies: manifest.dependencies,
    ...(manifest.peerDependencies ? { peerDependencies: manifest.peerDependencies } : {}),
    runtimeDependencies: components.map((component) => ({
      name: component.name,
      version: component.version,
    })),
  });
}

// The combined bill at the repository root covers the runtime closure of every package.
const combined = await bill(
  await runtimeClosure([
    ...new Set(graph.packages.flatMap((entry) => entry.thirdPartyDependencies)),
  ]),
);
await writeFile("sbom.cdx.json", sbom(root.name, root.version, combined.components));
await writeFile(
  "dependency-notices.json",
  dependencyNotices(
    "Runtime dependencies only. React, Next.js, Vue and Angular are host-provided peers.",
    combined.notices,
  ),
);
await writeFile(
  join(directory, "manifest.json"),
  JSON.stringify(
    {
      version: root.version,
      license: "MIT",
      packages: packed.map(({ path, ...rest }) => ({ ...rest, path: basename(path) })),
      publication: "not performed",
    },
    null,
    2,
  ) + "\n",
);
await writeFile(
  join(directory, "SHA256SUMS"),
  packed.map((entry) => `${entry.sha256}  ${entry.filename}\n`).join(""),
);
await mkdir(".runtime", { recursive: true });
await writeFile(
  ".runtime/latest-packages.json",
  JSON.stringify({
    directory,
    packages: Object.fromEntries(
      packed.map((entry) => [entry.package, { path: entry.path, sha256: entry.sha256 }]),
    ),
  }) + "\n",
);
for (const entry of packed) {
  process.stdout.write(
    `[pqe] tarball ${entry.package}: ${entry.path}; ${entry.size} bytes; sha256 ${entry.sha256}\n`,
  );
}
