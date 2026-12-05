import { relative, sep } from "node:path";

/**
 * Lab-only and legacy modules that must never enter the library build. The list follows the lab
 * files named in docs/domains/legacy-lab.md and docs/domains/catalog.md. Shared modules that the
 * packaged engine also imports (src/execution/application/ports.ts, src/catalog/domain/model.ts,
 * src/catalog/domain/public-model.ts) are deliberately absent.
 */
export const labModulePatterns = Object.freeze([
  // The original name guard, unchanged.
  /\/(?:server|web)\/|lab-identities|fixture-catalog|local-postgres|local-fleet|http-delivery|\/protocol\/(?:lab|catalog|reducer)\.ts$/u,
  /^src\/execution\/application\/(?:session|event-channel)\.ts$/u,
  /^src\/execution\/domain\/(?:publication|fleet)\.ts$/u,
  /^src\/execution\/infrastructure\/resources\.ts$/u,
  /^src\/catalog\/application\/(?:query-service|ports)\.ts$/u,
  /^src\/catalog\/infrastructure\/postgres-(?:catalog|executor|cancel|config)\.ts$/u,
]);

/** Returns the files of `fileNames` (absolute paths) that are lab-only modules under `root`. */
export function labModules(fileNames, root) {
  return fileNames.filter((fileName) => {
    const path = relative(root, fileName).split(sep).join("/");

    return labModulePatterns.some((pattern) => pattern.test(path));
  });
}

/** Refuses a library graph that contains any lab-only module. */
export function assertNoLabModules(fileNames, root) {
  const forbidden = labModules(fileNames, root);
  if (forbidden.length) {
    throw new Error(`LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH: ${forbidden.join(",")}`);
  }
}
