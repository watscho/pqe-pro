import { relative, sep } from "node:path";

/** Keep retired paths and all test support outside every package graph. */
export const labModulePatterns = Object.freeze([
  /^tests\//u,
  /^src\/catalog\/domain\/model\.ts$/u,
  /\/(?:server|web)\/|lab-identities|fixture-catalog|local-postgres|local-fleet|http-delivery|\/protocol\/(?:lab|catalog|reducer)\.ts$/u,
  /^src\/execution\/application\/(?:session|event-channel)\.ts$/u,
  /^src\/execution\/domain\/(?:publication|fleet)\.ts$/u,
  /^src\/execution\/infrastructure\/resources\.ts$/u,
  /^src\/catalog\/application\/(?:query-service|ports)\.ts$/u,
  /^src\/catalog\/infrastructure\/postgres-(?:catalog|executor|cancel|config)\.ts$/u,
]);

/** Returns the files of `fileNames` (absolute paths) that are test or retired modules under `root`. */
export function labModules(fileNames, root) {
  return fileNames.filter((fileName) => {
    const path = relative(root, fileName).split(sep).join("/");

    return labModulePatterns.some((pattern) => pattern.test(path));
  });
}

/** Refuses a library graph that contains any test or retired module. */
export function assertNoLabModules(fileNames, root) {
  const forbidden = labModules(fileNames, root);
  if (forbidden.length) {
    throw new Error(`LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH: ${forbidden.join(",")}`);
  }
}
