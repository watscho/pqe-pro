import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile, access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "../..");

// The npm page of every package shows packages/README.md, and the page of the repository README.md,
// so their examples must compile against the built declarations exactly as a consumer imports them.
// Needs `npm run build:library` first (`npm run check` and `npm run typecheck` run it).
for (const document of ["README.md", "packages/README.md"]) {
  test(`the examples of ${document} type-check against the package declarations`, async () => {
    await typeCheckExamples(document);
  });
}

async function typeCheckExamples(document) {
  await access(join(root, "packages/core/dist/exports/server.d.ts")).catch(() => {
    throw new Error("PACKAGE_DECLARATIONS_MISSING: run npm run build:library first");
  });
  const readme = await readFile(join(root, document), "utf8");
  const blocks = [...readme.matchAll(/```(ts|tsx)\n(.*?)```/gsu)];
  assert.ok(blocks.length >= 3, `${document} carries the contract, server and React examples`);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-readme-")));
  try {
    await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");
    await writeFile(join(directory, "package.json"), '{"type":"module"}\n');
    const files = [];
    for (const [, language, code] of blocks) {
      // Each example names its file in a first-line comment, for example `// server.ts`.
      const named = /^\/\/ ([a-z][a-z0-9-]*\.tsx?)\b/u.exec(code)?.[1];
      const file = named ?? `example-${files.length}.${language}`;
      files.push(file);
      await writeFile(join(directory, file), code);
    }
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, "tsconfig.json"),
        compilerOptions: {
          lib: ["ES2023", "DOM", "DOM.Iterable"],
          types: ["node"],
          jsx: "react-jsx",
          noEmit: true,
          rootDir: ".",
        },
        include: files,
      }),
    );
    try {
      await run(join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], { cwd: directory });
    } catch (error) {
      assert.fail(`The examples of ${document} do not type-check:\n${error.stdout}${error.stderr}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
