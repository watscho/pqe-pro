import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { CoordinationConfig } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { readPrivateConfiguration } from "../../src/shared/infrastructure/private-configuration.ts";
import { guardProfile, profileTarget } from "./profiles.mjs";

/** Resolve before Store/observer/source actors start: guardProfile owns a temporary connection. */
export async function controlV6FixtureConfig(
  profile: "control" | "pg18",
): Promise<CoordinationConfig> {
  assert.equal(process.env.PQE_PRO_QUALIFICATION_SET, activeQualification.qualificationSet);
  const target = profileTarget(profile);
  const manifest = await guardProfile(profile);
  assert.equal(manifest.id, target.id);
  assert.equal(manifest.port, target.port);
  assert.equal(manifest.database, target.database);
  assert.equal(manifest.directory, target.directory);

  const role = z
    .strictObject({
      serverId: z.literal(manifest.id),
      role: z.literal("pqe_control_writer_1"),
      password: z.string().regex(/^[a-f0-9]{48}$/u),
    })
    .parse(await readPrivateConfiguration(join(manifest.directory, "pqe_control_writer_1.json")));

  return {
    host: "127.0.0.1",
    port: manifest.port,
    database: manifest.database,
    user: role.role,
    password: role.password,
    ca: await readFile(join(manifest.directory, "ca.crt"), "utf8"),
    servername: "localhost",
    serverId: manifest.id,
    leaseMs: 5000,
    maxGenerations: 4,
    maxActiveGenerations: 3,
    maxOperationsPerSource: 6,
  };
}
