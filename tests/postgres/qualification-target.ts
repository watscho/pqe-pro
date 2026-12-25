import { lstat, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

/** What identifies the one native cluster that the parked PRO qualification owns. */
export interface PinnedQualification {
  readonly qualificationSet: string;
  readonly clusterId: string;
  readonly nativeVersion: string;
}

export interface QualificationTarget {
  readonly directory: string;
  readonly clusterId: string;
  readonly nativeVersion: string;
}

/** The only place that names the pinned set and its cluster. */
export const pinnedQualification: PinnedQualification = Object.freeze({
  qualificationSet: "candidate-20261112-m5-rc12",
  clusterId: "7f1aed59-2b46-435b-a294-04f41829928f",
  nativeVersion: "17.6",
});

const ambientDatabaseVariables = Object.freeze([
  "DATABASE_URL",
  "PGHOST",
  "PGPORT",
  "PGDATABASE",
  "PGUSER",
  "PGPASSWORD",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGOPTIONS",
]);

/** The pinned cluster under `root`; an ambient database variable could redirect a client, so it is refused. */
export function qualificationTarget(
  root: string,
  environment: NodeJS.ProcessEnv,
  pinned: PinnedQualification = pinnedQualification,
): QualificationTarget {
  if (ambientDatabaseVariables.some((name) => Object.hasOwn(environment, name))) {
    throw new Error("M5_LEGACY_AMBIENT_DATABASE_OVERRIDE");
  }

  return Object.freeze({
    directory: join(root, ".runtime", pinned.qualificationSet, "legacy-postgres"),
    clusterId: pinned.clusterId,
    nativeVersion: pinned.nativeVersion,
  });
}

/**
 * Accepts `path` only inside `target`, only when `target` is the one `expected` for the checkout at
 * `root`, and only when every existing component is a plain directory or file of this user. Copied
 * and symlinked state is refused before a read, service control or SQL.
 */
export async function guardQualificationPath(
  root: string,
  expected: { readonly directory: string; readonly clusterId?: string },
  target: { readonly directory: string; readonly clusterId?: string },
  path: string,
): Promise<void> {
  if (
    target.directory !== expected.directory ||
    target.clusterId !== expected.clusterId ||
    (await realpath(root)) !== root
  ) {
    throw new Error("M5_LEGACY_TARGET_CHANGED");
  }
  const suffix = relative(target.directory, resolve(path));
  if (
    suffix === ".." ||
    suffix.startsWith(`..${sep}`) ||
    resolve(target.directory, suffix) !== resolve(path)
  ) {
    throw new Error("M5_LEGACY_PATH_OUTSIDE_TARGET");
  }
  const parts = relative(root, resolve(path)).split(sep);
  let current = resolve(root);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let entry;
    try {
      entry = await lstat(current);
    } catch (error) {
      if (
        error instanceof Error &&
        Object.getOwnPropertyDescriptor(error, "code")?.value === "ENOENT"
      ) {
        return;
      }
      throw error;
    }
    if (
      entry.isSymbolicLink() ||
      entry.uid !== process.getuid?.() ||
      (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1)) ||
      (index < parts.length - 1 && !entry.isDirectory())
    ) {
      throw new Error("M5_LEGACY_UNTRUSTED_PATH");
    }
  }
}
