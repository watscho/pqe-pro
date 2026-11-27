import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";
import { guardProfile, connectionConfig, qualificationSet } from "./profiles.mjs";
import { installControlWriterWalPolicy } from "../../scripts/qualification/control-writer-wal.mjs";
const profile = await guardProfile("control");
const version = "pro-control-v3";
const source = await readFile("tests/pro/control-v3.sql", "utf8");
const digest = createHash("sha256").update(source).digest("hex");
let expectedProviderId;

if (qualificationSet === "candidate-20261112-m5-rc12") {
  expectedProviderId = "442598ab-a335-4cf2-a3c5-50de2cc5de70";
} else if (qualificationSet === "candidate-20261104-rc11") {
  expectedProviderId = "a019c354-90ba-4950-984d-e8cde1254a64";
} else if (qualificationSet === "candidate-20261104-rc10") {
  expectedProviderId = "383425d4-5515-4c8c-abe0-a898df7b9b74";
} else if (qualificationSet === "candidate-20261101-rc9") {
  expectedProviderId = "a0883c04-1401-42f2-994c-cd892b2bad77";
} else if (qualificationSet === "candidate-20261031-rc8") {
  expectedProviderId = "c9bc26f9-a9e0-4701-a8cf-02eba06b245c";
} else if (qualificationSet === "candidate-20261029-rc7") {
  expectedProviderId = "a2e270e9-c264-4a21-b479-be57a32b6ca2";
} else if (qualificationSet === "candidate-20261029-rc6") {
  expectedProviderId = "fddfa57c-91b3-45ea-beb4-76f46dd13bdc";
} else if (qualificationSet === "candidate-20261029-rc5") {
  expectedProviderId = "4c4077ee-12a6-44d2-9377-b34a366878c6";
}

const client = new Client(await connectionConfig("control", "pqe_pro_owner"));
try {
  await client.connect();
  await client.query("BEGIN");
  const existing = (
    await client.query({
      text: "SELECT digest FROM pqe_meta.bootstrap_migrations WHERE version=$1 FOR UPDATE",
      values: [version],
    })
  ).rows[0];
  if (existing && existing.digest !== digest) {
    throw new Error("OWNED_BOOTSTRAP_HASH_CONFLICT");
  }
  if (!existing) {
    for (const role of [
      "pqe_control_writer_1",
      "pqe_control_writer_2",
      "pqe_control_writer_3",
      "pqe_provider_writer_1",
      "pqe_provider_writer_2",
    ]) {
      const path = join(profile.directory, `${role}.json`);
      let password;
      try {
        password = z
          .strictObject({
            serverId: z.literal(profile.id),
            role: z.literal(role),
            password: z.string().regex(/^[a-f0-9]{48}$/u),
          })
          .parse(JSON.parse(await readFile(path, "utf8"))).password;
      } catch (error) {
        if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT") {
          throw error;
        }
        password = randomBytes(24).toString("hex");
        await writeFile(path, JSON.stringify({ serverId: profile.id, role, password }) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      }
      await client.query(
        `CREATE ROLE ${role} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD '${password}'`,
      );
    }
    await client.query(source);
    await client.query({
      text: "INSERT INTO pqe_control.provider_identity(provider_id,maximum_operations) VALUES($1,1000000)",
      values: [expectedProviderId ?? randomUUID()],
    });
    await client.query({
      text: "INSERT INTO pqe_meta.bootstrap_migrations(version,digest) VALUES($1,$2)",
      values: [version, digest],
    });
  }

  if (expectedProviderId !== undefined) {
    const identity = await client.query(
      "SELECT provider_id::text AS id FROM pqe_control.provider_identity WHERE singleton",
    );
    z.array(z.strictObject({ id: z.literal(expectedProviderId) }))
      .length(1)
      .parse(identity.rows);
  }

  await installControlWriterWalPolicy(client, qualificationSet);

  await client.query("COMMIT");
  process.stdout.write("[pqe] owned control v3 bootstrap completed; business readers unchanged\n");
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
