import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  guardQualificationPath,
  pinnedQualification,
  qualificationTarget,
  type PinnedQualification,
} from "./qualification-target.ts";

/** The checkout that contains this module, derived from its own location. */
export const localProjectRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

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

/** `clusterId` and `nativeVersion` are present only on the pinned qualification target. */
export interface LocalPostgresTarget {
  readonly directory: string;
  readonly clusterId?: string;
  readonly nativeVersion?: string;
}

/** The target of this checkout. */
export function localPostgresTarget(
  environment: NodeJS.ProcessEnv = process.env,
): LocalPostgresTarget {
  return selectLocalPostgresTarget(localProjectRoot, environment);
}

/**
 * The selection rules for the checkout at `root`. `guardLocalPostgresPath` accepts only targets of
 * this module's own checkout, so a target selected for another root grants no path access.
 */
export function selectLocalPostgresTarget(
  root: string,
  environment: NodeJS.ProcessEnv,
  pinned: PinnedQualification = pinnedQualification,
): LocalPostgresTarget {
  const reference = holdsQualificationSets(root);
  if (environment.PQE_PRO_QUALIFICATION_SET === pinned.qualificationSet) {
    if (!reference) {
      throw new Error("M5_LEGACY_PROJECT_ROOT_MISMATCH");
    }

    return qualificationTarget(root, environment, pinned);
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

  await guardQualificationPath(localProjectRoot, localPostgresTarget(), target, path);
}
