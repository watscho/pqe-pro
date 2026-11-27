import ts from "typescript";
import { rm, readFile, writeFile, readdir, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
const output = resolve("dist");
try {
  if ((await lstat(output)).isSymbolicLink()) {
    throw new Error("DIST_MUST_NOT_BE_A_SYMLINK");
  }
} catch (error) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}
await rm(output, { recursive: true, force: true });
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
const forbidden = ownedSources.filter((source) =>
  /\/(?:server|web)\/|lab-identities|fixture-catalog|local-postgres|local-fleet|http-delivery|\/protocol\/(?:lab|catalog|reducer)\.ts$/u.test(
    source.fileName,
  ),
);
if (forbidden.length) {
  throw new Error(
    "LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH: " +
      forbidden.map((source) => source.fileName).join(","),
  );
}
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
    `[pqe] compiled ${ownedSources.length} production source modules with declarations; lab graph excluded\n`,
  );
}
