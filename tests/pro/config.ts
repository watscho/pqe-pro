import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { guardProfile, type ProfileName } from "./profiles.mjs";
import type { PostgresSourceConfig } from "../../src/execution/infrastructure/postgres/source.ts";
import type { CoordinationConfig } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
export async function sourceConfig(
  profile: "pg17" | "pg18",
  id = "data",
  generation = randomUUID(),
): Promise<PostgresSourceConfig> {
  const manifest = await guardProfile(profile);
  return {
    id,
    serverId: manifest.id,
    host: "127.0.0.1",
    port: manifest.port,
    database: manifest.database,
    user: "pqe_pro_reader",
    password: manifest.readerPassword,
    servername: "localhost",
    ca: await readFile(join(manifest.directory, "ca.crt"), "utf8"),
    expectedMajor: profile === "pg17" ? 17 : 18,
    generation,
    capacity: 6,
    rootReserve: 2,
    maxQueuedTasks: 32,
    maxDurationMs: 1500,
    cleanupMs: 1000,
    rlsRelations: [
      "catalog.products",
      "catalog.memberships",
      "catalog.delivery_contexts",
      "catalog.reviews",
      "work_items.items",
      "work_items.memberships",
      "work_items.enrichment",
    ],
  };
}
export async function controlConfig(slot: 1 | 2 | 3 = 1): Promise<CoordinationConfig> {
  const profile: ProfileName = "control";
  const manifest = await guardProfile(profile);
  const expectedRole = `pqe_control_writer_${slot}`;
  const role = z
    .strictObject({
      serverId: z.literal(manifest.id),
      role: z.literal(expectedRole),
      password: z.string().regex(/^[a-f0-9]{48}$/u),
    })
    .parse(JSON.parse(await readFile(join(manifest.directory, `${expectedRole}.json`), "utf8")));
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
