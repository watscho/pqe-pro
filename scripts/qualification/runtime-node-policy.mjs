const serialFlags = Object.freeze(["--single-threaded"]);

/** @param {unknown} role @returns {readonly string[]} */
export function runtimeNodeFlags(role) {
  if (role !== "worker" && role !== "control" && role !== "provider") {
    throw new Error("RUNTIME_NODE_POLICY_ROLE");
  }

  // Parallel V8 background work can exhaust the reference CPU quotas.
  return serialFlags;
}

/** @param {unknown} role @returns {readonly string[]} */
export function runtimeEntrypoint(role) {
  return Object.freeze(["node", ...runtimeNodeFlags(role), "entrypoint.mjs"]);
}
