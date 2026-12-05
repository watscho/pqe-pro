import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceManifest } from "../../scripts/qualification/plan.mjs";
import { artifactFileHashes } from "../../scripts/qualification/file-hashes.mjs";

test("source freeze ignores only generated dependencies and Finder metadata while preserving code and hidden guard drift", async () => {
  const original = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "pqe-source-freeze-"));
  try {
    for (const directory of ["src", "tests", "scripts", "infra", "ops", ".github", "docs"]) {
      await mkdir(join(root, directory));
    }
    for (const path of [
      "docs/Progressive-Query-Engine-Production-Design.md",
      "README.md",
      "NOTICE.md",
    ]) {
      await writeFile(join(root, path), "English synthetic source contract\n");
    }
    await writeFile(join(root, "src/engine.ts"), "export const value = 1;\n");
    await writeFile(join(root, "package.json"), "{}\n");
    process.chdir(root);
    const baseline = await sourceManifest();
    await writeFile("scripts/.DS_Store", "Reconstructible Finder metadata");
    await mkdir("tests/node_modules");
    await writeFile("tests/node_modules/generated.js", "Generated dependency bytes");
    assert.deepEqual(await sourceManifest(), baseline);
    await writeFile("src/engine.ts", "export const value = 2;\n");
    assert.notEqual((await sourceManifest()).sha256, baseline.sha256);
    await writeFile("src/engine.ts", "export const value = 1;\n");
    for (const name of [
      ".prettierignore",
      ".editorconfig",
      ".npmrc",
      ".nvmrc",
      "playwright.config.ts",
    ]) {
      await writeFile(name, "Changed qualification input\n");
      assert.notEqual((await sourceManifest()).sha256, baseline.sha256);
      await unlink(name);
      assert.deepEqual(await sourceManifest(), baseline);
    }
    for (const name of [
      "AGENTS.md",
      "docs/PQE-PRO-Implementation-Plan.md",
      "docs/PRO-Acceptance-Matrix.md",
      "docs/implementation-status.md",
      "docs/qualification/state.md",
    ]) {
      await mkdir(join(root, "docs/qualification"), { recursive: true });
      await writeFile(name, "Instruction or status text\n");
      assert.deepEqual(await sourceManifest(), baseline);
      await unlink(name);
    }
    for (const name of [
      "README.md",
      "NOTICE.md",
      "docs/Progressive-Query-Engine-Production-Design.md",
    ]) {
      await writeFile(name, "Changed packaged or executed document\n");
      assert.notEqual((await sourceManifest()).sha256, baseline.sha256);
      await writeFile(name, "English synthetic source contract\n");
    }
    await writeFile("scripts/.guard.json", '{"required":true}\n');
    assert.notEqual((await sourceManifest()).sha256, baseline.sha256);
  } finally {
    process.chdir(original);
    await rm(root, { recursive: true });
  }
});

test("artifact integrity excludes Finder metadata while binding every code and hidden configuration byte", async () => {
  const root = await mkdtemp(join(tmpdir(), "pqe-artifact-hashes-"));
  try {
    await mkdir(join(root, "runtime"));
    await writeFile(join(root, "runtime/entrypoint.mjs"), "export {};\n");
    await writeFile(join(root, ".dockerignore"), "**\n!runtime/**\n**/.DS_Store\n");
    const baseline = await artifactFileHashes(root);
    await writeFile(join(root, ".DS_Store"), "Ambient root metadata");
    await writeFile(join(root, "runtime/.DS_Store"), "Ambient nested metadata");
    assert.deepEqual(await artifactFileHashes(root), baseline);
    await writeFile(join(root, "runtime/entrypoint.mjs"), "export const changed = true;\n");
    assert.notDeepEqual(await artifactFileHashes(root), baseline);
    await writeFile(join(root, "runtime/entrypoint.mjs"), "export {};\n");
    await writeFile(join(root, ".dockerignore"), "Changed configuration\n");
    assert.notDeepEqual(await artifactFileHashes(root), baseline);
  } finally {
    await rm(root, { recursive: true });
  }
});
