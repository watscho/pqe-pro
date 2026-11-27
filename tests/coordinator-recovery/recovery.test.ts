import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { Client } from "pg";
import { canonicalFleetJournal } from "../../src/catalog/infrastructure/local-postgres-fleet.ts";
import {
  privateJson,
  processAbsent,
  type FleetCheckpoint,
} from "../../src/catalog/infrastructure/local-fleet-ownership.ts";
import { loadPostgresConfig } from "../../src/catalog/infrastructure/postgres-config.ts";
import {
  connectionEnvelope,
  fleetOwnerSchema,
  journalSchema,
  localFleetPlan,
  reservedCapacity,
} from "../../src/execution/domain/fleet.ts";
import { observer, until } from "../postgres/helpers.ts";
import { Coordinator, FleetProxy, Worker, launch, type RpcChild } from "../fleet/owners.ts";
import { cohort, query, workerBase } from "../fleet/http.ts";

const runId = new Date().toISOString().replaceAll(":", "-");
const directory = `docs/evidence/coordinator-recovery/${runId}`;
let admin: Client | undefined;
let coordinator: Coordinator | undefined;
let proxy: FleetProxy | undefined;
let journalFile = "";
let fleetId = "";
let locked = false;
let failed = false;
let sequence = 0;
const workers: Worker[] = [];
const children: RpcChild[] = [];
const checks: { name: string; status: string; durationMs: number; details: unknown }[] = [];
const samples: unknown[] = [];
const runtimeFailures: string[] = [];
const retiring = new Set<string>();
let monitorPaused = false;
let sampler: ReturnType<typeof setInterval> | undefined;
let inSample: Promise<void> | undefined;
let suspended: { pid: number; backendStart: string; applicationName: string } | undefined;
let watchdog: RpcChild | undefined;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function active(): Coordinator {
  if (!coordinator) {
    throw new Error("COORDINATOR_UNAVAILABLE_IN_HARNESS");
  }
  return coordinator;
}
function observerClient(): Client {
  if (!admin) {
    throw new Error("OBSERVER_UNAVAILABLE");
  }
  return admin;
}
async function readers() {
  const result = await observerClient().query<{
    pid: number;
    backendStart: string;
    application_name: string;
    state: string;
    wait_event: string | null;
  }>(
    "SELECT pid,backend_start::text AS \"backendStart\",application_name,state,wait_event FROM pg_stat_activity WHERE usename='pqe_reader' AND datname=current_database()",
  );
  return result.rows;
}
const journal = async () => journalSchema.parse(await privateJson(journalFile));
const owner = async () => fleetOwnerSchema.parse(await privateJson(journalFile + ".owner"));
async function spawnCoordinator(
  options: { recoverStaleOwner?: boolean; initialize?: boolean; barrier?: FleetCheckpoint } = {},
) {
  const rpc = await launch(
    "tests/fleet/coordinator.ts",
    { file: journalFile, fleetId, initialize: false, ...options },
    `${directory}/coordinator-${++sequence}.log`,
  );
  children.push(rpc);
  return rpc;
}
async function start(
  options: { recoverStaleOwner?: boolean; initialize?: boolean; barrier?: FleetCheckpoint } = {},
) {
  const rpc = await spawnCoordinator(options);
  coordinator = await Coordinator.adopt(rpc);
  return coordinator;
}
async function checkpoint(rpc: RpcChild, point: FleetCheckpoint) {
  await until(
    async () => rpc.events,
    (events) => events.some((event) => Reflect.get(Object(event.data), "checkpoint") === point),
    3000,
  );
}
async function rejected(rpc: RpcChild, expected: string) {
  await assert.rejects(rpc.ready);
  await rpc.exited();
  assert.equal(rpc.child.exitCode, 1);
  const codes = rpc.events.map((event): unknown =>
    Reflect.get(Object(event.data), "startupRejected"),
  );
  assert.ok(codes.includes(expected), JSON.stringify(codes));
  return { pid: rpc.child.pid, code: expected };
}
async function killCoordinator(rpc = active().rpc) {
  rpc.child.kill("SIGKILL");
  await rpc.exited();
  assert.equal(rpc.child.signalCode, "SIGKILL");
  if (coordinator?.rpc === rpc) {
    coordinator = undefined;
  }
  await until(
    readers,
    (rows) => rows.every((row) => !row.application_name.startsWith("pqe.fleet.control.")),
    3000,
  );
}
async function closeCoordinator() {
  const current = active();
  await current.close();
  coordinator = undefined;
}
async function elect() {
  const contenders = await Promise.all([
    spawnCoordinator({ recoverStaleOwner: true }),
    spawnCoordinator({ recoverStaleOwner: true }),
  ]);
  const results = await Promise.allSettled(contenders.map((rpc) => Coordinator.adopt(rpc)));
  const winners = results.filter((value) => value.status === "fulfilled");
  assert.equal(winners.length, 1);
  const winner = winners[0];
  assert.ok(winner?.status === "fulfilled");
  coordinator = winner.value;
  const losers = contenders.filter((rpc) => rpc !== active().rpc);
  const denied = await Promise.all(
    losers.map((rpc) => rejected(rpc, "FLEET_COORDINATOR_LOCK_BUSY")),
  );
  return { winner: await owner(), denied };
}
async function record() {
  const state = await journal();
  const rows = await readers();
  assert.ok(reservedCapacity(state) <= 18);
  assert.ok(
    rows.filter(
      (row) =>
        !row.application_name.startsWith("pqe.fleet.control.") &&
        !row.application_name.endsWith(".settlement"),
    ).length <= 18,
  );
  assert.ok(rows.length <= 24, "Contenders must fit the declared operations reserve");
  const workerStates = [];
  for (const worker of workers) {
    if (
      !retiring.has(worker.reservation.generation) &&
      worker.rpc.child.exitCode === null &&
      worker.rpc.child.signalCode === null
    ) {
      let value;
      try {
        value = await worker.snapshot();
      } catch (error) {
        if (retiring.has(worker.reservation.generation)) {
          continue;
        }
        throw error;
      }
      assert.equal(value.warnings, 0);
      assert.equal(value.unhandled, 0);
      if (value.status.catalog.kind === "postgres") {
        assert.ok(value.status.catalog.pool.total <= 6);
        assert.ok(value.status.catalog.settlementPool.total <= 1);
      }
      workerStates.push({ generation: worker.reservation.generation, snapshot: value });
    }
  }
  const value = {
    at: new Date().toISOString(),
    journal: state,
    readerBackends: rows,
    workers: workerStates,
  };
  samples.push(value);
  return value;
}
async function resumeBackend() {
  if (suspended) {
    const target = suspended;
    const row = (await readers()).find(
      (value) =>
        value.pid === target.pid &&
        value.backendStart === target.backendStart &&
        value.application_name === target.applicationName,
    );
    if (row) {
      process.kill(row.pid, "SIGCONT");
    }
    suspended = undefined;
  }
  if (watchdog) {
    if (watchdog.child.connected) {
      watchdog.child.send({ resume: true }, () => undefined);
    }
    await watchdog.exited();
    watchdog = undefined;
  }
}
const onUnhandled = () => {
  runtimeFailures.push("UNHANDLED_REJECTION");
};
const onWarning = (error: Error) => {
  if (error.name === "MaxListenersExceededWarning") {
    runtimeFailures.push(error.name);
  }
};
async function sourceFiles(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory()
          ? sourceFiles(`${path}/${entry.name}`)
          : Promise.resolve([`${path}/${entry.name}`]),
      ),
    )
  ).flat();
}
before(async () => {
  await mkdir(".runtime", { recursive: true });
  const lock = await open(".runtime/resilience.lock", "wx", 0o600);
  locked = true;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, kind: "coordinator-recovery", runId }));
  } finally {
    await lock.close();
  }
  await mkdir(directory, { recursive: true });
  const disk = await statfs(".");
  assert.ok(disk.bavail * disk.bsize > 512 * 1024 * 1024);
  process.on("unhandledRejection", onUnhandled);
  process.on("warning", onWarning);
  admin = await observer();
  admin.on("error", () => {
    runtimeFailures.push("OBSERVER_LOST");
  });
  assert.equal((await readers()).length, 0, "Stop the preview and other database suites first");
  const limits = await admin.query<{ max: number; version: string }>(
    "SELECT current_setting('max_connections')::integer AS max,current_setting('server_version') AS version",
  );
  assert.equal(limits.rows[0]?.max, 64);
  const config = await loadPostgresConfig();
  journalFile = canonicalFleetJournal(config);
  const existing = await journal();
  assert.equal(existing.clusterId, config.clusterId);
  assert.equal(existing.reservations.length, 0, "Existing debt must be reconciled, never reset");
  fleetId = existing.fleetId;
  const hashes: Record<string, string> = {};
  for (const file of [
    ...(await sourceFiles("src")),
    ...(await sourceFiles("tests/fleet")),
    ...(await sourceFiles("tests/coordinator-recovery")),
    "package.json",
    "package-lock.json",
    "eslint.config.mjs",
    ".prettierrc.json",
  ]) {
    hashes[file] = hash(await readFile(file));
  }
  await writeFile(
    `${directory}/manifest.json`,
    JSON.stringify(
      {
        runId,
        createdAt: new Date().toISOString(),
        plan: localFleetPlan,
        envelope: connectionEnvelope(),
        environment: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          postgres: limits.rows[0]?.version,
          pg: "8.23.1",
        },
        sourceSha256: hashes,
        criteria: [
          "One admitted coordinator, including two simultaneous recovery contenders",
          "A live writer intent fences a lost PostgreSQL session before owner publication",
          "No missing/corrupt metadata reset or acknowledgement-only debt clearing",
          "Journal before/after atomic rename crash windows preserve conservative admission",
          "Whole generation debt survives coordinator and worker SIGKILL; release requires OS and database absence",
          "Reader backends including up to two contenders <=24; business backends <=18; conservative envelope <=64",
          "Final journal, reader backends, active leases and all owned processes return to zero",
        ],
      },
      null,
      2,
    ) + "\n",
  );
  await start();
  for (const slot of [0, 1]) {
    workers.push(await Worker.start(active(), slot, `${directory}/worker-${slot}.log`));
  }
  proxy = new FleetProxy();
  await proxy.configure([0, 1]);
  await cohort(30, 30);
  sampler = setInterval(() => {
    if (inSample || monitorPaused) {
      return;
    }
    inSample = record()
      .then(() => undefined)
      .catch(() => {
        runtimeFailures.push("MONITOR_FAILED");
      })
      .finally(() => {
        inSample = undefined;
      });
  }, 100);
});
after(async () => {
  if (!locked) {
    return;
  }
  if (sampler) {
    clearInterval(sampler);
  }
  await inSample;
  const cleanupErrors: string[] = [];
  let remaining: number | null = null;
  try {
    await resumeBackend();
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error.message : "RESUME_FAILED");
  }
  for (const worker of workers) {
    try {
      await worker.rpc.terminate();
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message : "WORKER_CLEANUP_FAILED");
    }
  }
  for (const child of children) {
    if (
      child !== coordinator?.rpc &&
      child.child.exitCode === null &&
      child.child.signalCode === null
    ) {
      await child.terminate();
    }
  }
  try {
    if (journalFile) {
      if (coordinator) {
        try {
          await coordinator.snapshot();
        } catch {
          await coordinator.rpc.terminate();
          coordinator = undefined;
        }
      }
      if (!coordinator) {
        await start({ recoverStaleOwner: true });
      }
      for (const row of (await active().snapshot()).reservations) {
        if (row.state === "reserved") {
          assert.equal(await active().rpc.call("abandon", row.generation), true);
        } else {
          await active().transition(row.generation, "exited");
          await until(async () => active().reconcile(row.generation), Boolean, 3000);
        }
      }
      const final = await active().snapshot();
      assert.equal(reservedCapacity(final), 0);
      await writeFile(`${directory}/journal-final.json`, JSON.stringify(final, null, 2) + "\n");
      await closeCoordinator();
    }
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error.message : "COORDINATOR_CLEANUP_FAILED");
  }
  for (const child of children) {
    if (child.child.exitCode === null && child.child.signalCode === null) {
      await child.terminate();
    }
  }
  if (proxy) {
    await proxy.close();
  }
  if (admin) {
    try {
      remaining = await until(readers, (rows) => rows.length === 0, 5000).then(
        (rows) => rows.length,
      );
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message : "PG_CLEANUP_FAILED");
    } finally {
      await admin.end();
    }
  }
  process.off("unhandledRejection", onUnhandled);
  process.off("warning", onWarning);
  await writeFile(`${directory}/samples.json`, JSON.stringify(samples, null, 2) + "\n");
  await writeFile(
    `${directory}/result.json`,
    JSON.stringify(
      {
        runId,
        finishedAt: new Date().toISOString(),
        checks,
        cleanupErrors,
        remainingReaderBackends: remaining,
        runtimeFailures,
        proxyErrors: proxy?.errors ?? [],
        childExits: children.map((child) => ({
          pid: child.child.pid,
          code: child.child.exitCode,
          signal: child.child.signalCode,
        })),
        scope:
          "Single host, trusted canonical local journal and process-intent fencing; no distributed consensus, power-loss or database-failover qualification",
      },
      null,
      2,
    ) + "\n",
  );
  await unlink(".runtime/resilience.lock");
  assert.deepEqual(cleanupErrors, []);
  assert.deepEqual(runtimeFailures, []);
  assert.equal(remaining, 0);
});
function qualify(name: string, action: () => Promise<unknown>) {
  void test(name, { timeout: 30_000 }, async () => {
    const started = performance.now();
    if (failed) {
      checks.push({ name, status: "blocked", durationMs: 0, details: "EARLIER_SCENARIO_FAILED" });
      throw new Error("EARLIER_SCENARIO_FAILED");
    }
    try {
      const details = await action();
      checks.push({ name, status: "passed", durationMs: performance.now() - started, details });
    } catch (error) {
      failed = true;
      checks.push({
        name,
        status: "failed",
        durationMs: performance.now() - started,
        details: error instanceof Error ? error.message : "failure",
      });
      throw error;
    }
  });
}

qualify("two contenders cannot replace a live coordinator or mutate its journal", async () => {
  const before = await readFile(journalFile);
  const originalOwner = await owner();
  const attempts = await Promise.all([
    spawnCoordinator({ recoverStaleOwner: true }),
    spawnCoordinator(),
  ]);
  const denied = await Promise.all(
    attempts.map((rpc) => rejected(rpc, "FLEET_COORDINATOR_LOCK_BUSY")),
  );
  assert.deepEqual(await readFile(journalFile), before);
  assert.deepEqual(await owner(), originalOwner);
  return { denied, owner: originalOwner, reserved: reservedCapacity(await active().snapshot()) };
});
qualify(
  "a live admitted owner with a lost database session cannot mutate or be replaced",
  async () => {
    const before = await readFile(journalFile);
    const previous = await owner();
    const sessions = (await readers()).filter((row) =>
      row.application_name.startsWith("pqe.fleet.control."),
    );
    assert.equal(sessions.length, 1);
    const session = sessions[0];
    assert.ok(session);
    const result = await observerClient().query<{ terminated: boolean }>(
      "SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz AND application_name=$3 AND usename='pqe_reader' AND datname=current_database()",
      [session.pid, session.backendStart, session.application_name],
    );
    assert.equal(result.rows[0]?.terminated, true);
    await until(readers, (rows) => rows.every((row) => row.pid !== session.pid));
    assert.equal(processAbsent(previous.pid), false);
    const denied = await rejected(
      await spawnCoordinator({ recoverStaleOwner: true }),
      "FLEET_WRITER_STILL_ALIVE",
    );
    await assert.rejects(active().reserve(2), /FLEET_COORDINATOR_UNAVAILABLE/u);
    await assert.rejects(active().snapshot(), /FLEET_COORDINATOR_UNAVAILABLE/u);
    assert.deepEqual(await owner(), previous);
    assert.deepEqual(await readFile(journalFile), before);
    await killCoordinator();
    await start({ recoverStaleOwner: true });
    assert.deepEqual(await readFile(journalFile), before);
    return {
      previous,
      terminatedSession: session,
      denied,
      oldOwnerMutationsDenied: true,
      replacement: await owner(),
      reserved: reservedCapacity(await journal()),
    };
  },
);
qualify(
  "SIGKILL leaves a stale owner and two explicit recovery contenders elect exactly one",
  async () => {
    const before = await journal();
    const previous = await owner();
    await killCoordinator();
    assert.ok(processAbsent(previous.pid));
    assert.deepEqual(await owner(), previous);
    const defaultDenied = await rejected(
      await spawnCoordinator(),
      "FLEET_STALE_OWNER_RECOVERY_REQUIRED",
    );
    const election = await elect();
    assert.notEqual(election.winner.token, previous.token);
    assert.deepEqual(await active().snapshot(), before);
    const reservation = await active().reserve(2);
    assert.equal(reservedCapacity(await journal()), 18);
    await assert.rejects(active().reserve(2), /FLEET_SLOT_OCCUPIED/u);
    assert.equal(await active().rpc.call("abandon", reservation.generation), true);
    return { previous, defaultDenied, election, before, recovered: await journal() };
  },
);
qualify(
  "a live pre-publication writer fences takeover after its PostgreSQL session is terminated",
  async () => {
    const before = await readFile(journalFile);
    const previous = await owner();
    await killCoordinator();
    const candidate = await spawnCoordinator({
      recoverStaleOwner: true,
      barrier: "writer_registered",
    });
    await checkpoint(candidate, "writer_registered");
    const sessions = (await readers()).filter((row) =>
      row.application_name.startsWith("pqe.fleet.control."),
    );
    assert.equal(sessions.length, 1);
    const session = sessions[0];
    assert.ok(session);
    const terminated = await observerClient().query<{ terminated: boolean }>(
      "SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz AND application_name=$3 AND usename='pqe_reader' AND datname=current_database()",
      [session.pid, session.backendStart, session.application_name],
    );
    assert.equal(terminated.rows[0]?.terminated, true);
    await until(readers, (rows) => rows.every((row) => row.pid !== session.pid));
    assert.ok(candidate.child.pid && !processAbsent(candidate.child.pid));
    const denied = await rejected(
      await spawnCoordinator({ recoverStaleOwner: true }),
      "FLEET_WRITER_STILL_ALIVE",
    );
    assert.deepEqual(await owner(), previous);
    assert.deepEqual(await readFile(journalFile), before);
    await candidate.call("releaseCheckpoint");
    await rejected(candidate, "FLEET_COORDINATOR_UNAVAILABLE");
    await start({ recoverStaleOwner: true });
    assert.deepEqual(await readFile(journalFile), before);
    return {
      previous,
      terminatedSession: session,
      liveWriterPid: candidate.child.pid,
      denied,
      recovered: await journal(),
    };
  },
);
for (const point of ["journal_synced", "journal_renamed"] as const) {
  qualify(
    `SIGKILL at ${point} preserves the correct acknowledged or conservative reservation`,
    async () => {
      const before = await journal();
      await closeCoordinator();
      await start({ barrier: point });
      const rpc = active().rpc;
      const pending = rpc.call("reserve", 2);
      const rejectedRequest = assert.rejects(pending, /CHILD_EXITED/u);
      await checkpoint(rpc, point);
      const disk = await journal();
      assert.equal(reservedCapacity(disk), point === "journal_synced" ? 12 : 18);
      if (point === "journal_synced") {
        assert.deepEqual(disk, before);
      }
      await killCoordinator(rpc);
      await rejectedRequest;
      await start({ recoverStaleOwner: true });
      assert.deepEqual(await active().snapshot(), disk);
      const occupied = disk.reservations.find((row) => row.slot === 2);
      if (occupied) {
        await assert.rejects(active().reserve(2), /FLEET_SLOT_OCCUPIED/u);
        assert.equal(await active().rpc.call("abandon", occupied.generation), true);
      } else {
        const fresh = await active().reserve(2);
        assert.equal(await active().rpc.call("abandon", fresh.generation), true);
      }
      return {
        point,
        acknowledgementReceived: false,
        before,
        diskAtCrash: disk,
        recoveredCapacity: reservedCapacity(disk),
        settled: await journal(),
      };
    },
  );
}
qualify(
  "an unacknowledged post-rename failure permanently fences the stale cached writer",
  async () => {
    await closeCoordinator();
    await start({ barrier: "journal_renamed" });
    const rpc = active().rpc;
    const pending = rpc.call("reserve", 2);
    const rejectedRequest = assert.rejects(pending, /FLEET_CHECKPOINT_INJECTED_FAILURE/u);
    await checkpoint(rpc, "journal_renamed");
    const committed = await journal();
    assert.equal(reservedCapacity(committed), 18);
    await rpc.call("failCheckpoint");
    await rejectedRequest;
    await assert.rejects(active().reserve(2), /FLEET_COORDINATOR_UNAVAILABLE/u);
    await assert.rejects(active().snapshot(), /FLEET_COORDINATOR_UNAVAILABLE/u);
    assert.deepEqual(await journal(), committed);
    await killCoordinator();
    await start({ recoverStaleOwner: true });
    assert.deepEqual(await active().snapshot(), committed);
    const reservation = committed.reservations.find((row) => row.slot === 2);
    assert.ok(reservation);
    await assert.rejects(active().reserve(2), /FLEET_SLOT_OCCUPIED/u);
    assert.equal(await active().rpc.call("abandon", reservation.generation), true);
    return {
      acknowledgementReceived: false,
      writerPermanentlyFenced: true,
      committed,
      reservedBeforeExplicitAbandon: 18,
      settled: await journal(),
    };
  },
);
qualify(
  "SIGKILL after owner publication but before readiness is recoverable without journal changes",
  async () => {
    const before = await readFile(journalFile);
    await closeCoordinator();
    const candidate = await spawnCoordinator({ barrier: "owner_published" });
    await checkpoint(candidate, "owner_published");
    const published = await owner();
    await killCoordinator(candidate);
    await start({ recoverStaleOwner: true });
    assert.deepEqual(await readFile(journalFile), before);
    assert.notEqual((await owner()).token, published.token);
    return { published, replacement: await owner(), journalHash: hash(before) };
  },
);
qualify(
  "missing journal and corrupt owner fail closed without resetting the connection budget",
  async () => {
    const reservation = await active().reserve(2);
    const before = await readFile(journalFile);
    await killCoordinator();
    monitorPaused = true;
    await inSample;
    const backup = journalFile + ".unavailable-" + randomUUID();
    await rename(journalFile, backup);
    let missing: unknown;
    try {
      missing = await rejected(
        await spawnCoordinator({ recoverStaleOwner: true, initialize: true }),
        "FLEET_JOURNAL_MISSING",
      );
      await assert.rejects(access(journalFile));
    } finally {
      assert.deepEqual(await readFile(backup), before);
      await assert.rejects(access(journalFile));
      await rename(backup, journalFile);
      monitorPaused = false;
    }
    const previous = await readFile(journalFile + ".owner");
    const corrupt = '{"version":2,"pid":0}\n';
    let invalid: unknown;
    await writeFile(journalFile + ".owner", corrupt, { mode: 0o600 });
    try {
      invalid = await rejected(
        await spawnCoordinator({ recoverStaleOwner: true }),
        "FLEET_COORDINATOR_STARTUP_FAILED",
      );
      assert.deepEqual(await readFile(journalFile), before);
    } finally {
      assert.equal(await readFile(journalFile + ".owner", "utf8"), corrupt);
      await writeFile(journalFile + ".owner", previous, { mode: 0o600 });
    }
    await start({ recoverStaleOwner: true });
    assert.equal(reservedCapacity(await active().snapshot()), 18);
    assert.equal(await active().rpc.call("abandon", reservation.generation), true);
    return {
      missing,
      invalid,
      protectedJournalHash: hash(before),
      budgetBeforeExplicitAbandon: 18,
    };
  },
);
qualify(
  "an explicitly recovered dead legacy owner migrates without changing reservations",
  async () => {
    const previous = await owner();
    const before = await readFile(journalFile);
    await killCoordinator();
    const path = journalFile + ".owner";
    assert.deepEqual(await owner(), previous);
    await unlink(path);
    await mkdir(path, { mode: 0o700 });
    await writeFile(
      path + "/owner.json",
      JSON.stringify({ pid: previous.pid, token: previous.token, fleetId: previous.fleetId }),
      { mode: 0o600 },
    );
    await start({ recoverStaleOwner: true });
    assert.deepEqual(await readFile(journalFile), before);
    return {
      legacy: previous,
      current: await owner(),
      reserved: reservedCapacity(await journal()),
    };
  },
);
qualify(
  "real cancellation debt and all 18 units survive coordinator and worker SIGKILL until backend absence",
  async () => {
    const worker = await Worker.start(active(), 2, `${directory}/worker-2-debt.log`);
    workers.push(worker);
    await proxy?.configure([0, 1, 2], true);
    await worker.call("sqlStart", { count: 1, mode: "sleep" });
    const rows = await until(readers, (values) =>
      values.some(
        (row) =>
          row.application_name === worker.reservation.applicationName &&
          row.wait_event === "PgSleep",
      ),
    );
    const target = rows.find(
      (row) =>
        row.application_name === worker.reservation.applicationName && row.wait_event === "PgSleep",
    );
    assert.ok(target);
    const identity = {
      pid: target.pid,
      backendStart: target.backendStart,
      applicationName: target.application_name,
    };
    watchdog = await launch(
      "tests/fleet/resume-backend.ts",
      identity,
      `${directory}/resume-watchdog.log`,
    );
    await watchdog.ready;
    assert.ok(
      (await readers()).some(
        (row) =>
          row.pid === identity.pid &&
          row.backendStart === identity.backendStart &&
          row.application_name === identity.applicationName,
      ),
    );
    process.kill(identity.pid, "SIGSTOP");
    suspended = identity;
    try {
      await worker.call("sqlAbort");
      assert.deepEqual(await worker.call("sqlResults"), ["CANCELLED"]);
      const local = await worker.snapshot();
      assert.equal(local.status.active.catalog, 1);
      assert.equal(local.status.catalog.kind, "postgres");
      if (local.status.catalog.kind !== "postgres") {
        throw new Error("POSTGRES_REQUIRED");
      }
      assert.equal(local.status.catalog.debt, 1);
      assert.equal(local.status.catalog.healthy, false);
      await active().transition(worker.reservation.generation, "noteDebt", 1);
      const health = await fetch(workerBase(2) + "/health");
      assert.equal(health.status, 503);
      await health.arrayBuffer();
      await proxy?.configure([0, 1], true);
      const survivors = await Promise.all([query("B"), query("C"), query("D")]);
      const before = await journal();
      const previousOwner = await owner();
      await killCoordinator();
      const election = await elect();
      assert.deepEqual(await active().snapshot(), before);
      assert.equal(reservedCapacity(before), 18);
      await assert.rejects(
        active().transition(worker.reservation.generation, "exited"),
        /FLEET_WORKER_STILL_ALIVE/u,
      );
      await assert.rejects(active().reserve(2), /FLEET_SLOT_OCCUPIED/u);
      retiring.add(worker.reservation.generation);
      worker.signal("SIGKILL");
      await worker.exited();
      await active().transition(worker.reservation.generation, "exited");
      assert.equal(await active().reconcile(worker.reservation.generation), false);
      const orphan = await journal();
      await writeFile(
        `${directory}/journal-during-orphan.json`,
        JSON.stringify(orphan, null, 2) + "\n",
      );
      await killCoordinator();
      await start({ recoverStaleOwner: true });
      assert.deepEqual(await active().snapshot(), orphan);
      assert.equal(await active().reconcile(worker.reservation.generation), false);
      assert.equal(reservedCapacity(await journal()), 18);
      assert.ok(
        (await readers()).some(
          (row) => row.pid === identity.pid && row.backendStart === identity.backendStart,
        ),
      );
      await resumeBackend();
      await until(
        readers,
        (values) =>
          values.every(
            (row) =>
              row.application_name !== identity.applicationName &&
              row.application_name !== identity.applicationName + ".settlement",
          ),
        5000,
      );
      assert.equal(await active().reconcile(worker.reservation.generation), true);
      assert.equal(reservedCapacity(await journal()), 12);
      const replacement = await Worker.start(active(), 2, `${directory}/worker-2-replacement.log`);
      workers.push(replacement);
      assert.notEqual(replacement.reservation.generation, worker.reservation.generation);
      await proxy?.configure([0, 1, 2], true);
      const recovery = await cohort(90, 30);
      return {
        identity,
        local,
        previousOwner,
        election,
        before,
        orphan,
        workerKilled: true,
        coordinatorKilledTwiceWithDebt: true,
        debtUnits: 1,
        conservativeGenerationUnits: 6,
        reservedBeforeBackendAbsence: 18,
        reservedAfterReconciliation: 12,
        replacement: replacement.reservation,
        survivors,
        recovery,
        final: await record(),
      };
    } finally {
      await resumeBackend();
    }
  },
);
