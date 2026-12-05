// Publishes the tarballs written by the last `npm run pack:private` to the public npm registry,
// in dependency order. Without --execute it only verifies the tarballs and runs `npm publish
// --dry-run`. A package whose version is already on the registry is skipped, so a release that
// failed half-way can be resumed with the same tarballs. The registry token comes from the npm
// configuration of the caller (NODE_AUTH_TOKEN in the release workflow); this script never reads,
// prints or stores it.
//
//   node scripts/publish.mjs [--execute] [--provenance] [--tag <dist-tag>]
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const REGISTRY = "https://registry.npmjs.org/";
const { values } = parseArgs({
  options: {
    execute: { type: "boolean", default: false },
    provenance: { type: "boolean", default: false },
    tag: { type: "string", default: "latest" },
  },
});
if (!/^[a-z][a-z0-9-]{0,31}$/u.test(values.tag)) {
  throw new Error("PUBLISH_TAG_INVALID");
}

const latest = JSON.parse(await readFile(".runtime/latest-packages.json", "utf8"));
const manifest = JSON.parse(await readFile(join(latest.directory, "manifest.json"), "utf8"));
if (manifest.license !== "MIT" || !Array.isArray(manifest.packages) || !manifest.packages.length) {
  throw new Error("PUBLISH_MANIFEST_INVALID");
}

/** Whether the exact version is already on the registry; any other registry failure stops. */
async function published(name, version) {
  try {
    const { stdout } = await run(
      "npm",
      ["view", `${name}@${version}`, "version", "--json", "--registry", REGISTRY],
      { maxBuffer: 1024 * 1024 },
    );
    return stdout.trim() !== "" && JSON.parse(stdout) === version;
  } catch (error) {
    if (/E404|404 Not Found/u.test(`${error.stdout ?? ""}${error.stderr ?? ""}`)) {
      return false;
    }
    throw error;
  }
}

// Verify every tarball before publishing any, so a corrupt set publishes nothing.
const entries = [];
for (const entry of manifest.packages) {
  const path = join(latest.directory, entry.path);
  const sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  if (sha256 !== entry.sha256 || entry.version !== manifest.version) {
    throw new Error(`PUBLISH_TARBALL_MISMATCH: ${entry.package}`);
  }
  entries.push({ ...entry, path });
}

for (const entry of entries) {
  const label = `${entry.package}@${entry.version}`;
  if (await published(entry.package, entry.version)) {
    process.stdout.write(`[pqe] skip ${label}: already on the registry\n`);
    continue;
  }
  const args = ["publish", entry.path, "--access", "public", "--tag", values.tag];
  args.push("--registry", REGISTRY);
  if (values.provenance) {
    args.push("--provenance");
  }
  if (!values.execute) {
    args.push("--dry-run");
  }
  // Inherited stdio, so that npm can show a two-factor prompt or web authentication link.
  const code = await new Promise((resolve, reject) => {
    const child = spawn("npm", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) {
    throw new Error(`PUBLISH_FAILED: ${label} (npm exit ${code})`);
  }
  process.stdout.write(`[pqe] ${values.execute ? "published" : "dry run"} ${label}\n`);
}
