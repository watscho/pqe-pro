// Installs examples/board from the packed @pqe-pro tarballs (`npm run pack:private` first), builds it
// and runs its smoke test, all on the Node that runs this script. Kept free of syntax and APIs newer
// than the oldest Node the packages claim, so the CI matrix can run it on that Node.
//
//   node scripts/test-example.mjs [--node <binary>]...
//
// Each --node runs the smoke test once more on another Node binary, reusing the same build.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("..", import.meta.url));
const extraNodes = [];
for (let index = 2; index < process.argv.length; index += 2) {
  assert.equal(process.argv[index], "--node", "usage: test-example.mjs [--node <binary>]...");
  assert.ok(process.argv[index + 1], "--node needs a binary");
  extraNodes.push(resolve(process.argv[index + 1]));
}

const packed = JSON.parse(
  await readFile(join(repository, ".runtime/latest-packages.json"), "utf8"),
);
const rootVersion = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).version;
const source = join(repository, "examples/board");
const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
const directory = await realpath(await mkdtemp(join(tmpdir(), "pqe-example-")));
const options = { cwd: directory, maxBuffer: 16 * 1024 * 1024, timeout: 300000 };
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

try {
  await cp(source, directory, {
    recursive: true,
    filter: (path) => !/[\\/](node_modules|dist)(?:[\\/]|$)/u.test(path.slice(source.length)),
  });
  for (const name of Object.keys(manifest.dependencies).filter((dependency) =>
    dependency.startsWith("@pqe-pro/"),
  )) {
    // The example pins the released version; it must follow every version bump.
    assert.equal(manifest.dependencies[name], rootVersion, `examples/board pins ${name}`);
    const tarball = packed.packages[name];
    assert.ok(tarball, `Missing packed tarball: ${name}`);
    const digest = createHash("sha256")
      .update(await readFile(tarball.path))
      .digest("hex");
    assert.equal(digest, tarball.sha256, `Packed tarball changed: ${name}`);
    manifest.dependencies[name] = `file:${tarball.path}`;
  }
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  await execute(npm, ["install", "--no-audit", "--no-fund", "--ignore-scripts"], options);

  // Every @pqe-pro package, including siblings pulled in transitively, comes from a local tarball.
  const lock = JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8"));
  const installed = Object.entries(lock.packages).filter(([path]) =>
    /(?:^|\/)node_modules\/@pqe-pro\//u.test(path),
  );
  assert.ok(installed.length >= 5, "the example installs at least five @pqe-pro packages");
  for (const [path, info] of installed) {
    assert.equal(info.version, rootVersion, `${path} version`);
    assert.match(String(info.resolved), /^file:/u, `${path} must come from a local tarball`);
  }

  await execute(npm, ["run", "build"], options);
  for (const node of [process.execPath, ...extraNodes]) {
    const { stdout } = await execute(node, ["scripts/smoke.mjs"], options);
    process.stdout.write(stdout);
  }
} catch (error) {
  // Child output explains a failed install, build or smoke run.
  if (error && typeof error === "object" && ("stdout" in error || "stderr" in error)) {
    process.stderr.write(`${error.stdout ?? ""}${error.stderr ?? ""}`);
  }
  throw error;
} finally {
  await rm(directory, { recursive: true, force: true });
}
