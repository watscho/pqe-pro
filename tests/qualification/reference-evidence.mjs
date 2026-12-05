import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

/** The reference checkout holds qualification set roots under `.runtime`, as in local-postgres-target. */
function isReferenceCheckout() {
  let names;
  try {
    names = readdirSync(join(projectRoot, ".runtime"));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }

  return names.some((name) => name.startsWith("candidate-"));
}

/**
 * Some contracts bind git-ignored evidence that exists only on the reference host. Elsewhere, for
 * example in CI, the test is marked skipped with the first missing file named, and returns true so
 * the caller stops before reading it. On the reference checkout a missing file is never skipped: the
 * test goes on and fails on its first read.
 */
export function skipWithoutReferenceEvidence(t, ...urls) {
  const missing = urls.find((url) => !existsSync(url));
  if (missing === undefined || isReferenceCheckout()) {
    return false;
  }

  t.skip(
    `reference-host evidence absent: ${relative(projectRoot, fileURLToPath(missing))} is git-ignored and exists only on the reference checkout`,
  );
  return true;
}
