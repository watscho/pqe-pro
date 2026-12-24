import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzePackages,
  driverParts,
  internalSubpath,
  lockClosure,
  sharedRanges,
  workspacePackages,
} from "../../scripts/packages.mjs";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const ts = createRequire(join(root, "package.json"))("typescript");
const analysis = analyzePackages(root);

test("the workspace packages satisfy every package boundary rule", () => {
  assert.deepEqual(analysis.violations, []);
  assert.deepEqual(
    analysis.packages.map((entry) => entry.name),
    workspacePackages.map((definition) => `@pqe-pro/${definition.directory}`),
  );
});

test("every reachable module belongs to exactly one package", () => {
  const owned = analysis.packages.flatMap((entry) => [...entry.owned]);
  assert.equal(new Set(owned).size, owned.length, "no module is laid out twice");
  const reachable = new Set(analysis.packages.flatMap((entry) => [...entry.reachable]));
  assert.deepEqual([...new Set(owned)].sort(), [...reachable].sort());
  for (const entry of analysis.packages) {
    for (const path of entry.reachable) {
      const owner = analysis.owners.get(path);
      assert.ok(
        analysis.closure.get(entry.name).has(owner),
        `${entry.name} reaches ${path} only through a declared dependency`,
      );
    }
  }
  // Modules shared by unrelated packages belong to @pqe-pro/core.
  for (const path of ["src/protocol/problem.ts", "src/protocol/contract.ts"]) {
    assert.equal(analysis.owners.get(path), "@pqe-pro/core", path);
  }
});

test("browser packages reach no Node built-in and no server-only dependency", () => {
  for (const name of [
    "@pqe-pro/core",
    "@pqe-pro/browser",
    "@pqe-pro/react",
    "@pqe-pro/vue",
    "@pqe-pro/angular",
  ]) {
    const entry = analysis.byName.get(name);
    assert.equal(entry.platform, "neutral");
    for (const path of entry.reachable) {
      const module = analysis.modules.get(path);
      assert.deepEqual(module.builtins, [], `${name} reaches a Node built-in through ${path}`);
      assert.deepEqual(
        module.thirdParty.filter(
          (dependency) => !["zod", ...entry.peerDependencies].includes(dependency),
        ),
        [],
        `${name} reaches a server dependency through ${path}`,
      );
      assert.doesNotMatch(path, /\/(?:infrastructure|presentation)\//u, `${name}: ${path}`);
    }
  }
});

test("no package reaches the reference applications, the lab or test code", () => {
  for (const entry of analysis.packages) {
    for (const path of entry.reachable) {
      assert.match(path, /^src\//u);
      assert.doesNotMatch(
        path,
        /^src\/(?:reference|reference-control|reference-provider|server|web|catalog|work-items)\//u,
        `${entry.name}: ${path}`,
      );
    }
  }
});

test("manifests are MIT, public, pinned and point at laid-out entries", async () => {
  const workspace = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(workspace.private, true);
  assert.deepEqual(workspace.workspaces, ["packages/*"]);
  assert.equal(workspace.exports, undefined, "the workspace root is not a package");
  for (const entry of analysis.packages) {
    const manifest = entry.manifest;
    assert.equal(manifest.name, `@pqe-pro/${entry.directory}`);
    assert.equal(manifest.version, workspace.version);
    assert.equal(manifest.homepage, "https://watscho.github.io/pqe-pro");
    assert.equal(manifest.private, undefined);
    assert.deepEqual(manifest.publishConfig, {
      access: "public",
      registry: "https://registry.npmjs.org/",
    });
    assert.ok(manifest.files.includes("LICENSE"));
    assert.equal(manifest.type, "module");
    assert.deepEqual(manifest.engines, workspace.engines);
    assert.equal(manifest.license, "MIT");
    assert.equal(manifest.scripts, undefined);
    assert.equal(manifest.devDependencies, undefined);
    assert.ok(manifest.files.includes("dist"));
    assert.ok(entry.entries.size > 0);
    for (const [subpath, conditions] of Object.entries(manifest.exports)) {
      assert.deepEqual(Object.keys(conditions), ["types", "import", "default"], subpath);
      assert.equal(conditions.default, conditions.import, subpath);
      assert.equal(conditions.types, conditions.import.replace(/\.js$/u, ".d.ts"), subpath);
      if (subpath === internalSubpath) {
        assert.equal(conditions.import, "./dist/*.js");
      } else {
        assert.match(conditions.import, /^\.\/dist\/exports\/[a-z]+\.js$/u, subpath);
      }
    }
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      if (name === "zod") {
        // Shared with the application. 4.4.0 is the first version that refuses a missing field.
        assert.equal(version, "^4.4.0", entry.name);
      } else {
        assert.match(version, /^\d+\.\d+\.\d+$/u, `${entry.name}: ${name} is an exact version`);
      }
    }
    const clientPeers = {
      "@pqe-pro/next": { next: ">=16.5.1 <17", react: ">=19.0.0 <20" },
      "@pqe-pro/react": { react: ">=18.3.1 <20" },
      "@pqe-pro/vue": { vue: ">=3.5.47 <4" },
      "@pqe-pro/angular": { "@angular/core": ">=22.3.2 <23" },
    };
    assert.deepEqual(manifest.peerDependencies, clientPeers[entry.name]);
    // sideEffects: false is declared exactly where no owned module runs top-level statements.
    const effectful = [];
    for (const path of entry.owned) {
      const source = ts.createSourceFile(
        path,
        await readFile(join(root, path), "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      if (
        source.statements.some(
          (statement) =>
            ts.isExpressionStatement(statement) ||
            ts.isIfStatement(statement) ||
            ts.isForStatement(statement) ||
            ts.isTryStatement(statement),
        )
      ) {
        effectful.push(path);
      }
    }
    assert.equal(
      manifest.sideEffects,
      effectful.length ? undefined : false,
      `${entry.name}: sideEffects with top-level statements in ${effectful.join(", ")}`,
    );
  }
});

test("workspace lock entries and local links match every package manifest", () => {
  const { packages } = analysis.lock;
  for (const { directory, name, manifest } of analysis.packages) {
    const path = `packages/${directory}`;
    const locked = packages[path];
    assert.ok(locked, path);
    assert.equal(locked.name, name, path);
    assert.equal(locked.version, manifest.version, path);
    assert.deepEqual(locked.dependencies ?? {}, manifest.dependencies ?? {}, path);
    assert.deepEqual(locked.peerDependencies ?? {}, manifest.peerDependencies ?? {}, path);
    const link = packages[`node_modules/${name}`];
    assert.equal(link?.link, true, name);
    assert.equal(link.resolved, path, name);
  }
});

test("third-party dependencies are the tested lockfile versions, exact except for zod", () => {
  assert.deepEqual(sharedRanges, { zod: "^4.4.0" });
  for (const entry of analysis.packages) {
    for (const name of entry.thirdPartyDependencies) {
      const locked = analysis.lock.packages[`node_modules/${name}`].version;
      if (name === "zod") {
        const [major, minor] = locked.split(".").map(Number);
        assert.ok(major === 4 && minor >= 4, `the tested zod ${locked} is inside the range`);
      } else {
        assert.equal(entry.manifest.dependencies[name], locked);
      }
    }
    // The packages check these versions at import, so each package with the driver names them.
    if (entry.thirdPartyDependencies.includes("pg")) {
      for (const part of driverParts.pg) {
        assert.ok(entry.thirdPartyDependencies.includes(part), `${entry.name}: ${part}`);
      }
    }
    const closure = lockClosure(analysis.lock, entry.thirdPartyDependencies);
    for (const info of closure.values()) {
      assert.notEqual(info.dev, true);
    }
  }
  assert.deepEqual(
    [...lockClosure(analysis.lock, ["pg"]).keys()].filter((path) => path.includes("pg-")).sort(),
    [
      "node_modules/pg-cloudflare",
      "node_modules/pg-connection-string",
      "node_modules/pg-int8",
      "node_modules/pg-pool",
      "node_modules/pg-protocol",
      "node_modules/pg-types",
    ],
  );
});

/** A minimal workspace with its own src, manifests and lockfile, for negative rule checks. */
async function fixture({ files, manifests }) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-package-boundaries-")));
  await writeFile(join(directory, "package.json"), JSON.stringify({ private: true }));
  await writeFile(
    join(directory, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/zod": { version: "4.6.7" },
        "node_modules/jose": { version: "6.2.13" },
        "node_modules/pg": { version: "8.23.1" },
      },
    }),
  );
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  for (const [name, manifest] of Object.entries(manifests)) {
    await mkdir(join(directory, "packages", name), { recursive: true });
    await writeFile(
      join(directory, "packages", name, "package.json"),
      JSON.stringify({ name: `@pqe-pro/${name}`, version: "0.1.0", ...manifest }),
    );
  }
  return directory;
}

const entry = (name) => ({
  ".": {
    types: `./dist/exports/${name}.d.ts`,
    import: `./dist/exports/${name}.js`,
    default: `./dist/exports/${name}.js`,
  },
});
const internal = {
  [internalSubpath]: { types: "./dist/*.d.ts", import: "./dist/*.js", default: "./dist/*.js" },
};
const definitions = [
  { directory: "core", platform: "neutral" },
  { directory: "left", platform: "node" },
  { directory: "right", platform: "neutral" },
];

async function violationsOf(files, manifests) {
  return analyzePackages(await fixture({ files, manifests }), definitions).violations;
}

const validFiles = {
  "src/exports/core.ts": 'export { value } from "../shared/value.ts";\n',
  "src/shared/value.ts": "export const value = 1;\n",
  "src/exports/left.ts": 'export { value } from "../shared/value.ts";\n',
  "src/exports/right.ts": "export const right = 2;\n",
};
const validManifests = {
  core: { exports: { ...entry("core"), ...internal } },
  left: { exports: entry("left"), dependencies: { "@pqe-pro/core": "0.1.0" } },
  right: { exports: entry("right") },
};

test("the fixture workspace passes before each rule is broken", async () => {
  assert.deepEqual(await violationsOf(validFiles, validManifests), []);
});

test("a module shared by unrelated packages is refused unless core owns it", async () => {
  const violations = await violationsOf(
    {
      ...validFiles,
      "src/exports/left.ts": 'export { helper } from "../shared/helper.ts";\n',
      "src/exports/right.ts": 'export { helper } from "../shared/helper.ts";\n',
      "src/shared/helper.ts": "export const helper = 3;\n",
    },
    { ...validManifests, left: { exports: entry("left") } },
  );
  assert.ok(
    violations.some((item) =>
      item.startsWith("src/shared/helper.ts: reached by @pqe-pro/left, @pqe-pro/right"),
    ),
    violations.join("\n"),
  );
});

test("an import of a sibling's module needs a direct declared dependency", async () => {
  const violations = await violationsOf(
    {
      ...validFiles,
      "src/exports/left.ts":
        'export { value } from "../shared/value.ts";\nexport { only } from "../left/only.ts";\n',
      "src/left/only.ts": "export const only = 4;\n",
      "src/exports/right.ts":
        'export { value } from "../shared/value.ts";\nexport { only } from "../left/only.ts";\n',
    },
    {
      ...validManifests,
      left: {
        exports: { ...entry("left"), ...internal },
        dependencies: { "@pqe-pro/core": "0.1.0" },
      },
      right: { exports: entry("right"), dependencies: { "@pqe-pro/left": "0.1.0" } },
    },
  );
  assert.deepEqual(violations, [
    "@pqe-pro/right: src/exports/right.ts imports src/shared/value.ts of undeclared @pqe-pro/core",
  ]);
});

test("a browser package reaching a Node built-in is refused", async () => {
  const violations = await violationsOf(
    { ...validFiles, "src/exports/right.ts": 'import "node:fs";\nexport const right = 2;\n' },
    validManifests,
  );
  assert.ok(
    violations.includes(
      "@pqe-pro/right: reaches Node built-in node:fs through src/exports/right.ts",
    ),
    violations.join("\n"),
  );
});

test("an undeclared or inexact third-party dependency is refused", async () => {
  const undeclared = await violationsOf(
    { ...validFiles, "src/exports/right.ts": 'export { z } from "zod";\n' },
    validManifests,
  );
  assert.ok(
    undeclared.includes("@pqe-pro/right: src/exports/right.ts imports undeclared dependency zod"),
    undeclared.join("\n"),
  );
  const inexact = await violationsOf(
    { ...validFiles, "src/exports/right.ts": 'export { jwtVerify } from "jose";\n' },
    { ...validManifests, right: { exports: entry("right"), dependencies: { jose: "^6.2.13" } } },
  );
  assert.ok(
    inexact.some((item) => item.includes("is not the exact locked version 6.2.13")),
    inexact.join("\n"),
  );
});

test("zod has the one range that applications can share, and no other", async () => {
  const violationsWith = async (range) =>
    await violationsOf(
      { ...validFiles, "src/exports/right.ts": 'export { string } from "zod";\n' },
      { ...validManifests, right: { exports: entry("right"), dependencies: { zod: range } } },
    );
  assert.ok(!(await violationsWith("^4.4.0")).some((item) => item.includes("zod")));
  for (const range of ["4.6.7", "^4.3.0", "^4.6.7", ">=4.4.0"]) {
    assert.ok(
      (await violationsWith(range)).includes(`@pqe-pro/right: zod@${range} is not ^4.4.0`),
      range,
    );
  }
});

test("a package with the PostgreSQL driver has to name the parts that are checked at import", async () => {
  const violations = await violationsOf(
    { ...validFiles, "src/exports/right.ts": 'export { Client } from "pg";\n' },
    { ...validManifests, right: { exports: entry("right"), dependencies: { pg: "8.23.1" } } },
  );
  for (const part of ["pg-pool", "pg-protocol"]) {
    assert.ok(
      violations.includes(`@pqe-pro/right: does not declare the checked driver part ${part}`),
      violations.join("\n"),
    );
  }
});

test("reference applications and lab modules are refused from every package", async () => {
  const violations = await violationsOf(
    {
      ...validFiles,
      "src/exports/right.ts":
        'export { runtime } from "../reference/runtime.ts";\nexport { lab } from "../server/app.ts";\n',
      "src/reference/runtime.ts": "export const runtime = 1;\n",
      "src/server/app.ts": "export const lab = 1;\n",
    },
    validManifests,
  );
  assert.ok(
    violations.includes(
      "@pqe-pro/right: reaches reference application module src/reference/runtime.ts",
    ),
    violations.join("\n"),
  );
  assert.ok(
    violations.includes("@pqe-pro/right: reaches lab module src/server/app.ts"),
    violations.join("\n"),
  );
});

test("the internal subpath is exported exactly by packages that siblings import", async () => {
  const violations = await violationsOf(validFiles, {
    ...validManifests,
    core: { exports: entry("core") },
    right: { exports: { ...entry("right"), ...internal } },
  });
  assert.ok(violations.some((item) => item.startsWith("@pqe-pro/core: ./internal/*")));
  assert.ok(violations.some((item) => item.startsWith("@pqe-pro/right: ./internal/*")));
});
