import ts from "typescript";
import { rm, readFile, writeFile, readdir, lstat, mkdir } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { assertNoLabModules } from "./library-graph.mjs";
import { analyzePackages, scope } from "./packages.mjs";

async function refuseSymlink(path) {
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      throw new Error(`DIST_MUST_NOT_BE_A_SYMLINK: ${path}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

// Refuse a package graph that would duplicate or leak code before anything is deleted or compiled.
const graph = analyzePackages(process.cwd());
if (graph.violations.length) {
  throw new Error(`PACKAGE_BOUNDARY_VIOLATIONS:\n${graph.violations.join("\n")}`);
}

const output = resolve("dist");
await refuseSymlink(output);
for (const entry of graph.packages) {
  await refuseSymlink(resolve("packages", entry.directory, "dist"));
}
await rm(output, { recursive: true, force: true });
for (const entry of graph.packages) {
  await rm(resolve("packages", entry.directory, "dist"), { recursive: true, force: true });
}
const file = ts.readConfigFile("tsconfig.package.json", ts.sys.readFile);
if (file.error) {
  throw new Error(ts.flattenDiagnosticMessageText(file.error.messageText, "\n"));
}
const parsed = ts.parseJsonConfigFileContent(file.config, ts.sys, process.cwd());
const program = ts.createProgram(parsed.fileNames, parsed.options);
const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
const ownedSources = program
  .getSourceFiles()
  .filter((source) => source.fileName.startsWith(resolve("src") + "/"));
assertNoLabModules(
  program
    .getSourceFiles()
    .filter((source) => !program.isSourceFileFromExternalLibrary(source))
    .map((source) => resolve(source.fileName)),
  process.cwd(),
);
if (diagnostics.length) {
  process.stderr.write(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => "\n",
    }),
  );
  process.exitCode = 1;
} else {
  const result = program.emit();
  if (result.emitSkipped || result.diagnostics.length) {
    throw new Error("DECLARATION_EMIT_FAILED");
  }
  async function rewrite(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await rewrite(path);
      } else if (entry.name.endsWith(".d.ts")) {
        const source = await readFile(path, "utf8");
        // TypeScript rewrites emitted JS imports, but preserves source extensions in declarations.
        const rewritten = source.replace(
          /((?:from\s+|import\s*\()\s*["'][^"']+)\.ts(["'])/gu,
          "$1.js$2",
        );
        await writeFile(path, rewritten);
      }
    }
  }
  await rewrite(output);
  process.stdout.write(
    `[pqe] compiled ${ownedSources.length} production source modules with declarations; test and retired modules excluded\n`,
  );
  await layOutPackages();
}

/** `src/a/b.ts` → `a/b` (the compiled module path without extension). */
function modulePath(source) {
  return source.replace(/^src\//u, "").replace(/\.tsx?$/u, "");
}

/**
 * Copies each package's owned modules out of the single compilation. A relative import of a module
 * owned by another package becomes `<package>/internal/<module>`; every other relative import must
 * stay inside the package.
 */
async function layOutPackages() {
  const sourceOf = new Map();
  for (const path of graph.modules.keys()) {
    sourceOf.set(modulePath(path), path);
  }
  for (const entry of graph.packages) {
    const target = resolve("packages", entry.directory, "dist");
    let files = 0;
    for (const source of [...entry.owned].sort()) {
      const module = modulePath(source);
      for (const extension of [".js", ".d.ts"]) {
        const from = join(output, `${module}${extension}`);
        const text = await readFile(from, "utf8");
        const references = ts
          .preProcessFile(text, true, true)
          .importedFiles.sort((a, b) => b.pos - a.pos);
        let rewritten = text;
        for (const reference of references) {
          const specifier = reference.fileName;
          let replacement = specifier;
          if (specifier.startsWith(".")) {
            const resolved = posix.normalize(posix.join(posix.dirname(module), specifier));
            const imported = sourceOf.get(resolved.replace(/\.js$/u, ""));
            const owner = imported && graph.owners.get(imported);
            if (!owner) {
              throw new Error(`UNOWNED_COMPILED_IMPORT: ${module}${extension} -> ${specifier}`);
            }
            if (owner !== entry.name) {
              if (!entry.packageDependencies.includes(owner)) {
                throw new Error(
                  `UNDECLARED_COMPILED_IMPORT: ${entry.name} ${module}${extension} -> ${owner}`,
                );
              }
              replacement = `${owner}/internal/${modulePath(imported)}`;
            }
          } else if (specifier.startsWith(scope)) {
            throw new Error(`UNEXPECTED_PACKAGE_IMPORT: ${module}${extension} -> ${specifier}`);
          }
          if (replacement !== specifier) {
            // `pos` is the opening quote of the string literal.
            const start = reference.pos + 1;
            const end = start + specifier.length;
            if (rewritten.slice(start, end) !== specifier) {
              throw new Error(`IMPORT_POSITION_MISMATCH: ${module}${extension} -> ${specifier}`);
            }
            rewritten = rewritten.slice(0, start) + replacement + rewritten.slice(end);
          }
        }
        const to = join(target, `${module}${extension}`);
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, rewritten);
        files++;
      }
    }
    await verifyLayout(entry, target);
    process.stdout.write(
      `[pqe] ${entry.name}: ${entry.owned.size} modules, ${files} files in ${relative(process.cwd(), target)}\n`,
    );
  }
}

/** Every relative import resolves inside the package; every package import is declared. */
async function verifyLayout(entry, target) {
  async function visit(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isDirectory()) {
        await visit(path);
        continue;
      }
      const text = await readFile(path, "utf8");
      // The textual pattern backs up the scanner for import types in declarations.
      const specifiers = [
        ...ts.preProcessFile(text, true, true).importedFiles.map((item) => item.fileName),
        ...[...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/gu)].map(
          (match) => match[1],
        ),
      ];
      for (const fileName of specifiers) {
        if (fileName.startsWith(".")) {
          const resolved = resolve(dirname(path), fileName);
          if (!resolved.startsWith(target + "/") || !ts.sys.fileExists(resolved)) {
            throw new Error(`PACKAGE_RELATIVE_IMPORT_ESCAPES: ${path} -> ${fileName}`);
          }
        } else if (fileName.startsWith(scope)) {
          const name = fileName.split("/").slice(0, 2).join("/");
          if (!entry.packageDependencies.includes(name)) {
            throw new Error(`UNDECLARED_PACKAGE_IMPORT: ${path} -> ${fileName}`);
          }
        }
      }
    }
  }
  await visit(target);
  for (const [subpath, conditions] of Object.entries(entry.manifest.exports)) {
    if (subpath.includes("*")) {
      continue;
    }
    for (const value of Object.values(conditions)) {
      if (!ts.sys.fileExists(resolve("packages", entry.directory, value))) {
        throw new Error(`MISSING_PACKAGE_ENTRY: ${entry.name} ${subpath} ${value}`);
      }
    }
  }
}
