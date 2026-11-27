import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { readFile, appendFile, realpath, writeFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { createRequire } from "node:module";
import { z } from "zod";
import { profileTarget, readProfile } from "./profiles.mjs";
import { assertRestoreStorage } from "./postgres-restore-storage.mjs";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const restoreOnly = process.argv[3] === "--restore-only";
assert.ok(process.argv.length === (restoreOnly ? 4 : 3));
const profile = z.enum(["pg17", "pg18"]).parse(process.argv[2]);
assert.equal(process.env.PQE_PRO_QUALIFICATION_SET, activeQualification.qualificationSet);
assert.equal(await realpath(process.cwd()), await realpath(project));
assert.equal(createRequire(import.meta.url)("pg/package.json").version, "8.23.1");
const evidence = await realpath(process.env.PQE_EVIDENCE_DIR ?? "");
assert.ok(evidence.startsWith(resolve(project, "docs/evidence/pro") + "/"));
const manifest = await readProfile(profile);
assert.equal(manifest.qualificationSet, activeQualification.qualificationSet);
assert.equal(manifest.database, "pqe_pro_source");
assert.equal(manifest.port, profileTarget(profile).port);
const run = z
  .object({ runId: z.uuid(), suite: z.literal("postgres-interruption-terminal") })
  .parse(JSON.parse(await readFile(join(evidence, "manifest.json"), "utf8")));
z.object({
  runId: z.literal(run.runId),
  target: z.literal("pro-postgres-interruption-terminal"),
}).parse(JSON.parse(await readFile(resolve(project, ".runtime/resilience.lock"), "utf8")));
const logPath = join(evidence, `${profile}-restore-watchdog.jsonl`);
let logs = Promise.resolve();
let logFailed = false;
function record(value) {
  const bytes = JSON.stringify({ at: new Date().toISOString(), profile, ...value }) + "\n";
  assert.ok(Buffer.byteLength(bytes) < 16384);
  logs = logs
    .then(() => appendFile(logPath, bytes, { mode: 0o600 }))
    .catch(() => {
      logFailed = true;
    });
}
function send(type, value = {}) {
  if (["prepared", "armed", "interrupted", "restore_ack", "finished"].includes(type)) {
    busy = false;
  }
  record({ type, ...value });
  if (process.connected) {
    try {
      process.send({ type, ...value }, () => {
        /* The file record remains owned after parent loss. */
      });
    } catch {
      /* Restore survives lost IPC. */
    }
  }
}
let hardDeadline = performance.now() + 12000;
async function docker(args) {
  const remaining = Math.floor(hardDeadline - performance.now());
  if (remaining <= 0) {
    throw new Error("RESTORE_DEADLINE");
  }
  return (
    await execute("docker", args, { timeout: Math.min(1000, remaining), maxBuffer: 65536 })
  ).stdout.trim();
}
const inspectSchema = z
  .array(
    z.object({
      Id: z.literal(manifest.containerId),
      Image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
      Config: z.object({
        Image: z.literal(manifest.image),
        Cmd: z.array(z.string()),
        Env: z.array(z.string()).max(128),
        StopSignal: z.literal("SIGINT"),
        Labels: z.record(z.string(), z.string()),
      }),
      HostConfig: z.object({
        PortBindings: z.record(
          z.string(),
          z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
        ),
        RestartPolicy: z.object({ Name: z.literal("no") }),
      }),
      Mounts: z
        .array(
          z.object({
            Type: z.literal("volume"),
            Name: z.string(),
            Destination: z.string(),
            RW: z.boolean(),
          }),
        )
        .length(2),
      State: z.object({
        Running: z.boolean(),
        Pid: z.number().int().nonnegative(),
        StartedAt: z.string(),
        OOMKilled: z.literal(false),
      }),
    }),
  )
  .length(1);
async function identity() {
  const [daemon, addressBytes, containerBytes, imageId] = await Promise.all([
    docker(["info", "--format", "{{.ID}}"]),
    docker(["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"]),
    docker(["inspect", manifest.containerId]),
    docker(["image", "inspect", manifest.image, "--format", "{{.Id}}"]),
  ]);
  const address = JSON.parse(addressBytes);
  assert.equal(typeof address, "string");
  assert.ok(address.startsWith("unix://"));
  const value = inspectSchema.parse(JSON.parse(containerBytes))[0];
  assert.ok(value);
  assert.equal(value.Config.Labels["org.pqe.project"], "progressive-query-engine");
  assert.equal(value.Config.Labels["org.pqe.profile"], profile);
  assert.equal(value.Config.Labels["org.pqe.identity"], manifest.id);
  assert.equal(
    value.Config.Labels["org.pqe.qualification_set"],
    activeQualification.qualificationSet,
  );
  assert.equal(value.Config.Cmd[0], "postgres");
  assert.deepEqual(value.HostConfig.PortBindings, {
    "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(manifest.port) }],
  });
  const mounts = assertRestoreStorage(profile, manifest, value);
  assert.equal(value.Image, imageId);
  return {
    binding: {
      profile,
      containerId: manifest.containerId,
      serverId: manifest.id,
      image: manifest.image,
      imageId,
      daemon,
      port: manifest.port,
      database: manifest.database,
      mounts,
    },
    state: value.State,
  };
}
async function sourceClient() {
  return new Client({
    host: "127.0.0.1",
    port: manifest.port,
    database: manifest.database,
    user: "pqe_pro_reader",
    password: manifest.readerPassword,
    ssl: {
      ca: await readFile(join(manifest.directory, "ca.crt"), "utf8"),
      servername: "localhost",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
    connectionTimeoutMillis: 250,
    statement_timeout: 250,
    query_timeout: 500,
    application_name: "pqe.pro.terminal-restore-observer",
    options: "-c default_transaction_read_only=on",
  });
}
async function database() {
  const client = await sourceClient();
  client.on("error", () => {
    /* This separately bounded diagnostic connection never retries business work. */
  });
  try {
    await client.connect();
    return z
      .object({
        marker: z.literal(manifest.id),
        database: z.literal(manifest.database),
        role: z.literal("pqe_pro_reader"),
        version: z
          .number()
          .int()
          .refine((value) => Math.floor(value / 10000) === (profile === "pg17" ? 17 : 18)),
        encrypted: z.literal(true),
        readonly: z.literal("on"),
        superuser: z.literal(false),
        bypass: z.literal(false),
        postmaster: z.string(),
      })
      .parse(
        (
          await client.query(
            "SELECT (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,current_database() AS database,current_user AS role,current_setting('server_version_num')::integer AS version,current_setting('transaction_read_only') AS readonly,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS encrypted,rolsuper AS superuser,rolbypassrls AS bypass,pg_postmaster_start_time()::text AS postmaster FROM pg_roles WHERE rolname=current_user",
          )
        ).rows[0],
      );
  } finally {
    await client.end();
  }
}
async function verifyActiveSql(generation, expected) {
  const client = await sourceClient();
  client.on("error", () => {
    /* Owned pre-signal diagnostic connection. */
  });
  try {
    await client.connect();
    const result = await client.query({
      text: "SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE application_name=$1 AND datname=$2 AND usename='pqe_pro_reader' AND state='active' AND wait_event_type='Lock' AND query LIKE '%work_items.enrichment%' ORDER BY pid",
      values: [`pqe.pro.${generation}`, manifest.database],
    });
    assert.deepEqual(result.rows, expected);
    assert.equal(result.rows.length, 2);
  } finally {
    await client.end();
  }
}
const original = await identity();
const bindingPath = join(evidence, `${profile}-restore-binding.json`);
let before;
if (restoreOnly) {
  const saved = z
    .object({
      binding: z.record(z.string(), z.unknown()),
      postmaster: z.string().min(1),
    })
    .parse(JSON.parse(await readFile(bindingPath, "utf8")));
  assert.deepEqual(original.binding, saved.binding);
  before = { postmaster: saved.postmaster };
} else {
  assert.equal(original.state.Running, true);
  assert.ok(original.state.Pid > 0);
  assert.equal(await docker(["exec", manifest.containerId, "cat", "/proc/1/comm"]), "postgres");
  before = await database();
  await writeFile(
    bindingPath,
    JSON.stringify({ binding: original.binding, postmaster: before.postmaster }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}
let armedAt;
let interrupted = false;
let restored = false;
let restoring;
let safetyTimer;
let hardTimer;
let busy = false;
function sameBinding(current) {
  assert.deepEqual(current.binding, original.binding);
}
async function restore(reason) {
  if (restoring) {
    return await restoring;
  }
  restoring = (async () => {
    const current = await identity();
    sameBinding(current);
    if (!current.state.Running) {
      await docker(["start", manifest.containerId]);
    }
    for (;;) {
      try {
        const running = await identity();
        sameBinding(running);
        if (!running.state.Running) {
          await docker(["start", manifest.containerId]);
          continue;
        }
        assert.equal(
          await docker(["exec", manifest.containerId, "cat", "/proc/1/comm"]),
          "postgres",
        );
        const proof = await database();
        if (interrupted) {
          assert.notEqual(proof.postmaster, before.postmaster);
        }
        restored = true;
        clearTimeout(safetyTimer);
        clearTimeout(hardTimer);
        send("restored", {
          reason,
          restoreOnly,
          newPostmasterObserved: proof.postmaster !== before.postmaster,
          binding: original.binding,
          database: proof,
          elapsedSinceArmMs: armedAt === undefined ? null : performance.now() - armedAt,
        });
        return;
      } catch {
        if (performance.now() + 100 >= hardDeadline) {
          throw new Error("SOURCE_RESTORATION_UNCONFIRMED");
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  })();
  try {
    await restoring;
  } catch (error) {
    restoring = undefined;
    throw error;
  }
}
function failed(code) {
  send("failed", { code });
  process.exitCode = 2;
}
process.on("message", (raw) => {
  if (busy) {
    failed("WATCHDOG_CONCURRENT_COMMAND");
    return;
  }
  const message = z
    .strictObject({
      type: z.enum(["arm", "interrupt", "restore", "finish"]),
      generation: z.uuid().optional(),
      backends: z
        .array(
          z.strictObject({ pid: z.number().int().positive(), started: z.string().min(1).max(64) }),
        )
        .length(2)
        .optional(),
    })
    .refine((value) =>
      value.type === "interrupt"
        ? value.generation !== undefined && value.backends !== undefined
        : value.generation === undefined && value.backends === undefined,
    )
    .safeParse(raw);
  if (!message.success) {
    failed("WATCHDOG_PROTOCOL");
    return;
  }
  busy = true;
  void (async () => {
    const type = message.data.type;
    if (type === "arm") {
      assert.equal(armedAt, undefined);
      armedAt = performance.now();
      hardDeadline = armedAt + 12000;
      hardTimer = setTimeout(() => {
        failed("RESTORE_SAFETY_CUTOFF_EXCEEDED");
        process.exit(2);
      }, 12000);
      safetyTimer = setTimeout(() => {
        void restore("independent_watchdog").catch(() => failed("WATCHDOG_RESTORE_FAILED"));
      }, 8000);
      send("armed", { binding: original.binding });
    } else if (type === "interrupt") {
      assert.ok(
        armedAt !== undefined &&
          performance.now() - armedAt < 1000 &&
          !restoreOnly &&
          !interrupted &&
          !restoring &&
          !restored,
      );
      // All read-only guards must finish before signalling within the unchanged SQL lock window.
      const [current, processName] = await Promise.all([
        identity(),
        docker(["exec", manifest.containerId, "cat", "/proc/1/comm"]),
        verifyActiveSql(message.data.generation, message.data.backends),
      ]);
      sameBinding(current);
      assert.deepEqual(current.state, original.state);
      assert.equal(processName, "postgres");
      interrupted = true;
      await docker(["kill", "--signal", "SIGINT", manifest.containerId]);
      send("interrupted", { binding: original.binding, guardedBackends: message.data.backends });
    } else if (type === "restore") {
      await restore("parent_owner");
      send("restore_ack");
    } else {
      assert.ok(restored || !interrupted);
      clearTimeout(safetyTimer);
      clearTimeout(hardTimer);
      await logs;
      assert.equal(logFailed, false);
      send("finished", { restored, interrupted });
      await logs;
      process.disconnect();
    }
  })()
    .catch(() => failed("WATCHDOG_OPERATION_UNCONFIRMED"))
    .finally(() => {
      busy = false;
    });
});
process.on("disconnect", () => {
  if (armedAt !== undefined && !restored) {
    return;
  }
  clearTimeout(safetyTimer);
  clearTimeout(hardTimer);
  void logs.finally(() => {
    process.exit(logFailed || process.exitCode === 2 ? 2 : 0);
  });
});
send("prepared", {
  binding: original.binding,
  database: before,
  originalProcess: original.state,
  restoreOnly,
});
