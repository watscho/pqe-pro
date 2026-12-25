import { readdir, readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import ts from "typescript";

const nodeModules = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
// An explicit root lets tests check the rules against negative fixtures.
const sourceRoot = resolve(process.argv[2] ?? "src");
// The contexts that register queries with the engine.
const consumers = ["catalog", "work-items"];

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? sourceFiles(path) : [path];
    }),
  );

  return paths.flat();
}

function dependencies(file, source) {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const imports = [];

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push(node.moduleSpecifier.text);
    }

    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteral(argument)) {
        imports.push(argument.text);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(parsed);
  return imports;
}

function checkDependency(file, target) {
  const imported = target.startsWith(".") ? resolve(file, "..", target) : target;
  if (imported.startsWith(resolve(sourceRoot, "../tests") + "/")) {
    throw new Error(`Production dependency on test code: ${file} -> ${target}`);
  }
  const nodeDependency = nodeModules.has(target) || target.startsWith("node:");
  const reactDependency = /^(?:react|react-dom)(?:\/|$)/u.test(target);

  if (
    file.includes("/domain/") &&
    (nodeDependency ||
      reactDependency ||
      /\/(?:application|infrastructure|presentation|server|web|protocol)\//u.test(imported))
  ) {
    throw new Error(`Outward domain dependency: ${file} -> ${target}`);
  }

  if (
    file.includes("/application/") &&
    (nodeDependency ||
      reactDependency ||
      /\/(?:infrastructure|presentation|server|web)\//u.test(imported))
  ) {
    throw new Error(`Concrete dependency in application: ${file} -> ${target}`);
  }

  if (
    file.startsWith(join(sourceRoot, "telemetry") + "/") &&
    (nodeDependency ||
      reactDependency ||
      /\/(?:infrastructure|presentation|server|web)\//u.test(imported) ||
      /\/src\/(?:catalog|work-items|provider|reference-provider|reference-control|reference)\//u.test(
        imported,
      ))
  ) {
    throw new Error(`Outward telemetry dependency: ${file} -> ${target}`);
  }

  // Shared code serves every context, so it may import only packages, Node and other shared code.
  const shared = join(sourceRoot, "shared") + "/";
  if (
    file.startsWith(shared) &&
    imported.startsWith(sourceRoot + "/") &&
    !imported.startsWith(shared)
  ) {
    const layer = file.startsWith(join(shared, "application") + "/")
      ? "application"
      : "infrastructure";
    throw new Error(`Shared ${layer} depends on a context: ${file} -> ${target}`);
  }

  // A consumer uses the engine through its domain and application code, and knows no other consumer.
  const consumer = consumers.find((name) => file.startsWith(join(sourceRoot, name) + "/"));
  if (
    consumer !== undefined &&
    [
      join("execution", "infrastructure"),
      join("execution", "presentation"),
      ...consumers.filter((name) => name !== consumer),
    ].some((path) => imported.startsWith(join(sourceRoot, path) + "/"))
  ) {
    throw new Error(`Consumer depends on an adapter or another consumer: ${file} -> ${target}`);
  }

  if (
    file.startsWith(join(sourceRoot, "execution") + "/") &&
    /\/(?:catalog|work-items|provider|reference-provider|reference-control|reference)\//u.test(
      imported,
    )
  ) {
    throw new Error(`Execution depends on a reference domain: ${file} -> ${target}`);
  }
}

for (const file of await sourceFiles(sourceRoot)) {
  if (!/\.tsx?$/u.test(file)) {
    continue;
  }

  const source = await readFile(file, "utf8");
  for (const target of dependencies(file, source)) {
    checkDependency(file, target);
  }
}

process.stdout.write("[pqe] domain/application dependency boundaries passed, including TSX\n");
