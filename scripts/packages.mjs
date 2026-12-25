import { existsSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { labModules } from "./library-graph.mjs";

/**
 * The published packages, in dependency order. Every package is laid out from the single `src`
 * compilation; `packages/<directory>/package.json` is the hand-written manifest and the source of
 * truth for names, entries and dependencies. A `neutral` package must run in a browser, so nothing
 * reachable from its entries may import a Node built-in.
 */
export const workspacePackages = Object.freeze([
  Object.freeze({ directory: "core", platform: "neutral" }),
  Object.freeze({ directory: "node", platform: "node" }),
  Object.freeze({ directory: "oidc", platform: "node" }),
  Object.freeze({ directory: "source-postgres", platform: "node" }),
  Object.freeze({ directory: "source-http", platform: "node" }),
  Object.freeze({ directory: "source-grpc", platform: "node" }),
  Object.freeze({ directory: "source-redis", platform: "node" }),
  Object.freeze({ directory: "source-mysql", platform: "node" }),
  Object.freeze({ directory: "source-mongodb", platform: "node" }),
  Object.freeze({ directory: "coordination", platform: "node" }),
  Object.freeze({ directory: "provider-http", platform: "node" }),
  Object.freeze({ directory: "browser", platform: "neutral" }),
  Object.freeze({ directory: "react", platform: "neutral" }),
  Object.freeze({ directory: "next", platform: "node" }),
  Object.freeze({ directory: "vue", platform: "neutral" }),
  Object.freeze({ directory: "angular", platform: "neutral" }),
]);

/** Subpath through which sibling packages import modules owned by this package. */
export const internalSubpath = "./internal/*";
export const scope = "@pqe-pro/";

/**
 * Third-party dependencies that applications share with the packages, so an application has one
 * copy. The lower bound is a safety limit: before 4.4.0 zod accepts a missing `z.unknown()` field.
 * Every other third-party dependency is exact.
 */
export const sharedRanges = Object.freeze({ zod: "^4.4.0" });

/**
 * Parts of the PostgreSQL driver whose versions the packages check at import, although no module
 * imports them. A package with `pg` declares them, so that npm and pnpm install these versions.
 */
export const driverParts = Object.freeze({ pg: Object.freeze(["pg-pool", "pg-protocol"]) });

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

const toPosix = (path) => path.split(sep).join("/");

/** `pg/package.json` → `pg`, `@scope/name/x` → `@scope/name`. */
export function packageNameOf(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

export function isBuiltin(specifier) {
  return specifier.startsWith("node:") || builtins.has(specifier);
}

/** Maps an export target such as `./dist/exports/server.js` to its source, `src/exports/server.ts`. */
export function sourceOfDistribution(target, exists) {
  const match = /^\.\/dist\/(.+)\.js$/u.exec(target);
  if (!match) {
    return undefined;
  }
  return [`src/${match[1]}.ts`, `src/${match[1]}.tsx`].find(exists);
}

/** The module specifiers of one source file, including type-only and dynamic imports. */
function importsOf(ts, text) {
  return ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName);
}

/**
 * Reads every workspace manifest, walks the source graph from each package's entries and assigns
 * every reachable module to exactly one owning package. Returns the analysis and the list of rule
 * violations; an empty list means the packages can be laid out without duplicated code.
 */
export function analyzePackages(root, definitions = workspacePackages) {
  const ts = createRequire(import.meta.url)("typescript");
  const exists = (path) => existsSync(join(root, path));
  const violations = [];
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const packages = definitions.map((definition) => {
    const manifestPath = join(root, "packages", definition.directory, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const entries = new Map();
    for (const [subpath, conditions] of Object.entries(manifest.exports ?? {})) {
      if (subpath === internalSubpath) {
        continue;
      }
      const source =
        conditions && typeof conditions === "object"
          ? sourceOfDistribution(conditions.import, exists)
          : undefined;
      if (!source) {
        violations.push(`${manifest.name}: entry ${subpath} has no source module`);
        continue;
      }
      entries.set(subpath, source);
    }
    const dependencies = Object.keys(manifest.dependencies ?? {});
    return {
      ...definition,
      name: manifest.name,
      manifest,
      entries,
      packageDependencies: dependencies.filter((name) => name.startsWith(scope)),
      thirdPartyDependencies: dependencies.filter((name) => !name.startsWith(scope)),
      peerDependencies: Object.keys(manifest.peerDependencies ?? {}),
      reachable: new Set(),
    };
  });
  const byName = new Map(packages.map((entry) => [entry.name, entry]));

  // Transitive, reflexive closure of the declared @pqe-pro dependencies.
  const closure = new Map();
  function dependsOn(name, trail = []) {
    if (closure.has(name)) {
      return closure.get(name);
    }
    if (trail.includes(name)) {
      violations.push(`package dependency cycle: ${[...trail, name].join(" -> ")}`);
      return new Set([name]);
    }
    const result = new Set([name]);
    for (const dependency of byName.get(name)?.packageDependencies ?? []) {
      if (!byName.has(dependency)) {
        violations.push(`${name}: depends on unknown workspace package ${dependency}`);
        continue;
      }
      for (const transitive of dependsOn(dependency, [...trail, name])) {
        result.add(transitive);
      }
    }
    closure.set(name, result);
    return result;
  }
  packages.forEach((entry) => dependsOn(entry.name));

  /** Source module → its relative edges and bare specifiers. */
  const modules = new Map();
  function load(path) {
    if (modules.has(path)) {
      return modules.get(path);
    }
    const module = { path, edges: [], builtins: [], thirdParty: [] };
    modules.set(path, module);
    for (const specifier of importsOf(ts, readFileSync(join(root, path), "utf8"))) {
      if (specifier.startsWith(".")) {
        const target = toPosix(relative(root, resolve(root, dirname(path), specifier)));
        if (!exists(target)) {
          violations.push(`${path}: unresolved import ${specifier}`);
          continue;
        }
        module.edges.push(target);
      } else if (isBuiltin(specifier)) {
        module.builtins.push(specifier);
      } else {
        module.thirdParty.push(packageNameOf(specifier));
      }
    }
    return module;
  }

  for (const entry of packages) {
    const pending = [...entry.entries.values()];
    while (pending.length) {
      const path = pending.pop();
      if (entry.reachable.has(path)) {
        continue;
      }
      entry.reachable.add(path);
      pending.push(...load(path).edges);
    }
  }

  const owners = new Map();
  for (const path of modules.keys()) {
    const reachers = packages.filter((entry) => entry.reachable.has(path)).map((e) => e.name);
    const candidates = reachers.filter((candidate) =>
      reachers.every((reacher) => closure.get(reacher).has(candidate)),
    );
    if (candidates.length !== 1) {
      violations.push(
        `${path}: reached by ${reachers.join(", ")} without one common owning package; move it to ${scope}core`,
      );
      continue;
    }
    owners.set(path, candidates[0]);
  }

  const internalTargets = new Set();
  for (const entry of packages) {
    const owned = [...entry.reachable].filter((path) => owners.get(path) === entry.name);
    entry.owned = new Set(owned);
    const usedPackages = new Set();
    const usedThirdParty = new Set();
    for (const path of entry.reachable) {
      const module = modules.get(path);
      if (!path.startsWith("src/")) {
        violations.push(`${entry.name}: reaches ${path} outside src`);
      }
      if (/^src\/(?:reference|reference-control|reference-provider)\//u.test(path)) {
        violations.push(`${entry.name}: reaches reference application module ${path}`);
      }
      if (labModules([join(root, path)], root).length) {
        violations.push(`${entry.name}: reaches lab module ${path}`);
      }
      if (entry.platform === "neutral" && module.builtins.length) {
        violations.push(
          `${entry.name}: reaches Node built-in ${module.builtins.join(", ")} through ${path}`,
        );
      }
    }
    for (const path of owned) {
      const module = modules.get(path);
      for (const target of module.edges) {
        const owner = owners.get(target);
        if (!owner || owner === entry.name) {
          continue;
        }
        usedPackages.add(owner);
        internalTargets.add(owner);
        if (!entry.packageDependencies.includes(owner)) {
          violations.push(`${entry.name}: ${path} imports ${target} of undeclared ${owner}`);
        }
      }
      for (const name of module.thirdParty) {
        usedThirdParty.add(name);
        if (name.startsWith(scope)) {
          violations.push(`${entry.name}: ${path} imports ${name} by package name`);
        } else if (
          !entry.thirdPartyDependencies.includes(name) &&
          !entry.peerDependencies.includes(name)
        ) {
          violations.push(`${entry.name}: ${path} imports undeclared dependency ${name}`);
        }
      }
    }
    for (const name of entry.packageDependencies) {
      if (!usedPackages.has(name)) {
        violations.push(`${entry.name}: declares unused dependency ${name}`);
      }
      const version = entry.manifest.dependencies[name];
      if (version !== byName.get(name)?.manifest.version) {
        violations.push(`${entry.name}: ${name}@${version} is not the workspace version`);
      }
    }
    const parts = Object.entries(driverParts).flatMap(([driver, names]) =>
      entry.thirdPartyDependencies.includes(driver) ? names : [],
    );
    for (const name of parts) {
      if (!entry.thirdPartyDependencies.includes(name)) {
        violations.push(`${entry.name}: does not declare the checked driver part ${name}`);
      }
    }
    for (const name of [...entry.thirdPartyDependencies, ...entry.peerDependencies]) {
      if (!usedThirdParty.has(name) && !parts.includes(name)) {
        violations.push(`${entry.name}: declares unused dependency ${name}`);
      }
    }
    for (const name of entry.thirdPartyDependencies) {
      const locked = lock.packages?.[`node_modules/${name}`]?.version;
      const declared = entry.manifest.dependencies[name];
      if (Object.hasOwn(sharedRanges, name)) {
        if (declared !== sharedRanges[name]) {
          violations.push(`${entry.name}: ${name}@${declared} is not ${sharedRanges[name]}`);
        }
      } else if (declared !== locked) {
        violations.push(
          `${entry.name}: ${name}@${declared} is not the exact locked version ${locked}`,
        );
      }
    }
  }
  for (const entry of packages) {
    const exported = Object.hasOwn(entry.manifest.exports ?? {}, internalSubpath);
    if (internalTargets.has(entry.name) !== exported) {
      violations.push(
        `${entry.name}: ${internalSubpath} must be exported exactly when a sibling imports its modules`,
      );
    }
  }
  return { packages, byName, modules, owners, closure, lock, violations };
}

/** Third-party lockfile entries reachable from `names`, resolved as Node would from the root. */
export function lockClosure(lock, names) {
  const selected = new Map();
  function locate(from, name) {
    let base = from;
    for (;;) {
      const candidate = `${base ? `${base}/` : ""}node_modules/${name}`;
      if (lock.packages[candidate]) {
        return candidate;
      }
      if (!base) {
        return undefined;
      }
      const index = base.lastIndexOf("/node_modules/");
      base = index === -1 ? "" : base.slice(0, index);
    }
  }
  const pending = names.map((name) => ["", name, false]);
  while (pending.length) {
    const [from, name, optional] = pending.pop();
    const path = locate(from, name);
    if (!path) {
      if (optional) {
        continue;
      }
      throw new Error(`RUNTIME_DEPENDENCY_NOT_LOCKED: ${name}`);
    }
    if (selected.has(path)) {
      continue;
    }
    const info = lock.packages[path];
    selected.set(path, info);
    for (const dependency of Object.keys(info.dependencies ?? {})) {
      pending.push([path, dependency, false]);
    }
    for (const dependency of Object.keys(info.optionalDependencies ?? {})) {
      pending.push([path, dependency, true]);
    }
  }
  return new Map([...selected].sort(([a], [b]) => a.localeCompare(b)));
}
