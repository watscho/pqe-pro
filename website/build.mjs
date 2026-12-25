import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, basename } from "node:path";
import ts from "typescript";
import { typeExamples } from "./type-examples.mjs";
import { meanings, risks, failures, examples, routes } from "./reference.mjs";
import { describe, checkExamples, internalBases } from "./compiler.mjs";

const read = (file) => readFileSync(file, "utf8");
const root = JSON.parse(read("package.json"));
// Up to 0.8.0, npm does not install the siblings of a package by itself (docs/adr/014-one-copy-of-zod.md),
// so the commands list the full PQE dependency tree, including transitive siblings.
function installList(folder) {
  const names = new Set();
  function visit(directory) {
    const pkg = JSON.parse(read("packages/" + directory + "/package.json"));
    if (names.has(pkg.name)) {
      return;
    }
    names.add(pkg.name);
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (dep.startsWith("@pqe-pro/")) {
        visit(dep.slice("@pqe-pro/".length));
      }
    }
  }
  visit(folder);
  return Array.from(names, (name) => name + "@" + root.version).join(" ");
}
const entries = [];
for (const folder of readdirSync("packages", { withFileTypes: true })) {
  if (!folder.isDirectory()) {
    continue;
  }
  const pkg = JSON.parse(read(`packages/${folder.name}/package.json`));
  for (const [path, target] of Object.entries(pkg.exports)) {
    if (path.startsWith("./internal/")) {
      continue;
    }
    const name = pkg.name.slice("@pqe-pro/".length) + path.slice(1);
    entries.push({
      name,
      description: pkg.description,
      install: installList(folder.name),
      peers: pkg.peerDependencies,
      file: "src/exports/" + basename(target.types).replace(".d.ts", ".ts"),
    });
  }
}

// Emit declarations in memory so the reference works on a clean checkout.
const config = ts.getParsedCommandLineOfConfigFile(
  resolve("tsconfig.package.json"),
  { emitDeclarationOnly: true },
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw Error(String(d.messageText));
    },
  },
);
const program = ts.createProgram(
  entries.map((e) => e.file),
  config.options,
);
const checker = program.getTypeChecker();
const declarations = new Map();
const printer = ts.createPrinter();
const emission = program.emit(undefined, (path, body, bom, error, sources) => {
  const file = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true);
  const members = new Map();
  for (const node of file.statements) {
    const name = ts.isVariableStatement(node)
      ? node.declarationList.declarations[0].name.getText()
      : node.name?.getText();
    if (!name) {
      continue;
    }
    let publicNode = node;
    if (ts.isClassDeclaration(node)) {
      publicNode = ts.factory.updateClassDeclaration(
        node,
        node.modifiers,
        node.name,
        node.typeParameters,
        node.heritageClauses,
        node.members.filter(
          (m) =>
            !m.name?.getText().startsWith("#") &&
            !(
              ts.getCombinedModifierFlags(m) &
              (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)
            ),
        ),
      );
    }
    const code = printer.printNode(ts.EmitHint.Unspecified, publicNode, file);
    members.set(name, [members.get(name), code].filter(Boolean).join("\n"));
  }
  declarations.set(sources[0].fileName, members);
});
if (emission.emitSkipped || emission.diagnostics.length) {
  throw Error(ts.formatDiagnostics(emission.diagnostics, ts.createCompilerHost(config.options)));
}
for (const entry of entries) {
  const source = program.getSourceFile(entry.file);
  entry.items = checker
    .getExportsOfModule(checker.getSymbolAtLocation(source))
    .map((symbol) => {
      const target =
        symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const declaration = target.declarations[0];
      const file = declaration.getSourceFile();
      const code = [declaration, ...internalBases(checker, declaration)]
        .map((d) =>
          declarations
            .get(d.getSourceFile().fileName)
            ?.get(d === declaration ? target.name : d.name.text),
        )
        .join("\n\n");
      if (!code) {
        throw Error("Missing declaration for " + symbol.name);
      }
      const line = file.getLineAndCharacterOfPosition(declaration.getStart()).line + 1;
      return {
        name: symbol.name,
        ...describe(checker, target),
        type: !(target.flags & ts.SymbolFlags.Value),
        code,
        source: file.fileName.slice(file.fileName.lastIndexOf("src/")) + "#L" + line,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
const original = read("packages/README.md")
  .split(/^## /m)
  .slice(2)
  .map((section) => {
    const [title, ...lines] = section.split("\n");
    return { title, body: lines.join("\n").trim() };
  });
// Embed the executable files directly so Copy always returns the tested program.
const cookbook = read("website/guides.md").replace(
  /\[Run this example\]\(\.\.\/examples\/docs\/(stream|telemetry|budget)\.mjs\)/g,
  (_, name) => {
    const pkg = name === "budget" ? "coordination" : "core";
    const schema =
      name === "stream"
        ? ' "zod@' + JSON.parse(read("packages/core/package.json")).dependencies.zod + '"'
        : "";
    return [
      "```sh",
      "npm init -y &&",
      "npm install --prefer-online --registry=https://registry.npmjs.org --ignore-scripts " +
        installList(pkg) +
        schema +
        " &&",
      "node --input-type=module <<'JS'",
      read("examples/docs/" + name + ".mjs").trim(),
      "JS",
      "```",
    ].join("\n");
  },
);
const extra = cookbook
  .split(/^# (?=[A-Z][^\n]+\n\n)/m)
  .slice(1)
  .map((section) => {
    const [title, ...lines] = section.split("\n");
    return { title, body: lines.join("\n").trim() };
  });
checkExamples(entries, config.options, original.map((g) => g.body).join("\n") + "\n" + cookbook);
// The raw engine and its short form come first, then the cookbook and the remaining topics.
const guides = [extra[0], ...original.slice(0, 2), ...extra.slice(1), ...original.slice(2)];
const board = read("examples/board/README.md")
  .split("## Run it")[1]
  .split("In the repository")[0]
  .trim();
const out = "artifacts/site";
mkdirSync(out, { recursive: true });
for (const page of ["index", "docs"]) {
  const data =
    page === "docs"
      ? {
          entries,
          guides,
          board,
          meanings,
          risks,
          failures,
          examples: { ...examples, ...typeExamples },
          routes,
        }
      : {};
  const html = read("website/template.html")
    .replace(
      "{{title}}",
      page === "docs" ? "Documentation · PQE" : "PQE · Progressive Query Engine",
    )
    .replace("{{content}}", () => read("website/" + page + ".html"))
    .replaceAll("{{version}}", root.version)
    .replace("{{style}}", () => read("website/site.css"))
    // The quick start installs Board from npm, so it has to show the released sources.
    .replace("{{script}}", () => read("website/site.mjs").replaceAll("{{version}}", root.version))
    .replace("{{data}}", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
  writeFileSync(out + "/" + page + ".html", html);
}
console.log(
  out,
  entries.length,
  "entry points,",
  entries.reduce((n, e) => n + e.items.length, 0),
  "exports",
);
