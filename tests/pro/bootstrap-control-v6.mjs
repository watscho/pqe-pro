import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import { AssertionError } from "node:assert";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { z } from "zod";
import { sourceManifest } from "../../scripts/qualification/plan.mjs";
import { readPrivateConfiguration } from "../../src/shared/infrastructure/private-configuration.ts";
import { connectionConfig, guardProfile, profileTarget } from "./profiles.mjs";
import { assertRestoreStorage } from "./postgres-restore-storage.mjs";
import { activeQualification } from "./active-qualification.ts";
import { prepareQuietAuditSession } from "./quiet-audit-session.ts";
import { assertQuietBootstrapMutation } from "./quiet-audit-installation-policy.ts";
import {
  assertNoQuietAuditCustody,
  assertQuietAuditCapability,
  isOwnedQuietAuditWatchdog,
  quietAuditWatchdogScript,
} from "./quiet-audit-state.ts";
import {
  bootstrapFunctionContract,
  businessTables,
  controlTables,
  functionSetGuard,
  installationGuard,
  installationRow,
  installationSeal,
  installationTriggerGuard,
  ledger as operationLedger,
  pg18BaselineGuard,
  pg18IsolationGuard,
  protectedState,
  protectCredentialCreation,
  providerTables,
  quotedRelation,
  roleGuard,
  writerAttestation,
  existingOwnershipQuiescent,
  fingerprintQuiescenceGuard,
  bootstrapFailureFacts,
} from "./control-v6-bootstrap-state.mjs";

const root = resolve(import.meta.dirname, "../..");
const qualificationSet = activeQualification.qualificationSet;
const qualificationPath = ".runtime/qualification.lock";
const lockPaths = [
  ".runtime/resilience.lock",
  ".runtime/control-operation-v6-bootstrap.operator.lock",
];
const baselinePath = "tests/pro/control-v6-bootstrap-pg18.sql";
const expectedIds = activeQualification.ids;
const prerequisites = Object.freeze([
  ["pro-control-v2", "tests/pro/control-v2.sql"],
  ["pro-control-v3", "tests/pro/control-v3.sql"],
  ["pro-provider-v4", "tests/pro/provider-v4.sql"],
  ["pro-control-v5", "tests/pro/control-v5.sql"],
]);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const credentialSchema = (id) =>
  z.strictObject({
    serverId: z.literal(id),
    role: z.literal("pqe_control_writer_1"),
    password: z.string().regex(/^[a-f0-9]{48}$/u),
  });

/** No default mutation, target override, credential adoption or schema replacement. */
export function parseControlV6BootstrapOptions(args) {
  if (args.length === 0) {
    return Object.freeze({ install: false, provisionPg18: false });
  }
  if (args.length === 1 && args[0] === "--install") {
    return Object.freeze({ install: true, provisionPg18: false });
  }
  assert.deepEqual(
    args,
    ["--install", "--provision-pg18-control-only"],
    "CONTROL_V6_EXPLICIT_MODE_REQUIRED",
  );
  return Object.freeze({ install: true, provisionPg18: true });
}

async function syncDirectory(path) {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function bytes(path, maximum = 2 * 1024 * 1024) {
  assert.equal(await realpath(path), resolve(path), "CONTROL_V6_INPUT_SYMLINK");
  const before = await lstat(path);
  assert.ok(
    before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= maximum,
    "CONTROL_V6_INPUT_METADATA",
  );
  assert.equal(before.uid, process.getuid(), "CONTROL_V6_INPUT_OWNER");
  const value = await readFile(path);
  const after = await lstat(path);
  // The change time is not compared: on the reference host it moves without any write by this project.
  for (const field of ["dev", "ino", "size", "mtimeMs", "mode", "nlink"]) {
    assert.equal(after[field], before[field], "CONTROL_V6_INPUT_CHANGED");
  }
  assert.equal(value.length, before.size, "CONTROL_V6_INPUT_CHANGED");
  return value;
}

async function command(name, args) {
  try {
    return (
      await execute(name, args, { encoding: "utf8", timeout: 15000, maxBuffer: 2 * 1024 * 1024 })
    ).stdout.trim();
  } catch {
    throw new Error("CONTROL_V6_NATIVE_OBSERVATION_UNCONFIRMED");
  }
}

function publicCode(error) {
  if (error instanceof AssertionError && !error.generatedMessage) {
    const first = error.message.split("\n", 1)[0];
    if (typeof first === "string" && /^CONTROL_V6_[A-Z0-9_]{1,100}$/u.test(first)) {
      return first;
    }
  }
  if (error instanceof Error && /^CONTROL_V6_[A-Z0-9_]{1,100}$/u.test(error.message)) {
    return error.message;
  }
  return "CONTROL_V6_BOOTSTRAP_UNCONFIRMED";
}

/** The verifier parent may retain its own qualification guard; this child never replaces it. */
async function qualificationGuard() {
  let info;
  try {
    info = await lstat(qualificationPath);
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT") {
      throw error;
    }
    return undefined;
  }
  assert.ok(
    info.isFile() && !info.isSymbolicLink() && info.nlink === 1,
    "CONTROL_V6_QUALIFICATION_GUARD_METADATA",
  );
  assert.equal(info.uid, process.getuid(), "CONTROL_V6_QUALIFICATION_GUARD_OWNER");
  assert.equal(info.mode & 0o777, 0o600, "CONTROL_V6_QUALIFICATION_GUARD_MODE");
  const body = await bytes(qualificationPath, 1024);
  const parent = z
    .strictObject({
      pid: z.number().int().positive(),
      runId: z.uuid(),
      target: z.enum(["verification-component", "verification-release"]),
    })
    .parse(JSON.parse(body.toString("utf8")));
  assert.equal(parent.pid, process.ppid, "CONTROL_V6_QUALIFICATION_PARENT_REQUIRED");
  process.kill(parent.pid, 0);
  assert.match(
    await command("ps", ["-p", String(parent.pid), "-o", "command="]),
    /(?:^|\s|\/)scripts\/verify-pro\.mjs(?:\s|$)/u,
    "CONTROL_V6_QUALIFICATION_PARENT_COMMAND",
  );
  return {
    path: qualificationPath,
    identity: info,
    body: body.toString("utf8"),
    parentPid: parent.pid,
  };
}

async function verifyGuard(guard) {
  assert.equal(await realpath(guard.path), resolve(guard.path), "CONTROL_V6_GUARD_SYMLINK");
  const current = await lstat(guard.path);
  assert.ok(
    current.isFile() && !current.isSymbolicLink() && current.nlink === 1,
    "CONTROL_V6_GUARD_METADATA",
  );
  assert.equal(current.uid, process.getuid(), "CONTROL_V6_GUARD_OWNER");
  assert.equal(current.mode & 0o777, 0o600, "CONTROL_V6_GUARD_MODE");
  for (const field of ["dev", "ino", "uid", "mode", "nlink"]) {
    assert.equal(current[field], guard.identity[field], "CONTROL_V6_GUARD_IDENTITY_CHANGED");
  }
  assert.equal(await readFile(guard.path, "utf8"), guard.body, "CONTROL_V6_GUARD_BODY_CHANGED");
}

export async function main(args = process.argv.slice(2), kind = "operations_v6") {
  const component = bootstrapFunctionContract(kind);
  const options = parseControlV6BootstrapOptions(args);

  assert.equal(
    component.kind !== "operations_v6" && options.provisionPg18,
    false,
    "CONTROL_OUTCOME_LOOKUP_REQUIRES_EXISTING_V6",
  );
  assert.equal(process.cwd(), root, "CONTROL_V6_WORKSPACE_REQUIRED");
  assert.match(process.versions.node, /^24\./u, "CONTROL_V6_NODE24_REQUIRED");
  assert.equal(
    process.env.PQE_PRO_QUALIFICATION_SET,
    qualificationSet,
    "CONTROL_V6_EXACT_RC7_REQUIRED",
  );
  for (const name of [
    "NODE_OPTIONS",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "DATABASE_URL",
    "PGHOST",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "PGSERVICE",
    "PGOPTIONS",
    "PQE_PRO_IMAGE_MANIFEST",
    "PQE_EVIDENCE_DIR",
  ]) {
    assert.equal(process.env[name], undefined, "CONTROL_V6_AMBIENT_OVERRIDE_REJECTED");
  }

  await assertNoQuietAuditCustody();

  const initialSource = await sourceManifest();
  const baselineSql = (await bytes(baselinePath)).toString("utf8");
  const prerequisiteDigests = [];
  for (const [version, path] of prerequisites) {
    prerequisiteDigests.push({ version, path, digest: hash(await bytes(path)) });
  }
  const runId = randomUUID();
  const evidenceDirectory = join(
    "docs/evidence/pro",
    `${new Date().toISOString().replaceAll(":", "-")}-${component.evidenceName}-bootstrap-${runId}`,
  );
  const body =
    JSON.stringify({
      pid: process.pid,
      runId,
      target: `pro-${component.evidenceName}-bootstrap`,
      qualificationSet,
    }) + "\n";
  const ownedGuards = [];
  const clients = new Set();
  const committedTargets = [];
  const completedTargets = [];
  const snapshots = new Map();
  let parentGuard;
  let interrupted = false;
  let evidenceCreated = false;
  let uncertainCommit = false;
  let stage = "exclusive_guard_acquisition";
  let quietSession;
  let quietRestored = false;
  const checkSignal = () => assert.equal(interrupted, false, "CONTROL_V6_INTERRUPTED");
  const stop = () => {
    interrupted = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  async function evidence(name, value) {
    assert.match(name, /^[a-z][a-z0-9-]{0,90}\.json$/u);
    const text = JSON.stringify(value, null, 2) + "\n";
    assert.ok(Buffer.byteLength(text) <= 2 * 1024 * 1024, "CONTROL_V6_EVIDENCE_LIMIT");
    const file = await open(join(evidenceDirectory, name), "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(evidenceDirectory);
  }

  async function verifyGuards() {
    if (parentGuard) {
      await verifyGuard(parentGuard);
      process.kill(parentGuard.parentPid, 0);
    }
    for (const guard of ownedGuards) {
      assert.equal(guard.released, false, "CONTROL_V6_GUARD_ALREADY_RELEASED");
      await verifyGuard(guard);
    }
  }

  async function verifyAuditCustody() {
    await verifyGuards();
    if (quietSession) {
      await assertQuietAuditCapability(new Set([process.pid]));
    }
  }

  async function noPeers() {
    checkSignal();
    for (const row of (await command("ps", ["-axo", "pid=,ppid=,command="])).split("\n")) {
      const item = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(row);
      if (!item || Number(item[1]) === process.pid || Number(item[1]) === process.ppid) {
        continue;
      }
      if (
        item[3].includes(quietAuditWatchdogScript) &&
        (await isOwnedQuietAuditWatchdog(
          { pid: Number(item[1]), parent: Number(item[2]), command: item[3] },
          new Set([process.pid]),
        ))
      ) {
        continue;
      }
      assert.equal(
        /(?:scripts\/verify-pro|tests\/pro\/|scripts\/(?:dev|postgres)\.mjs|tests\/(?:resilience|fleet|soak|coordinator-recovery)|playwright(?:\/cli)?|\.runtime\/.*(?:diagnostic|handoff|bootstrap))/u.test(
          item[3],
        ),
        false,
        "CONTROL_V6_NATIVE_PEER_PRESENT",
      );
    }
    const endpoint = JSON.parse(
      await command("docker", [
        "context",
        "inspect",
        "--format",
        "{{json .Endpoints.docker.Host}}",
      ]),
    );
    assert.ok(
      typeof endpoint === "string" && endpoint.startsWith("unix://"),
      "CONTROL_V6_LOCAL_DOCKER_REQUIRED",
    );
    assert.equal(
      await command("docker", [
        "ps",
        "--filter",
        "label=org.pqe.project=progressive-query-engine",
        "--filter",
        "label=org.pqe.role=pro-worker",
        "--format",
        "{{.ID}}",
      ]),
      "",
      "CONTROL_V6_APPLICATION_WORKER_PRESENT",
    );
  }

  async function targetGuard(profile) {
    const target = profileTarget(profile);
    const selected = await guardProfile(profile);
    assert.equal(target.id, expectedIds[profile], "CONTROL_V6_FACTORY_IDENTITY");
    for (const name of ["id", "image", "port", "database", "directory"]) {
      assert.equal(selected[name], target[name], "CONTROL_V6_PROFILE_BINDING");
    }
    const inspected = JSON.parse(await command("docker", ["inspect", selected.containerId]));
    const container = z
      .array(
        z.object({
          Id: z.literal(selected.containerId),
          Config: z.object({
            Image: z.literal(target.image),
            Env: z.array(z.string()),
            Labels: z.record(z.string(), z.string()),
          }),
          State: z.object({ Running: z.literal(true) }),
          HostConfig: z.object({
            PortBindings: z.record(
              z.string(),
              z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
            ),
          }),
          Mounts: z.array(
            z.object({
              Type: z.string(),
              Name: z.string(),
              Destination: z.string(),
              RW: z.boolean(),
            }),
          ),
        }),
      )
      .length(1)
      .parse(inspected)[0];
    assert.ok(container, "CONTROL_V6_CONTAINER_MISSING");
    for (const [name, value] of Object.entries({
      "org.pqe.project": "progressive-query-engine",
      "org.pqe.profile": profile,
      "org.pqe.identity": target.id,
      "org.pqe.qualification_set": qualificationSet,
    })) {
      assert.equal(container.Config.Labels[name], value, "CONTROL_V6_CONTAINER_LABEL");
    }
    assert.deepEqual(
      container.HostConfig.PortBindings,
      { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(target.port) }] },
      "CONTROL_V6_CONTAINER_PORT",
    );
    const mounts = assertRestoreStorage(profile, selected, container);
    return {
      profile,
      id: selected.id,
      containerId: selected.containerId,
      port: target.port,
      database: target.database,
      image: target.image,
      directory: target.directory,
      version: profile === "pg18" ? 180006 : 170011,
      mounts,
      dataDirectory: target.dataDirectory,
    };
  }

  async function connect(target, role = "pqe_pro_owner", password, readonly = true) {
    const config = await connectionConfig(target.profile, "pqe_pro_owner");
    const client = new Client({
      ...config,
      user: role,
      ...(password === undefined ? {} : { password }),
      connectionTimeoutMillis: 1000,
      statement_timeout: 2000,
      query_timeout: 3000,
      application_name: `pqe.pro.bootstrap.v6.${target.profile}`,
      options: `-c default_transaction_read_only=${readonly ? "on" : "off"} -c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000 -c timezone=UTC`,
    });
    const state = { client, failed: false };
    clients.add(state);
    client.on("error", () => {
      state.failed = true;
    });
    await client.connect();
    assert.ok(
      client.connection.stream instanceof TLSSocket && client.connection.stream.authorized,
      "CONTROL_V6_TLS_UNVERIFIED",
    );
    const identity = (
      await client.query(
        "SELECT current_database() AS database,current_user AS role,current_setting('server_version_num')::integer AS version,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS id,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,current_setting('max_connections')::integer AS maximum,current_setting('default_transaction_read_only') AS readonly",
      )
    ).rows[0];
    assert.deepEqual(
      identity,
      {
        database: target.database,
        role,
        version: target.version,
        id: target.id,
        tls: true,
        maximum: 64,
        readonly: readonly ? "on" : "off",
      },
      "CONTROL_V6_DATABASE_IDENTITY",
    );
    return { ...state, identity, original: state };
  }

  async function close(connection) {
    await connection.client.end();
    assert.equal(connection.original.failed, false, "CONTROL_V6_TRANSPORT_UNCONFIRMED");
    clients.delete(connection.original);
  }

  async function noOtherClients(client) {
    await client.query("SELECT pg_stat_clear_snapshot()");
    assert.deepEqual(
      (
        await client.query(
          "SELECT count(*)::integer AS backends,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
        )
      ).rows[0],
      { backends: 0, transactions: 0 },
      "CONTROL_V6_OTHER_CLIENTS_OR_TRANSACTIONS",
    );
  }

  async function acquireDatabaseMutex(client) {
    assert.equal(
      (await client.query("SELECT pg_try_advisory_lock(1347503414,6) AS locked")).rows[0]?.locked,
      true,
      "CONTROL_V6_DATABASE_MUTEX_BUSY",
    );
  }

  async function assertAuditQuiescent(client, profile, freshPg18) {
    await fingerprintQuiescenceGuard(
      client,
      profile,
      async () => {
        checkSignal();
        await verifyAuditCustody();
      },
      freshPg18,
    );
  }

  async function prerequisiteGuard(client) {
    for (const prerequisite of component.prerequisites) {
      await installationGuard(client, prerequisite);
    }
  }

  async function prerequisiteAttestation(client) {
    for (const prerequisite of component.prerequisites) {
      await writerAttestation(client, prerequisite);
    }
  }

  async function inventory() {
    const result = [];
    for (const profile of ["control", "pg18", "pg17"]) {
      const target = await targetGuard(profile);
      const connection = await connect(target);
      try {
        await noOtherClients(connection.client);
        result.push({
          ...target,
          identity: connection.identity,
          otherClients: 0,
          otherTransactions: 0,
        });
      } finally {
        await close(connection);
      }
    }
    return result;
  }

  async function readCredential(target) {
    const path = join(target.directory, "pqe_control_writer_1.json");
    const info = await lstat(path);
    assert.ok(
      info.isFile() && !info.isSymbolicLink() && info.nlink === 1,
      "CONTROL_V6_CREDENTIAL_METADATA",
    );
    assert.equal(info.uid, process.getuid(), "CONTROL_V6_CREDENTIAL_OWNER");
    assert.equal(info.mode & 0o777, 0o600, "CONTROL_V6_CREDENTIAL_MODE");
    return credentialSchema(target.id).parse(await readPrivateConfiguration(path));
  }

  async function provisionCredential(target, client) {
    assert.equal(quietSession, undefined, "QUIET_AUDIT_INSTALLATION_FORBIDDEN");
    assert.ok(
      options.install && options.provisionPg18 && target.profile === "pg18",
      "CONTROL_V6_PG18_PROVISIONING_NOT_AUTHORIZED",
    );
    await noPeers();
    await noOtherClients(client);
    await roleGuard(client, true);
    await pg18IsolationGuard(client);
    assert.equal(
      (await client.query("SELECT to_regnamespace('pqe_control') IS NULL AS absent")).rows[0]
        ?.absent,
      true,
      "CONTROL_V6_PG18_SCHEMA_COLLISION",
    );
    const path = join(target.directory, "pqe_control_writer_1.json");
    const value = {
      serverId: target.id,
      role: "pqe_control_writer_1",
      password: randomBytes(24).toString("hex"),
    };
    const text = JSON.stringify(value) + "\n";
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(target.directory);
    const info = await lstat(path);
    assert.ok(
      info.isFile() && !info.isSymbolicLink() && info.nlink === 1,
      "CONTROL_V6_CREDENTIAL_METADATA",
    );
    assert.equal(info.uid, process.getuid(), "CONTROL_V6_CREDENTIAL_OWNER");
    assert.equal(info.mode & 0o777, 0o600, "CONTROL_V6_CREDENTIAL_MODE");
    await evidence("credential-provision-pg18.json", {
      path,
      sha256: hash(text),
      uid: info.uid,
      mode: info.mode & 0o777,
      device: info.dev,
      inode: info.ino,
      serverId: target.id,
      role: value.role,
      created: true,
      secretValueCopied: false,
    });
    return value;
  }

  async function install(profile) {
    checkSignal();
    const target = await targetGuard(profile);
    const owner = await connect(target, "pqe_pro_owner", undefined, !options.install);
    let transaction = false;
    let installed = false;
    try {
      await noOtherClients(owner.client);
      await acquireDatabaseMutex(owner.client);
      const schemaPresent = (
        await owner.client.query("SELECT to_regnamespace('pqe_control') IS NOT NULL AS present")
      ).rows[0]?.present;
      if (component.prerequisites.length > 0) {
        assert.equal(schemaPresent, true, "CONTROL_OUTCOME_LOOKUP_REQUIRES_EXISTING_V6");
        await prerequisiteGuard(owner.client);
      }
      const freshPg18 = profile === "pg18" && schemaPresent === false;
      assert.equal(
        component.existingOnly && freshPg18,
        false,
        "CONTROL_V6_EXISTING_BASELINE_REQUIRED",
      );
      if (profile === "control") {
        assert.equal(schemaPresent, true, "CONTROL_V6_CONTROL_BASELINE_MISSING");
        for (const prerequisite of prerequisiteDigests) {
          assert.deepEqual(
            (
              await owner.client.query({
                text: "SELECT digest FROM pqe_meta.bootstrap_migrations WHERE version=$1",
                values: [prerequisite.version],
              })
            ).rows,
            [{ digest: prerequisite.digest }],
            "CONTROL_V6_LEGACY_LEDGER_CONFLICT",
          );
        }
      } else {
        await pg18IsolationGuard(owner.client);
      }
      const installedRow = await installationRow(owner.client, component.kind);
      await functionSetGuard(owner.client, installedRow, component.kind);
      await roleGuard(owner.client, freshPg18);
      if (!freshPg18) {
        await existingOwnershipQuiescent(owner.client, profile);
      }
      if (!installedRow) {
        if (quietSession) {
          assertQuietBootstrapMutation({
            bootstrapContract: quietSession.bootstrapContract,
            selectedContract: component.kind,
            existingOnly: component.existingOnly,
            freshPg18,
            installSqlSha256: hash(component.installSql),
          });
        }

        assert.equal(options.install, true, "CONTROL_V6_INSTALLATION_REQUIRED");
        if (profile === "pg18" && component.kind === "operations_v6") {
          assert.equal(freshPg18, true, "CONTROL_V6_PARTIAL_PG18_INSTALLATION");
          assert.equal(options.provisionPg18, true, "CONTROL_V6_PG18_PROVISIONING_NOT_AUTHORIZED");
        }
      }
      const credential = freshPg18
        ? await provisionCredential(target, owner.client)
        : await readCredential(target);
      if (component.existingOnly) {
        const writer = await connect(target, credential.role, credential.password);
        try {
          await prerequisiteAttestation(writer.client);
        } finally {
          await close(writer);
        }
        await noOtherClients(owner.client);
      }
      const relations =
        profile === "control"
          ? [
              "pqe_meta.identity",
              "pqe_meta.bootstrap_migrations",
              ...controlTables,
              ...providerTables,
            ]
          : ["pqe_meta.identity", ...businessTables, ...(freshPg18 ? [] : controlTables)];
      for (const relation of [
        operationLedger,
        bootstrapFunctionContract("outcome_lookup_v1").ledger,
      ]) {
        const present = (
          await owner.client.query({
            text: "SELECT to_regclass($1) IS NOT NULL AS present",
            values: [relation],
          })
        ).rows[0]?.present;
        assert.equal(typeof present, "boolean", "CONTROL_V6_INSTALLATION_PRESENCE_UNCONFIRMED");

        if (present) {
          relations.push(relation);
        }
      }
      if (installedRow) {
        await installationGuard(owner.client, component.kind);
      }
      if (profile === "pg18" && !freshPg18) {
        await pg18BaselineGuard(owner.client);
      }
      await installationTriggerGuard(owner.client);
      // Only an absent additive version may be omitted while preserving every prior tuple.
      const before = await protectedState(owner.client, relations, {
        freshPg18,
        component: component.kind,
        appendInstallation: component.existingOnly && !installedRow,
        preserveComponentFunctions: component.existingOnly && installedRow,
        transactionScope: "quiescent",
        assertQuiescent: (client) => assertAuditQuiescent(client, profile, freshPg18),
      });
      const snapshotOptions = {
        freshPg18,
        roleNames: before.roleNames,
        component: component.kind,
        appendInstallation: component.existingOnly && !installedRow,
        preserveComponentFunctions: component.existingOnly && installedRow,
        transactionScope: "quiescent",
      };
      let sealedInstallation;
      snapshots.set(profile, { relations, options: snapshotOptions, before });
      await evidence(`before-${profile}.json`, {
        target,
        protectedState: before,
        freshPg18,
        installedRow: Boolean(installedRow),
      });

      if (!installedRow) {
        checkSignal();
        await verifyGuards();
        await noPeers();
        assert.deepEqual(await targetGuard(profile), target, "CONTROL_V6_TARGET_DRIFT");
        assert.equal(
          (await sourceManifest()).sha256,
          initialSource.sha256,
          "CONTROL_V6_SOURCE_DRIFT",
        );
        await noOtherClients(owner.client);
        await owner.client.query("BEGIN");
        transaction = true;
        if (freshPg18) {
          await protectCredentialCreation(owner.client);
        }
        for (const relation of relations) {
          await owner.client.query(`LOCK TABLE ${quotedRelation(relation)} IN SHARE MODE`);
        }
        await noOtherClients(owner.client);
        await installationTriggerGuard(owner.client);
        if (component.existingOnly) {
          await existingOwnershipQuiescent(owner.client, profile);
          await prerequisiteGuard(owner.client);
          assert.equal(
            await installationRow(owner.client, component.kind),
            false,
            "CONTROL_V6_INSTALLATION_RACED",
          );
        }
        // The complete post-COMMIT fingerprint detects changes across the snapshot-to-lock gap.
        // SHARE locks, the client/ownership guards and hook refusal protect the fixed DDL itself.
        if (freshPg18) {
          assert.match(credential.password, /^[a-f0-9]{48}$/u, "CONTROL_V6_CREDENTIAL_SHAPE");
          await owner.client.query(
            "CREATE ROLE pqe_control_writer NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
          );
          await owner.client.query(
            `CREATE ROLE pqe_control_writer_1 LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD '${credential.password}'`,
          );
          await owner.client.query(baselineSql);
        }
        await owner.client.query(component.installSql);
        await installationGuard(owner.client, component.kind);
        await roleGuard(owner.client, false);
        await owner.client.query("SET LOCAL ROLE pqe_control_writer_1");
        if (component.existingOnly) {
          await prerequisiteAttestation(owner.client);
        }
        await writerAttestation(owner.client, component.kind);
        await owner.client.query("RESET ROLE");
        await noOtherClients(owner.client);
        await installationTriggerGuard(owner.client);
        sealedInstallation = await installationSeal(owner.client, component.kind);
        checkSignal();
        uncertainCommit = true;
        await owner.client.query("COMMIT");
        uncertainCommit = false;
        transaction = false;
        installed = true;
        committedTargets.push(profile);
      }

      if (sealedInstallation !== undefined) {
        await evidence(`installation-seal-${profile}.json`, {
          target,
          seal: sealedInstallation,
          commitAcknowledged: true,
          completeOldStatePreservationPending: true,
          logicalBusinessCalls: 0,
        });
      }
      const writer = await connect(target, credential.role, credential.password);
      try {
        await roleGuard(writer.client, false);
        if (component.existingOnly) {
          await prerequisiteAttestation(writer.client);
        }
        await writerAttestation(writer.client, component.kind);
      } finally {
        await close(writer);
      }
      await noOtherClients(owner.client);
      await installationTriggerGuard(owner.client);
      if (sealedInstallation !== undefined) {
        assert.deepEqual(
          await installationSeal(owner.client, component.kind),
          sealedInstallation,
          "CONTROL_V6_INSTALLED_ROW_OR_FUNCTION_CHANGED",
        );
      }
      // Success requires every original row, xmin, ctid and catalog/role fact to match in full.
      // A mismatch after COMMIT retains the guards and blocks startup; it never rewrites history.
      assert.deepEqual(
        await protectedState(owner.client, relations, {
          ...snapshotOptions,
          assertQuiescent: (client) => assertAuditQuiescent(client, profile, freshPg18),
        }),
        before,
        "CONTROL_V6_POST_COMMIT_PROTECTED_STATE_CHANGED",
      );
      await noOtherClients(owner.client);
      await installationGuard(owner.client, component.kind);
      if (profile === "pg18") {
        await pg18BaselineGuard(owner.client);
      }
      if (freshPg18) {
        for (const relation of controlTables.filter((name) => name !== "pqe_control.authority")) {
          assert.equal(
            (
              await owner.client.query(
                `SELECT count(*)::integer AS count FROM ${quotedRelation(relation)}`,
              )
            ).rows[0]?.count,
            0,
            "CONTROL_V6_FRESH_FIXTURE_NOT_EMPTY",
          );
        }
        assert.deepEqual(
          (
            await owner.client.query(
              "SELECT singleton,epoch::text,owner::text,lease_until::text FROM pqe_control.authority",
            )
          ).rows,
          [{ singleton: true, epoch: "0", owner: null, lease_until: "-infinity" }],
          "CONTROL_V6_FRESH_AUTHORITY_STATE",
        );
      }
      if (sealedInstallation !== undefined) {
        // The old full fingerprint plus this exact additive seal covers the entire installed state.
        snapshots.set(profile, {
          relations,
          options: snapshotOptions,
          before,
          seal: sealedInstallation,
        });
      }
      await evidence(`after-${profile}.json`, {
        target,
        installed,
        alreadyInstalled: !installed,
        canonicalDigest: component.digest,
        currentProtectedStateEqualsBefore: true,
        writerLoginAttested: true,
        prerequisites: component.prerequisites,
        existingLedgerRowsPreserved: true,
        appendedInstallationRows: installed && component.existingOnly ? 1 : 0,
        installedStateSeal: sealedInstallation ?? null,
        completePreservationVerifiedOutsideWriteTransaction: true,
        logicalBusinessCalls: 0,
        debtReleased: false,
      });
      completedTargets.push({ profile, installed, alreadyInstalled: !installed });
    } catch (error) {
      if (transaction && !uncertainCommit) {
        try {
          await owner.client.query("ROLLBACK");
        } catch {
          uncertainCommit = true;
        }
      }
      throw error;
    } finally {
      await close(owner);
    }
  }

  try {
    await mkdir(".runtime", { recursive: true, mode: 0o700 });
    parentGuard = await qualificationGuard();
    const paths = parentGuard ? lockPaths : [qualificationPath, ...lockPaths];
    for (const path of paths) {
      const file = await open(path, "wx", 0o600);
      const guard = {
        path,
        file,
        body,
        identity: await file.stat(),
        closed: false,
        released: false,
      };
      ownedGuards.push(guard);
      assert.equal(guard.identity.uid, process.getuid(), "CONTROL_V6_GUARD_OWNER");
      assert.equal(guard.identity.mode & 0o777, 0o600, "CONTROL_V6_GUARD_MODE");
      assert.equal(guard.identity.nlink, 1, "CONTROL_V6_GUARD_LINK_COUNT");
      await file.writeFile(body);
      await file.sync();
    }
    await syncDirectory(".runtime");
    await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
    evidenceCreated = true;
    stage = "exclusive_guarded_preflight";
    await verifyGuards();
    await noPeers();
    stage = "quiet_audit_preparation";
    quietSession = await prepareQuietAuditSession({
      stage: `bootstrap-${component.evidenceName}`,
      checkOwner: verifyGuards,
      allowUninstalled: true,
    });
    stage = "exclusive_guarded_preflight";
    await evidence("preflight.json", {
      version: 1,
      runId,
      options,
      qualificationSet,
      sourceManifestSha256: initialSource.sha256,
      canonicalDigest: component.digest,
      installSqlSha256: hash(component.installSql),
      baselineSqlSha256: hash(baselineSql),
      prerequisiteDigests,
      qualificationParentGuardBorrowed: Boolean(parentGuard),
      inventory: await inventory(),
      maximumInstallerSessions: 2,
      peakSampled: false,
      existingOperationsReserve: 8,
      logicalBusinessCalls: 0,
    });
    for (const profile of ["control", "pg18"]) {
      stage = `install_or_verify_${profile}`;
      await install(profile);
      assert.equal(clients.size, 0, "CONTROL_V6_CLIENTS_REMAIN");
      await verifyGuards();
    }
    stage = "independent_final_absence_state_and_freeze";
    for (const [profile, snapshot] of snapshots) {
      const target = await targetGuard(profile);
      const connection = await connect(target);
      try {
        await noOtherClients(connection.client);
        await acquireDatabaseMutex(connection.client);
        assert.deepEqual(
          await protectedState(connection.client, snapshot.relations, {
            ...snapshot.options,
            assertQuiescent: (client) =>
              assertAuditQuiescent(client, profile, snapshot.options.freshPg18),
          }),
          snapshot.before,
          "CONTROL_V6_FINAL_PROTECTED_STATE_CHANGED",
        );
        await installationGuard(connection.client, component.kind);
        await installationTriggerGuard(connection.client);
        if (snapshot.seal !== undefined) {
          assert.deepEqual(
            await installationSeal(connection.client, component.kind),
            snapshot.seal,
            "CONTROL_V6_FINAL_INSTALLATION_SEAL_CHANGED",
          );
        }
        if (component.existingOnly) {
          await prerequisiteGuard(connection.client);
          await existingOwnershipQuiescent(connection.client, profile);
        }
      } finally {
        await close(connection);
      }
    }
    await evidence("final-inventory.json", await inventory());
    await noPeers();
    assert.equal((await sourceManifest()).sha256, initialSource.sha256, "CONTROL_V6_SOURCE_DRIFT");
    assert.equal(clients.size, 0, "CONTROL_V6_FINAL_CLIENTS_REMAIN");
    await verifyGuards();
    if (quietSession) {
      if (quietSession.bootstrapContract !== undefined) {
        stage = "quiet_bootstrap_allocation_verification";
        await quietSession.verifyBootstrapAllocations();
      }

      stage = "quiet_audit_restoration";
      await quietSession.complete();
      quietRestored = true;
    }
    await evidence("guard-release-ready.json", {
      version: 1,
      runId,
      completedTargets,
      committedTargets,
      allInstallerClientsClosed: true,
      finalAbsenceConfirmed: true,
      protectedStateUnchanged: true,
      originalAutovacuumRestored: quietSession ? quietRestored : null,
      uncertainCommit,
      exactOwnedGuards: ownedGuards.map(({ path }) => path),
      borrowedQualificationGuardPreserved: Boolean(parentGuard),
    });
    for (const guard of ownedGuards) {
      await guard.file.close();
      guard.closed = true;
    }
    checkSignal();
    await verifyGuards();
    for (const guard of [...ownedGuards].reverse()) {
      await verifyGuard(guard);
      await unlink(guard.path);
      guard.released = true;
    }
    await syncDirectory(".runtime");
    if (parentGuard) {
      await verifyGuard(parentGuard);
    }
    await evidence("outcome.json", {
      version: 1,
      runId,
      passed: true,
      qualification: false,
      scope: component.scope,
      component: component.kind,
      completedTargets,
      committedTargets,
      canonicalDigest: component.digest,
      sourceManifestSha256: initialSource.sha256,
      allInstallerClientsClosed: true,
      finalAbsenceConfirmed: true,
      protectedExistingRowsAndPrivilegesUnchanged: true,
      v5LedgerChanged: false,
      debtReleased: false,
      logicalBusinessCalls: 0,
      exactOwnedGuardsReleased: ownedGuards.map(({ path }) => path),
      borrowedQualificationGuardPreserved: Boolean(parentGuard),
    });
    return { passed: true, evidenceDirectory, completedTargets };
  } catch (error) {
    const failure = {
      version: 1,
      runId,
      passed: false,
      qualification: false,
      stage,
      code: publicCode(error),
      facts: bootstrapFailureFacts(error),
      committedTargets,
      completedTargets,
      uncertainCommit,
      retainedGuards: ownedGuards.filter((guard) => !guard.released).map(({ path }) => path),
      releasedGuards: ownedGuards.filter((guard) => guard.released).map(({ path }) => path),
      borrowedQualificationGuardPreserved: Boolean(parentGuard),
      debtReleased: false,
      automaticRetryOrDown: false,
    };
    if (evidenceCreated) {
      await evidence("failure.json", failure).catch(() => undefined);
    }
    const wrapped = new Error(failure.code, { cause: error });
    Object.assign(wrapped, { evidenceDirectory: evidenceCreated ? evidenceDirectory : null });
    throw wrapped;
  } finally {
    for (const connection of clients) {
      await connection.client.end().catch(() => undefined);
    }
    if (quietSession && !quietRestored) {
      try {
        await quietSession.restoreAfterFailure();
        quietRestored = true;
      } catch (error) {
        if (evidenceCreated) {
          await evidence("quiet-audit-restoration-failure.json", {
            code: publicCode(error),
            originalAutovacuumRestorationOrOwnershipUnconfirmed: true,
            guardsRetained: true,
            debtReleased: false,
          }).catch(() => undefined);
        }
        process.stderr.write(
          "QUIET_AUDIT_RESTORATION_OR_OWNERSHIP_UNCONFIRMED; guards preserved\n",
        );
      }
    }
    for (const guard of ownedGuards) {
      if (!guard.closed) {
        await guard.file.close().catch(() => undefined);
      }
    }
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(JSON.stringify(await main()) + "\n");
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        passed: false,
        code: publicCode(error),
        evidenceDirectory:
          error instanceof Error ? (Reflect.get(error, "evidenceDirectory") ?? null) : null,
      }) + "\n",
    );
    process.exitCode = 1;
  }
}
