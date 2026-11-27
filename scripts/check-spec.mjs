import { readFile, mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
const file = "docs/Progressive-Query-Engine-Production-Design.md";
const source = await readFile(file, "utf8");
const blocks = [...source.matchAll(/^```([^\n]*)\n([\s\S]*?)^```\s*$/gmu)];
if ([...source.matchAll(/^```/gmu)].length !== blocks.length * 2) {
  throw new Error("Unbalanced code fences");
}
for (const block of blocks) {
  if (block[1] === "json") {
    JSON.parse(block[2]);
  }
}
const anchors = [...source.matchAll(/<a id="([^"]+)"/gu)].map((match) => match[1]);
if (new Set(anchors).size !== 37) {
  throw new Error("Anchor drift");
}
for (const link of source.matchAll(/\]\(#([^)]+)\)/gu)) {
  if (!anchors.includes(link[1])) {
    throw new Error(`Broken link ${link[1]}`);
  }
}
const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gmu, "");
if (/[А-Яа-яЁё]/u.test(prose)) {
  throw new Error("Specification prose must be English");
}
const directory = resolve(".runtime/spec-check");
await mkdir(directory, { recursive: true });
const extract = (anchor, language) => {
  const section = source.split(`<a id="${anchor}"></a>`)[1];
  const block = section?.match(new RegExp("^```" + language + "\\n([\\s\\S]*?)^```\\s*$", "mu"));
  if (!block?.[1]) {
    throw new Error(`Missing appendix ${anchor}`);
  }
  return block[1];
};
await writeFile(`${directory}/contracts.ts`, extract("appendix-a", "ts"));
await writeFile(`${directory}/byte-parser.ts`, extract("appendix-b", "ts"));
await writeFile(`${directory}/parser.test.mjs`, extract("appendix-d", "js"));
await writeFile(`${directory}/package.json`, '{"type":"module"}\n');
const compiler = resolve("node_modules/typescript/bin/tsc");
const compiled = spawnSync(
  process.execPath,
  [
    compiler,
    "--ignoreConfig",
    "contracts.ts",
    "byte-parser.ts",
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "--lib",
    "ES2023,DOM",
    "--strict",
    "--noUncheckedIndexedAccess",
    "--exactOptionalPropertyTypes",
    "--useUnknownInCatchVariables",
    "--noImplicitOverride",
    "--noFallthroughCasesInSwitch",
    "--noUnusedLocals",
    "--noUnusedParameters",
    "--verbatimModuleSyntax",
    "--declaration",
    "--outDir",
    "compiled",
  ],
  { cwd: directory, stdio: "inherit" },
);
if (compiled.status !== 0) {
  process.exit(compiled.status ?? 1);
}
const tests = spawnSync(process.execPath, ["--test", "parser.test.mjs"], {
  cwd: directory,
  stdio: "inherit",
});
if (tests.status !== 0) {
  process.exit(tests.status ?? 1);
}
process.stdout.write(
  `[pqe] English specification: ${blocks.length} fences, 37 anchors, valid JSON; appendix types/parser passed\n`,
);
