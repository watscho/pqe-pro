// CI component mode only: installs the control operation functions (operations v6 to v8, outcome
// lookup v1 and v2, registered-session borrow v1 and v2) on a fresh disposable `control` profile.
//
// It runs the same installation SQL, installation guards, writer attestations and seals as
// bootstrap-control-v6.mjs and its wrappers, in the same order and one transaction per component.
// It leaves out only what binds the reference host: the qualification-set identities, operator and
// qualification locks, quiet-audit custody, peer-process scans, restore storage, source-manifest
// drift and evidence files. Those scripts and their guards are unchanged; this one refuses to run
// anywhere but a GitHub-hosted runner with PQE_PRO_QUALIFICATION_SET=component and
// PQE_PRO_DOCKER_HOST=github-actions. Run it after migrate-control, bootstrap-control-v3,
// bootstrap-provider-v4 and bootstrap-control-v5, which already support the component set.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { Client } from "pg";
import { z } from "zod";
import {
  inspectReferenceDockerHost,
  isCiComponentMode,
} from "../../scripts/qualification/docker-host.mjs";
import { connectionConfig, guardProfile, requireExplicitQualificationSet } from "./profiles.mjs";
import {
  bootstrapFunctionContract,
  functionSetGuard,
  installationGuard,
  installationRow,
  installationSeal,
  installationTriggerGuard,
  roleGuard,
  writerAttestation,
} from "./control-v6-bootstrap-state.mjs";

/** The order of scripts/qualification/plan.mjs, control profile only. */
export const ciControlComponents = Object.freeze([
  "operations_v6",
  "outcome_lookup_v1",
  "operations_v7",
  "outcome_lookup_v2",
  "registered_session_borrow_v1",
  "operations_v8",
  "registered_session_borrow_v2",
]);
const legacyMigrations = Object.freeze([
  ["pro-control-v2", "tests/pro/control-v2.sql"],
  ["pro-control-v3", "tests/pro/control-v3.sql"],
  ["pro-provider-v4", "tests/pro/provider-v4.sql"],
  ["pro-control-v5", "tests/pro/control-v5.sql"],
]);

export function assertCiControlBootstrap(environment = process.env) {
  if (!isCiComponentMode(environment)) {
    throw new Error("CI_CONTROL_BOOTSTRAP_OUTSIDE_CI_COMPONENT_MODE");
  }
}

async function connect(profile, user, password, readonly) {
  const client = new Client({
    ...(await connectionConfig("control", "pqe_pro_owner")),
    user,
    ...(password === undefined ? {} : { password }),
    connectionTimeoutMillis: 1000,
    statement_timeout: 5000,
    query_timeout: 6000,
    application_name: "pqe.pro.bootstrap.ci",
    options: `-c default_transaction_read_only=${readonly ? "on" : "off"} -c lock_timeout=500 -c idle_in_transaction_session_timeout=5000 -c transaction_timeout=20000 -c timezone=UTC`,
  });
  await client.connect();
  assert.ok(
    client.connection.stream instanceof TLSSocket && client.connection.stream.authorized,
    "CI_CONTROL_BOOTSTRAP_TLS_UNVERIFIED",
  );
  const identity = (
    await client.query(
      "SELECT current_database() AS database,current_user AS role,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS id",
    )
  ).rows[0];
  assert.deepEqual(
    identity,
    { database: profile.database, role: user, id: profile.id },
    "CI_CONTROL_BOOTSTRAP_DATABASE_IDENTITY",
  );
  return client;
}

async function install(owner, kind) {
  const component = bootstrapFunctionContract(kind);
  for (const prerequisite of component.prerequisites) {
    await installationGuard(owner, prerequisite);
  }
  if (await installationRow(owner, kind)) {
    await installationGuard(owner, kind);
    return { kind, installed: false };
  }
  await functionSetGuard(owner, false, kind);
  await roleGuard(owner, false);
  await installationTriggerGuard(owner);
  await owner.query("BEGIN");
  try {
    await owner.query(component.installSql);
    await installationGuard(owner, kind);
    await roleGuard(owner, false);
    await owner.query("SET LOCAL ROLE pqe_control_writer_1");
    for (const prerequisite of component.prerequisites) {
      await writerAttestation(owner, prerequisite);
    }
    await writerAttestation(owner, kind);
    await owner.query("RESET ROLE");
    await installationTriggerGuard(owner);
    await installationSeal(owner, kind);
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  return { kind, installed: true };
}

export async function main(environment = process.env) {
  assertCiControlBootstrap(environment);
  requireExplicitQualificationSet();
  await inspectReferenceDockerHost();
  const profile = await guardProfile("control");
  const credential = z
    .strictObject({
      serverId: z.literal(profile.id),
      role: z.literal("pqe_control_writer_1"),
      password: z.string().regex(/^[a-f0-9]{48}$/u),
    })
    .parse(
      JSON.parse(await readFile(join(profile.directory, "pqe_control_writer_1.json"), "utf8")),
    );
  const results = [];
  const owner = await connect(profile, "pqe_pro_owner", undefined, false);
  try {
    assert.equal(
      (await owner.query("SELECT pg_try_advisory_lock(1347503414,6) AS locked")).rows[0]?.locked,
      true,
      "CI_CONTROL_BOOTSTRAP_DATABASE_MUTEX_BUSY",
    );
    for (const [version, path] of legacyMigrations) {
      const digest = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
      assert.deepEqual(
        (
          await owner.query({
            text: "SELECT digest FROM pqe_meta.bootstrap_migrations WHERE version=$1",
            values: [version],
          })
        ).rows,
        [{ digest }],
        "CI_CONTROL_BOOTSTRAP_LEGACY_MIGRATION_MISSING",
      );
    }
    for (const kind of ciControlComponents) {
      results.push(await install(owner, kind));
    }
  } finally {
    await owner.end();
  }
  // The real writer login, not the owner with SET ROLE, must see every installed contract.
  const writer = await connect(profile, credential.role, credential.password, true);
  try {
    await roleGuard(writer, false);
    for (const kind of ciControlComponents) {
      await writerAttestation(writer, kind);
    }
  } finally {
    await writer.end();
  }
  return { passed: true, profile: profile.id, components: results };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  process.stdout.write(JSON.stringify(await main()) + "\n");
}
