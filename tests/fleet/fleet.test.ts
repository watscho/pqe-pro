import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile, unlink, readdir, statfs } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { Client } from "pg";
import { z } from "zod";
import { canonicalFleetJournal } from "./journal.ts";
import { loadPostgresConfig } from "../postgres/config.ts";
import { journalSchema, localFleetPlan, connectionEnvelope, reservedCapacity } from "./budget.ts";
import { observer, until } from "../postgres/helpers.ts";
import { observedVersions } from "../../scripts/observed-versions.mjs";
import { Coordinator, Worker, FleetProxy, launch, type RpcChild } from "./owners.ts";
import { cohort, query, stream, workerBase, input } from "./http.ts";
import { workerSnapshotSchema } from "./contracts.ts";

const runId = new Date().toISOString().replaceAll(":", "-");
const directory = `artifacts/delivery/fleet/${runId}`;
let admin: Client;
let coordinator: Coordinator;
let proxy: FleetProxy;
let journalFile = "";
let fleetId = "";
let locked = false;
let failed = false;
let coordinatorIndex = 0;
let workerIndex = 0;
const workers = new Map<number, Worker>();
const allWorkers: Worker[] = [];
const checks: { name: string; status: string; durationMs: number; details: unknown }[] = [];
const samples: unknown[] = [];
const retiring = new Set<string>();
let monitorPaused = false;
let sampler: ReturnType<typeof setInterval> | undefined;
let inSample: Promise<void> | undefined;
let monitorError: unknown;
let suspended: { pid: number; backendStart: string; applicationName: string } | undefined;
let watchdog: RpcChild | undefined;
const sourceFiles = [
  "tests/delivery/engine.ts",
  "tests/delivery/protocol.ts",
  "src/execution/application/generic-engine.ts",
  "src/execution/application/execution-owner.ts",
  "src/execution/application/source-facade.ts",
  "src/execution/presentation/node/query-server.ts",
  "src/execution/presentation/node/node-exchange.ts",
  "src/execution/presentation/node/request-body.ts",
  "tests/postgres/reader.ts",
  "tests/postgres/catalog.ts",
  "tests/delivery/resources.ts",
  "tests/delivery/server.ts",
  "tests/delivery/shutdown.ts",
  "tests/delivery/main.ts",
  ...(await readdir("tests/fleet"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `tests/fleet/${name}`),
];
const sourceHashes: Record<string, string> = {};
for (const file of sourceFiles) {
  sourceHashes[file] = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}
const runtimeFailures: string[] = [];
const onUnhandled = (value: unknown) =>
  runtimeFailures.push(value instanceof Error ? value.name : "unhandled");
const onWarning = (value: Error) => {
  if (value.name === "MaxListenersExceededWarning") {
    runtimeFailures.push(value.name);
  }
};
async function startCoordinator(initialize: boolean) {
  return Coordinator.start(
    journalFile,
    fleetId,
    initialize,
    `${directory}/coordinator-${++coordinatorIndex}.log`,
  );
}
async function add(slot: number, drainMs = 1500) {
  const worker = await Worker.start(
    coordinator,
    slot,
    `${directory}/worker-${slot}-${++workerIndex}.log`,
    drainMs,
  );
  workers.set(slot, worker);
  allWorkers.push(worker);
  return worker;
}
async function snapshots() {
  const values = await Promise.all(
    [...workers.values()]
      .filter(
        (worker) =>
          !retiring.has(worker.reservation.generation) &&
          worker.rpc.child.exitCode === null &&
          worker.rpc.child.signalCode === null,
      )
      .map(async (worker) => {
        try {
          return { slot: worker.reservation.slot, value: await worker.snapshot() };
        } catch (error) {
          if (retiring.has(worker.reservation.generation)) {
            return null;
          }
          throw error;
        }
      }),
  );
  return values.filter((value) => value !== null);
}
async function db() {
  const result = await admin.query<{
    application_name: string;
    pid: number;
    backendStart: string;
    state: string;
    wait_event: string | null;
    query: string;
  }>(
    "SELECT application_name,pid,backend_start::text AS \"backendStart\",state,wait_event,query FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_reader'",
  );
  return result.rows;
}
async function record() {
  const values = await snapshots();
  // The sessions and the journal cannot be read at one moment. A reservation outlives its sessions,
  // so the journal names each session just before or just after they are read. A session that
  // outlives its reservation fails here at the latest in the next sample.
  const earlier = await coordinator.snapshot();
  const rows = await db();
  const journal = await coordinator.snapshot();
  assert.ok(reservedCapacity(journal) <= 18);
  const names = new Set(
    [...earlier.reservations, ...journal.reservations].flatMap((row) => [
      row.applicationName,
      row.applicationName + ".settlement",
    ]),
  );
  for (const row of rows) {
    assert.ok(
      names.has(row.application_name) || row.application_name.startsWith("pqe.fleet.control."),
      "Unbudgeted reader backend",
    );
  }
  for (const item of values) {
    assert.equal(item.value.warnings, 0);
    assert.equal(item.value.unhandled, 0);
    const source = item.value.status.catalog;
    assert.equal(source.kind, "postgres");
    if (source.kind === "postgres") {
      assert.ok(source.pool.total <= 6);
      assert.ok(source.settlementPool.total <= 1);
    }
    assert.ok(item.value.cancelTransports.active <= 6);
  }
  const sample = {
    at: new Date().toISOString(),
    workers: values,
    journal,
    readerBackends: rows.map(({ application_name, pid, state, wait_event }) => ({
      applicationName: application_name,
      pid,
      state,
      waitEvent: wait_event,
    })),
  };
  samples.push(sample);
  return sample;
}
async function settled(remote = true) {
  return until(
    snapshots,
    (values) =>
      values.every(
        ({ value }) =>
          Object.values(value.status.active).every((count) => count === 0) &&
          value.ownedRequests === 0 &&
          (!remote || value.status.simulator.active === 0),
      ),
    5000,
  );
}
async function retire(worker: Worker) {
  await worker.exited();
  await coordinator.transition(worker.reservation.generation, "exited");
  await until(async () => coordinator.reconcile(worker.reservation.generation), Boolean, 3000);
  workers.delete(worker.reservation.slot);
}
async function resumeBackend() {
  if (suspended) {
    const target = suspended;
    const match = await admin.query<{ present: boolean }>(
      "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz AND application_name=$3 AND usename='pqe_reader') AS present",
      [target.pid, target.backendStart, target.applicationName],
    );
    if (match.rows[0]?.present) {
      process.kill(target.pid, "SIGCONT");
    }
    suspended = undefined;
  }
  if (watchdog) {
    if (watchdog.child.connected) {
      watchdog.child.send({ resume: true }, () => {
        /* Explicit no-op: this callback has no owned work. */
      });
    }
    await watchdog.exited();
    watchdog = undefined;
  }
}
before(async () => {
  await mkdir(".runtime", { recursive: true });
  const lock = await open(".runtime/resilience.lock", "wx", 0o600);
  locked = true;
  await lock.writeFile(JSON.stringify({ pid: process.pid, kind: "fleet", runId }));
  await lock.close();
  await mkdir(directory, { recursive: true });
  const disk = await statfs(".");
  assert.ok(disk.bavail * disk.bsize > 512 * 1024 * 1024);
  process.on("unhandledRejection", onUnhandled);
  process.on("warning", onWarning);
  admin = await observer();
  admin.on("error", () => {
    runtimeFailures.push("OBSERVER_LOST");
  });
  const limits = await admin.query<{ max: number }>(
    "SELECT current_setting('max_connections')::integer AS max",
  );
  assert.equal(limits.rows[0]?.max, 64);
  const serverVersion = (
    await admin.query<{ version: string }>("SELECT current_setting('server_version') AS version")
  ).rows[0]?.version;
  assert.equal(
    (await db()).length,
    0,
    "Stop the normal preview and other DB suites before fleet qualification",
  );
  const config = await loadPostgresConfig();
  journalFile = canonicalFleetJournal(config);
  let initialize = false;
  try {
    const existing = journalSchema.parse(JSON.parse(await readFile(journalFile, "utf8")));
    assert.equal(existing.clusterId, config.clusterId);
    assert.equal(
      existing.reservations.length,
      0,
      "Existing fleet debt must be explicitly reconciled, never reset",
    );
    fleetId = existing.fleetId;
  } catch (error) {
    if (Reflect.get(Object(error), "code") !== "ENOENT") {
      throw error;
    }
    fleetId = randomUUID();
    initialize = true;
  }
  await writeFile(
    `${directory}/manifest.json`,
    JSON.stringify(
      {
        runId,
        createdAt: new Date().toISOString(),
        plan: localFleetPlan,
        envelope: connectionEnvelope(),
        sourceSha256: sourceHashes,
        versions: await observedVersions(serverVersion),
        scope:
          "Three local admitted workers, canonical single-host journal, no surge. SIGSTOP targets one verified owned PG backend with an independent 15-second SIGCONT watchdog. Supervisor restart is graceful; worker crash is SIGKILL.",
      },
      null,
      2,
    ) + "\n",
  );
  coordinator = await startCoordinator(initialize);
  proxy = new FleetProxy();
});
after(async () => {
  if (!locked) {
    return;
  }
  if (sampler) {
    clearInterval(sampler);
  }
  await inSample;
  let cleanupFailure: string | null = null;
  let remaining: number | null = null;
  try {
    await resumeBackend();
    for (const worker of allWorkers) {
      if (worker.rpc.child.exitCode === null && worker.rpc.child.signalCode === null) {
        await worker.rpc.terminate();
      }
    }
    if (coordinator) {
      const state = await coordinator.snapshot();
      for (const row of state.reservations) {
        if (row.state === "reserved") {
          await coordinator.rpc.call("abandon", row.generation);
        } else {
          await coordinator.transition(row.generation, "exited");
          assert.equal(await coordinator.reconcile(row.generation), true);
        }
      }
      assert.equal(reservedCapacity(await coordinator.snapshot()), 0);
      await writeFile(
        `${directory}/journal-final.json`,
        JSON.stringify(await coordinator.snapshot(), null, 2) + "\n",
      );
      await coordinator.close();
    }
    if (proxy) {
      await proxy.close();
    }
    if (admin) {
      remaining = await until(
        async () => (await db()).length,
        (count) => count === 0,
        5000,
      );
      await admin.end();
    }
  } catch (error) {
    cleanupFailure = error instanceof Error ? error.message : "cleanup failed";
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
        plan: localFleetPlan,
        envelope: connectionEnvelope(),
        checks,
        remainingReaderBackends: remaining,
        cleanupFailure,
        monitorError: monitorError instanceof Error ? monitorError.message : (monitorError ?? null),
        runtimeFailures,
        proxyErrors: proxy?.errors ?? [],
        proxyReloadMs: proxy?.reloadMs ?? [],
        journalFile,
        limitations: [
          "Single host and one canonical local coordinator journal; no distributed HA or power-loss qualification",
          "Three reservations include running, draining and orphan debt; no surge slot",
          "Unmanaged standalone processes and production auth/provider/TLS/PgBouncer/PG18 are outside this budget",
          "Worker crash is real SIGKILL; coordinator reload is a graceful process restart",
          "One verified PG backend is SIGSTOP/SIGCONT fault-injected with an independent watchdog; no cluster shutdown or data/schema reset",
        ],
      },
      null,
      2,
    ) + "\n",
  );
  await unlink(".runtime/resilience.lock");
  assert.equal(cleanupFailure, null);
  assert.equal(monitorError, undefined);
  assert.deepEqual(runtimeFailures, []);
});
function qualify(name: string, action: () => Promise<unknown>) {
  void test(name, { timeout: 30_000 }, async () => {
    if (failed) {
      throw new Error("EARLIER_FLEET_SCENARIO_FAILED");
    }
    const start = performance.now();
    try {
      const details = await action();
      checks.push({ name, status: "passed", durationMs: performance.now() - start, details });
    } catch (error) {
      failed = true;
      checks.push({
        name,
        status: "failed",
        durationMs: performance.now() - start,
        details: error instanceof Error ? error.message : "failure",
      });
      throw error;
    }
  });
}

qualify(
  "two then three processes share an admitted connection envelope through Nginx",
  async () => {
    await add(0);
    await add(1);
    await proxy.configure([0, 1]);
    const two = await cohort(90, 30);
    await add(2);
    await proxy.configure([0, 1, 2], true);
    const three = await cohort(180, 60);
    await settled();
    const observed = await record();
    assert.equal(reservedCapacity(observed.journal), 18);
    await assert.rejects(coordinator.reserve(2), /FLEET_SLOT_OCCUPIED/u);
    await assert.rejects(coordinator.reserve(3), /FLEET_SLOT_INVALID/u);
    const used = new Set(three.results.flatMap((value) => value.upstreams));
    assert.deepEqual([...used].sort(), ["127.0.0.1:9681", "127.0.0.1:9691", "127.0.0.1:9701"]);
    sampler = setInterval(() => {
      if (inSample || monitorPaused) {
        return;
      }
      inSample = record()
        .then(() => {
          /* Explicit no-op: this callback has no owned work. */
        })
        .catch((error: unknown) => {
          monitorError ??= error;
        })
        .finally(() => {
          inSample = undefined;
        });
    }, 100);
    return { two, three, observed };
  },
);

qualify(
  "three saturated pools cancel 90 real SQL operations without freeing the shared budget early",
  async () => {
    const waves = [];
    for (let wave = 0; wave < 5; wave++) {
      if (wave === 0) {
        await admin.query("SELECT pg_advisory_lock(782103,400)");
      }
      try {
        await Promise.all(
          [...workers.values()].map((worker) =>
            worker.call("sqlStart", { count: 6, mode: wave === 0 ? "lock" : "sleep" }),
          ),
        );
        const wait = wave === 0 ? "advisory" : "PgSleep";
        const active = await until(
          db,
          (rows) =>
            rows.filter((row) => row.wait_event === wait && row.application_name !== "").length ===
            18,
        );
        const peak = await record();
        assert.equal(
          peak.workers.reduce((sum, item) => sum + item.value.status.active.catalog, 0),
          18,
        );
        if (wave === 0) {
          for (const slot of [0, 1, 2]) {
            const response = await fetch(workerBase(slot) + "/v1/query/json", {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify({ ...input, defer: [] }),
            });
            assert.equal(response.status, 503);
            await response.arrayBuffer();
          }
        }
        const start = performance.now();
        await Promise.all([...workers.values()].map((worker) => worker.call("sqlAbort")));
        const results = await Promise.all(
          [...workers.values()].map((worker) => worker.call("sqlResults")),
        );
        assert.ok(
          results.every(
            (value) =>
              Array.isArray(value) &&
              value.length === 6 &&
              value.every((code) => code === "CANCELLED"),
          ),
        );
        const elapsedMs = performance.now() - start;
        await settled();
        for (const worker of workers.values()) {
          assert.equal(await worker.call("tenantCheck"), "Tenant B Aeris chair");
        }
        const state = await snapshots();
        assert.ok(
          state.every(
            ({ value }) => value.cancelTransports.active === 0 && value.cancelTransports.peak === 6,
          ),
        );
        waves.push({
          wave: wave + 1,
          independentlyObservedWaiting: active.filter((row) => row.wait_event === wait).length,
          elapsedMs,
          state,
        });
      } finally {
        if (wave === 0) {
          await admin.query("SELECT pg_advisory_unlock(782103,400)");
        }
      }
    }
    for (const slot of [0, 1, 2]) {
      assert.equal((await query("B", workerBase(slot))).status, "full");
    }
    return { sqlCancellations: 90, waves };
  },
);

qualify(
  "120 HTTP cancellations across three workers preserve explicit local_io remote work",
  async () => {
    const before = await snapshots();
    const waves = [];
    for (let wave = 0; wave < 10; wave++) {
      await Promise.all([...workers.values()].map((worker) => worker.call("scenario", "blocked")));
      const handles = await Promise.all(
        [0, 1, 2].flatMap((slot) => Array.from({ length: 4 }, () => stream(slot))),
      );
      await until(snapshots, (values) =>
        values.every(({ value }) => value.status.simulator.active === 4),
      );
      await Promise.all(handles.map((handle) => handle.cancel()));
      const local = await settled(false);
      assert.ok(local.every(({ value }) => value.status.simulator.active === 4));
      await Promise.all([...workers.values()].map((worker) => worker.call("release")));
      await settled();
      waves.push({ wave: wave + 1, localReleased: true, remoteStillActiveBeforeRelease: 12 });
    }
    const final = await snapshots();
    const delta =
      final.reduce((sum, item) => sum + item.value.status.counters.unknownRemoteOutcomes, 0) -
      before.reduce((sum, item) => sum + item.value.status.counters.unknownRemoteOutcomes, 0);
    assert.equal(delta, 120);
    await Promise.all([...workers.values()].map((worker) => worker.call("scenario", "fast")));
    return { httpCancellations: 120, unknownRemoteOutcomes: delta, waves, final };
  },
);

qualify(
  "SIGTERM drains accepted traffic while surviving workers continue and old capacity remains reserved",
  async () => {
    const worker = workers.get(2);
    assert.ok(worker);
    await proxy.configure([0, 1], true);
    await worker.call("scenario", "blocked");
    const handle = await stream(2);
    await until(
      async () => worker.snapshot(),
      (value) => value.status.simulator.active === 1,
    );
    await coordinator.transition(worker.reservation.generation, "drain");
    retiring.add(worker.reservation.generation);
    const start = performance.now();
    worker.signal("SIGTERM");
    await until(
      async () => worker.rpc.events,
      (events) => events.some((event) => Reflect.get(Object(event.data), "event") === "draining"),
    );
    await worker.call("release");
    const survivor = await Promise.all([query("B"), query("C"), query("D")]);
    const completion = await handle.finish();
    assert.equal(completion.completion?.status, "full", JSON.stringify(completion.completion));
    await worker.exited();
    assert.equal(worker.rpc.child.exitCode, 0);
    const closed = z
      .strictObject({
        report: z.strictObject({
          hardCutoff: z.boolean(),
          ownedRequests: z.number(),
          catalogDebt: z.number(),
        }),
        snapshot: workerSnapshotSchema,
      })
      .parse(worker.rpc.closed);
    assert.equal(closed.report.hardCutoff, false);
    assert.equal(closed.report.ownedRequests, 0);
    assert.equal(closed.report.catalogDebt, 0);
    const exitedMs = performance.now() - start;
    assert.ok(exitedMs < 5000);
    assert.equal(reservedCapacity(await coordinator.snapshot()), 18);
    await retire(worker);
    assert.equal(reservedCapacity(await coordinator.snapshot()), 12);
    const replacement = await add(2, 150);
    assert.notEqual(replacement.reservation.generation, worker.reservation.generation);
    await proxy.configure([0, 1, 2], true);
    return {
      policy: { drainMs: 1500, hardMs: 5000 },
      survivor,
      closed,
      exitedMs,
      elapsedMs: performance.now() - start,
      replacement: replacement.reservation,
    };
  },
);

qualify(
  "short explicit drain cutoff resolves pending delivery before clean process exit",
  async () => {
    const worker = workers.get(2);
    assert.ok(worker);
    await proxy.configure([0, 1], true);
    await worker.call("scenario", "blocked");
    const handle = await stream(2);
    await until(
      async () => worker.snapshot(),
      (value) => value.status.simulator.active === 1,
    );
    await coordinator.transition(worker.reservation.generation, "drain");
    retiring.add(worker.reservation.generation);
    worker.signal("SIGTERM");
    const completed = await handle.finish();
    assert.equal(completed.completion?.status, "partial");
    assert.equal(completed.completion.reason, "server_shutdown");
    await worker.exited();
    assert.equal(worker.rpc.child.exitCode, 0);
    const closed = worker.rpc.closed;
    await retire(worker);
    await add(2);
    await proxy.configure([0, 1, 2], true);
    return { testOnlyDrainMs: 150, closed, completion: completed.completion };
  },
);

qualify(
  "worker crash and supervisor process reload preserve debt until the old PostgreSQL backend disappears",
  async () => {
    const worker = workers.get(2);
    assert.ok(worker);
    await worker.call("sqlStart", { count: 1, mode: "sleep" });
    const targetRows = await until(db, (rows) =>
      rows.some(
        (row) =>
          row.application_name === worker.reservation.applicationName &&
          row.wait_event === "PgSleep",
      ),
    );
    const target = targetRows.find(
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
    const confirm = await db();
    assert.ok(
      confirm.some(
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
      assert.equal(local.status.catalog.kind, "postgres");
      if (local.status.catalog.kind !== "postgres") {
        throw new Error("POSTGRES_REQUIRED");
      }
      assert.equal(local.status.catalog.debt, 1);
      assert.equal(local.status.catalog.healthy, false);
      assert.equal(local.status.active.catalog, 1);
      await coordinator.transition(worker.reservation.generation, "noteDebt", 1);
      const health = await fetch(workerBase(2) + "/health");
      assert.equal(health.status, 503);
      await health.arrayBuffer();
      await proxy.configure([0, 1], true);
      const survivors = await Promise.all([query("B"), query("C"), query("D")]);
      retiring.add(worker.reservation.generation);
      worker.signal("SIGKILL");
      await worker.exited();
      assert.equal(worker.rpc.child.signalCode, "SIGKILL");
      const persistedBefore = await coordinator.snapshot();
      const oldCoordinatorPid = coordinator.rpc.child.pid;
      monitorPaused = true;
      await inSample;
      await coordinator.close();
      coordinator = await startCoordinator(false);
      monitorPaused = false;
      assert.notEqual(coordinator.rpc.child.pid, oldCoordinatorPid);
      const reloaded = await coordinator.snapshot();
      assert.deepEqual(reloaded, persistedBefore);
      assert.equal(reservedCapacity(reloaded), 18);
      await assert.rejects(coordinator.reserve(2), /FLEET_SLOT_OCCUPIED/u);
      await assert.rejects(
        coordinator.reconcile(worker.reservation.generation),
        /FLEET_GENERATION_NOT_EXITED/u,
      );
      await coordinator.transition(worker.reservation.generation, "exited");
      assert.equal(await coordinator.reconcile(worker.reservation.generation), false);
      assert.equal(reservedCapacity(await coordinator.snapshot()), 18);
      const stillPresent = await db();
      assert.ok(
        stillPresent.some(
          (row) => row.pid === identity.pid && row.backendStart === identity.backendStart,
        ),
      );
      await writeFile(
        `${directory}/journal-during-orphan.json`,
        JSON.stringify(await coordinator.snapshot(), null, 2) + "\n",
      );
      await resumeBackend();
      await until(
        db,
        (rows) =>
          rows.every(
            (row) =>
              row.application_name !== identity.applicationName &&
              row.application_name !== identity.applicationName + ".settlement",
          ),
        5000,
      );
      assert.equal(await coordinator.reconcile(worker.reservation.generation), true);
      assert.equal(reservedCapacity(await coordinator.snapshot()), 12);
      workers.delete(2);
      const replacement = await add(2);
      await proxy.configure([0, 1, 2], true);
      const recovery = await cohort(90, 30);
      await settled();
      return {
        localDebtBeforeCrash: 1,
        conservativeGenerationDebt: 6,
        persistedBefore,
        reloaded,
        coordinatorProcessChanged: true,
        oldBackendObservedAfterWorkerDeath: true,
        noReleaseByTimerOrLocalMapReset: true,
        survivors,
        replacement: replacement.reservation,
        recovery,
        final: await record(),
      };
    } finally {
      await resumeBackend();
    }
  },
);
