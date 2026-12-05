import { readFile } from "node:fs/promises";
import { join } from "node:path";

const versionPattern = /^[0-9A-Za-z.+_ ()/-]{1,64}$/u;

/** The installed driver version, read from its package, never written as a literal. */
export async function driverVersion(root = process.cwd()) {
  const manifest = JSON.parse(await readFile(join(root, "node_modules/pg/package.json"), "utf8"));
  if (typeof manifest?.version !== "string" || !versionPattern.test(manifest.version)) {
    throw new Error("PG_DRIVER_VERSION_UNKNOWN");
  }
  return `pg ${manifest.version}`;
}

/** Versions observed during a run; anything absent stays visibly unrecorded. */
export async function observedVersions(serverVersion, root = process.cwd()) {
  return Object.freeze({
    postgres: typeof serverVersion === "string" ? serverVersion : null,
    driver: await driverVersion(root),
    postgresBinaries: process.env.PQE_PG_BIN ? "PQE_PG_BIN" : "PATH",
    node: process.version,
    os: `${process.platform}/${process.arch}`,
  });
}

function shown(value) {
  return typeof value === "string" && versionPattern.test(value) ? value : "not recorded";
}

/** Renders evidence versions for a report; a literal in a report is not an observed version. */
export function renderVersions(versions) {
  const value = versions && typeof versions === "object" ? versions : {};
  return `PostgreSQL ${shown(value.postgres)}, driver ${shown(value.driver)}, Node ${shown(value.node)} on ${shown(value.os)}`;
}
