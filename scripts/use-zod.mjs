// Replaces the installed zod with the lowest or the newest version that the packages accept, so that
// a CI job can run the type checks and the fast tests with it. The lockfile keeps the version that
// everything else is tested with; `npm ci` restores it.
//
//   node scripts/use-zod.mjs lowest|newest
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { sharedRanges, workspacePackages } from "./packages.mjs";

const range = sharedRanges.zod;
const wanted = process.argv[2];
assert.ok(wanted === "lowest" || wanted === "newest", "usage: use-zod.mjs lowest|newest");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

/** The highest stable version inside the range; npm lists the matches in ascending order. */
function newest() {
  const found = JSON.parse(
    execFileSync(npm, ["view", `zod@${range}`, "version", "--json"], { encoding: "utf8" }),
  );
  return Array.isArray(found) ? found.at(-1) : found;
}

const version = wanted === "lowest" ? range.replace(/^\^/u, "") : newest();
assert.match(version, /^\d+\.\d+\.\d+$/u);
execFileSync(npm, ["install", "--no-save", `zod@${version}`], {
  stdio: "inherit",
});
const installed = JSON.parse(readFileSync("node_modules/zod/package.json", "utf8")).version;
assert.equal(installed, version, "the installed zod");
for (const { directory } of workspacePackages) {
  assert.equal(
    existsSync(`packages/${directory}/node_modules/zod`),
    false,
    `${directory} has a zod`,
  );
}
process.stdout.write(`Installed zod ${version}, the ${wanted} version inside ${range}\n`);
