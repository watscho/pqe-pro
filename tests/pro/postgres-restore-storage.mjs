import assert from "node:assert/strict";
import { profileTarget } from "./profiles.mjs";

/** The immutable profile factory selects storage; inspected Docker data never selects a path. */
export function assertRestoreStorage(profile, manifest, container) {
  const target = profileTarget(profile);
  const prefix = `pqe-pro-${profile}-${manifest.id}`;
  const mounts = container.Mounts.map((mount) => ({ ...mount })).sort((left, right) =>
    left.Name.localeCompare(right.Name),
  );
  assert.deepEqual(
    mounts,
    [
      { Type: "volume", Name: `${prefix}-data`, Destination: target.dataMountPath, RW: true },
      { Type: "volume", Name: `${prefix}-tls`, Destination: "/pqe-tls", RW: false },
    ].sort((left, right) => left.Name.localeCompare(right.Name)),
  );
  assert.deepEqual(
    container.Config.Env.filter((entry) => entry.startsWith("PGDATA=")),
    [`PGDATA=${target.dataDirectory}`],
  );
  return mounts;
}
