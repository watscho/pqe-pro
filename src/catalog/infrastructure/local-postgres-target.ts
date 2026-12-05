import { readdirSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { resolve, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout that contains this module, derived from its own location. */
export const localProjectRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const projectRoot = localProjectRoot;
const m5Set = "candidate-20261112-m5-rc12";

/**
 * The reference checkout is the one that holds qualification set roots under `.runtime`. A
 * checkout without `.runtime` is not; any other read failure fails closed.
 */
function holdsQualificationSets(root: string): boolean {
  let names: string[];
  try {
    names = readdirSync(join(root, ".runtime"));
  } catch (error) {
    const code: unknown =
      error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }

  return names.some((name) => name.startsWith("candidate-"));
}

export interface LocalPostgresTarget {
  readonly directory: string;
  readonly clusterId?: string;
  readonly nativeVersion?: string;
}

/** Only the explicitly selected fresh M5 target can consume files copied to this host. */
export function localPostgresTarget(
  environment: NodeJS.ProcessEnv = process.env,
): LocalPostgresTarget {
  return selectLocalPostgresTarget(projectRoot, environment);
}

/**
 * The selection rules for the checkout at `root`. `guardLocalPostgresPath` accepts only targets of
 * this module's own checkout, so a target selected for another root grants no path access.
 */
export function selectLocalPostgresTarget(
  root: string,
  environment: NodeJS.ProcessEnv,
): LocalPostgresTarget {
  const reference = holdsQualificationSets(root);
  if (environment.PQE_PRO_QUALIFICATION_SET === m5Set) {
    if (!reference) {
      throw new Error("M5_LEGACY_PROJECT_ROOT_MISMATCH");
    }
    if (
      [
        "DATABASE_URL",
        "PGHOST",
        "PGPORT",
        "PGDATABASE",
        "PGUSER",
        "PGPASSWORD",
        "PGSERVICE",
        "PGSERVICEFILE",
        "PGOPTIONS",
      ].some((name) => Object.hasOwn(environment, name))
    ) {
      throw new Error("M5_LEGACY_AMBIENT_DATABASE_OVERRIDE");
    }

    return Object.freeze({
      directory: join(root, ".runtime", m5Set, "legacy-postgres"),
      clusterId: "7f1aed59-2b46-435b-a294-04f41829928f",
      nativeVersion: "17.6",
    });
  }
  if (reference) {
    throw new Error("M5_LEGACY_EXPLICIT_TARGET_REQUIRED");
  }

  return Object.freeze({ directory: join(root, ".runtime/postgres") });
}

/** Reject copied/symlinked custody paths before reads, service control or SQL. */
export async function guardLocalPostgresPath(
  target: LocalPostgresTarget,
  path: string,
): Promise<void> {
  if (target.clusterId === undefined) {
    return;
  }
  const expected = localPostgresTarget();
  if (
    target.directory !== expected.directory ||
    target.clusterId !== expected.clusterId ||
    (await realpath(projectRoot)) !== projectRoot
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
  const parts = relative(projectRoot, resolve(path)).split(sep);
  let current = resolve(projectRoot);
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
