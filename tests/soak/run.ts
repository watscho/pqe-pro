import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, writeFile, unlink, statfs } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { Client } from "pg";
import { profile, schedule, slope, type RequestResult, type Telemetry } from "./contracts.ts";
import { request } from "./client.ts";
import { JsonLines, startApplication, startProxy, stop } from "./owners.ts";
import { assertNoForeignClients, observer, until, context } from "../postgres/helpers.ts";
import { PostgresExecutor } from "../postgres/reader.ts";
import { loadPostgresConfig } from "../postgres/config.ts";
import { BoundedGate } from "../delivery/resources.ts";
import { fixtureScopeA, fixtureScopeB } from "../delivery/identities.ts";
import { FixtureError } from "../delivery/fixtures.ts";
import { command } from "../resilience/harness.ts";

const args = process.argv.slice(2);
assert.ok(
  args.length === 0 || (args.length === 1 && args[0] === "--smoke"),
  "Use no arguments for the full soak, or --smoke for preflight only",
);
const smoke = args[0] === "--smoke";
const configuration = {
  ...profile,
  warmupSeconds: smoke ? 15 : profile.warmupSeconds,
  cycles: smoke ? 2 : profile.cycles,
  cycleSeconds: smoke ? 20 : profile.cycleSeconds,
};
const runId = `${new Date().toISOString().replaceAll(":", "-")}-${smoke ? "smoke" : "soak"}`;
const directory = `artifacts/delivery/soak/${runId}`;
let app: Awaited<ReturnType<typeof startApplication>> | undefined;
let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
let admin: Client | undefined;
let requests: JsonLines | undefined;
let samples: JsonLines | undefined;
let lockOwned = false;
let phase = "setup";
let fatal: Error | undefined;
let globalIndex = 0;
let activeSeconds = 0;
let loadStarted: number | undefined;
let serverVersion = "unverified";
let interval: ReturnType<typeof setInterval> | undefined;
let inSample: Promise<void> | undefined;
const startedAt = new Date().toISOString();
const started = performance.now();
const checkpoints: unknown[] = [];
const phases: unknown[] = [];
const retained: { minute: number; heapMiB: number }[] = [];
const peak = { rss: 0, heapUsed: 0, appDb: 0, appSockets: 0, sourceSockets: 0, remoteHttp: 0 };
const parentUnhandled: string[] = [];
const parentWarnings: string[] = [];
const parentUnhandledListener = (error: unknown) => {
  parentUnhandled.push(error instanceof Error ? error.name : "unknown");
  fatal ??= new Error("PARENT_UNHANDLED_REJECTION");
};
const parentWarningListener = (error: Error) => {
  if (error.name === "MaxListenersExceededWarning") {
    parentWarnings.push(error.name);
    fatal ??= new Error("PARENT_LISTENER_WARNING");
  }
};
const interrupted = () => {
  fatal ??= new Error("USER_INTERRUPTED");
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const check = () => {
  if (fatal) {
    throw fatal;
  }
};
const sourceFiles = [
  "tests/delivery/engine.ts",
  "tests/delivery/protocol.ts",
  "src/execution/application/generic-engine.ts",
  "src/execution/application/source-facade.ts",
  "tests/delivery/server.ts",
  "src/execution/presentation/node/query-server.ts",
  "src/execution/presentation/node/node-exchange.ts",
  "src/execution/presentation/node/request-body.ts",
  "tests/delivery/batch-client.ts",
  "tests/postgres/reader.ts",
  "src/execution/application/execution-owner.ts",
  "src/execution/application/bounded-event-channel.ts",
  "scripts/report-soak.mjs",
  "package.json",
  "package-lock.json",
  ...(await readdir("tests/soak"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `tests/soak/${name}`),
];
const hashes: Record<string, string> = {};
for (const file of sourceFiles) {
  hashes[file] = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function database() {
  assert.ok(admin && app);
  const value = await admin.query<{
    total: number;
    active: number;
    idleInTransaction: number;
    longIdleTransactions: number;
  }>(
    `SELECT count(*)::integer AS total,
    count(*) FILTER(WHERE state='active')::integer AS active,
    count(*) FILTER(WHERE state LIKE 'idle in transaction%')::integer AS "idleInTransaction",
    count(*) FILTER(WHERE state LIKE 'idle in transaction%' AND clock_timestamp()-xact_start>interval '1 second')::integer AS "longIdleTransactions"
    FROM pg_stat_activity WHERE application_name=$1`,
    [app.applicationName],
  );
  const row = value.rows[0];
  assert.ok(row);
  return row;
}
function inspect(value: Telemetry, db: Awaited<ReturnType<typeof database>>): void {
  assert.equal(value.status.catalog.kind, "postgres");
  assert.equal(value.status.simulator.profile, "slow");
  if (value.status.catalog.kind !== "postgres") {
    throw new Error("POSTGRES_REQUIRED");
  }
  assert.equal(value.status.catalog.debt, 0, "Unexpected PostgreSQL debt during healthy soak");
  assert.equal(value.status.catalog.healthy, true);
  assert.ok(
    value.status.catalog.pool.total <= 20 &&
      value.status.catalog.pool.waiting <= 20 &&
      db.total <= 21,
  );
  assert.ok(
    value.status.active.catalog <= 20 &&
      value.status.active.delivery <= 16 &&
      value.status.active.quarantine <= 4,
  );
  assert.equal(db.longIdleTransactions, 0);
  assert.equal(value.warnings, 0);
  assert.equal(value.unhandledRejections, 0);
  assert.ok(
    value.maxRssBytes <= profile.maximumRssBytes,
    "Application RSS high-water mark exceeds predefined bound",
  );
  assert.ok(
    value.memory.heapUsed <= profile.maximumHeapUsedBytes,
    "Application heap exceeds predefined bound",
  );
  peak.rss = Math.max(peak.rss, value.maxRssBytes);
  peak.heapUsed = Math.max(peak.heapUsed, value.memory.heapUsed);
  peak.appDb = Math.max(peak.appDb, db.total);
  peak.appSockets = Math.max(peak.appSockets, value.applicationSockets);
  peak.sourceSockets = Math.max(peak.sourceSockets, value.simulatorSockets);
  peak.remoteHttp = Math.max(peak.remoteHttp, value.status.simulator.active);
}
async function sample(label: string): Promise<void> {
  assert.ok(app && samples);
  const value = await app.snapshot();
  const db = await database();
  if (value.status.catalog.kind === "postgres") {
    serverVersion = value.status.catalog.serverVersion;
  }
  const mainProgress =
    label.startsWith("cycle-") && loadStarted !== undefined
      ? Math.min(configuration.cycleSeconds, (performance.now() - loadStarted) / 1000)
      : 0;
  await samples.append({
    at: new Date().toISOString(),
    elapsedSeconds: (performance.now() - started) / 1000,
    activeSeconds: activeSeconds + mainProgress,
    phase: label,
    application: value,
    database: db,
    parentMemory: process.memoryUsage(),
  });
  inspect(value, db);
  const disk = await statfs(".");
  assert.ok(disk.bavail * disk.bsize > 512 * 1024 * 1024, "Disk reserve exhausted");
}
async function nativeCancellations(index: number) {
  const client = admin;
  assert.ok(client);
  const name = `pqe.soak.native.${process.pid}.${index}`;
  const gate = new BoundedGate(4);
  const source = new PostgresExecutor(await loadPostgresConfig(), gate, {
    max: 4,
    applicationName: name,
  });
  await source.verify();
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const operations = controllers.map((controller) =>
    source
      .read(fixtureScopeA, context(2000, controller.signal), "root", {
        text: "SELECT pg_sleep(10)",
      })
      .then(
        () => "unexpected_success",
        (error: unknown) => (error instanceof FixtureError ? error.code : "unexpected_error"),
      ),
  );
  try {
    await until(
      async () => {
        const value = await client.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=$1 AND wait_event='PgSleep'",
          [name],
        );
        return value.rows[0]?.count;
      },
      (value) => value === 4,
    );
    const now = performance.now();
    controllers.forEach((controller) => controller.abort(new FixtureError("CANCELLED", 499)));
    assert.deepEqual(await Promise.all(operations), [
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
    ]);
    const settlementMs = performance.now() - now;
    assert.equal(gate.active, 0);
    assert.equal(source.snapshot().debt, 0);
    assert.equal(source.snapshot().counters.cancelledStatements, 4);
    const rows = await source.read(fixtureScopeB, context(), "root", {
      text: "SELECT name FROM pqe.catalog_product_cards WHERE id='00000000-0000-4000-8000-000000000001'",
    });
    assert.equal(rows[0]?.name, "Tenant B Aeris chair");
    return { cancellations: 4, settlementMs, final: source.snapshot() };
  } finally {
    controllers.forEach((controller) => controller.abort(new FixtureError("CANCELLED", 499)));
    await Promise.all(operations);
    await source.close();
    await until(
      async () => {
        const value = await client.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=$1",
          [name],
        );
        return value.rows[0]?.count;
      },
      (value) => value === 0,
    );
  }
}
async function checkpoint(index: number) {
  const child = app;
  assert.ok(child);
  check();
  phase = `checkpoint-${index}`;
  const now = performance.now();
  await until(
    async () => ({ value: await child.snapshot(), db: await database() }),
    ({ value, db }) =>
      value.ownedRequests === 0 &&
      Object.values(value.status.active).every((count) => count === 0) &&
      value.status.simulator.active === 0 &&
      db.active === 0 &&
      db.idleInTransaction === 0,
    profile.maximumCleanupMs,
  );
  const cleanupMs = performance.now() - now;
  await pause(configuration.quiescenceMs);
  const value = await child.snapshot("gc");
  const db = await database();
  inspect(value, db);
  assert.equal(value.ownedRequests, 0);
  assert.equal(value.applicationSockets, 0);
  assert.equal(value.simulatorSockets, 0);
  assert.equal(db.total, 0);
  if (value.status.catalog.kind === "postgres") {
    assert.equal(value.status.catalog.pool.total, 0);
    assert.equal(value.status.catalog.pool.waiting, 0);
    assert.equal(value.status.catalog.debt, 0);
  }
  const point = { minute: activeSeconds / 60, heapMiB: value.memory.heapUsed / 1048576 };
  retained.push(point);
  const native = await nativeCancellations(index);
  const record = {
    index,
    at: new Date().toISOString(),
    activeSeconds,
    cleanupMs,
    postGc: value,
    database: db,
    native,
  };
  checkpoints.push(record);
  await writeFile(`${directory}/checkpoints.json`, JSON.stringify(checkpoints, null, 2) + "\n");
  console.log(
    `[pqe] checkpoint ${index}: heap=${point.heapMiB.toFixed(1)} MiB, RSS=${(value.memory.rss / 1048576).toFixed(1)} MiB, DB=${db.total}, debt=0, cleanup=${cleanupMs.toFixed(1)} ms`,
  );
}
async function load(label: string, seconds: number) {
  check();
  phase = label;
  const pending = new Set<Promise<void>>();
  const counts: Record<string, number> = {};
  const variants: Record<string, Record<string, number>> = { B: {}, C: {}, D: {} };
  let planned = 0;
  let cancelled = 0;
  let httpCalls = 0;
  let peakInFlight = 0;
  let maxLag = 0;
  const begin = performance.now();
  const count = seconds * configuration.rate;
  loadStarted = begin;
  const save = async (result: RequestResult, scheduledIndex: number) => {
    assert.ok(requests);
    counts[result.outcome] = (counts[result.outcome] ?? 0) + 1;
    const group = variants[result.variant];
    assert.ok(group);
    group[result.outcome] = (group[result.outcome] ?? 0) + 1;
    planned += Number(result.plannedCancel);
    cancelled += Number(result.cancelFired);
    httpCalls += result.httpCalls;
    maxLag = Math.max(maxLag, result.startLagMs);
    await requests.append({ phase: label, index: scheduledIndex, ...result });
    if (
      result.outcome === "unexpected_error" ||
      result.outcome === "rejected" ||
      result.outcome === "generator_drop"
    ) {
      fatal ??= new Error(`SOAK_${result.outcome.toUpperCase()}:${result.code}`);
    }
  };
  for (let index = 0; index < count; index++) {
    if (fatal) {
      break;
    }
    const due = begin + (index * 1000) / configuration.rate;
    const wait = due - performance.now();
    if (wait > 0) {
      await pause(wait);
    }
    const lag = Math.max(0, performance.now() - due);
    const scheduledIndex = globalIndex++;
    const item = schedule(scheduledIndex);
    if (pending.size >= configuration.clientCap || lag > configuration.maximumScheduleLagMs) {
      await save(
        {
          ...item,
          cancelFired: false,
          outcome: "generator_drop",
          httpCalls: 0,
          status: 0,
          durationMs: 0,
          startLagMs: lag,
          code: pending.size >= configuration.clientCap ? "CLIENT_CAP" : "SCHEDULE_LAG",
        },
        scheduledIndex,
      );
      break;
    }
    const task = request(item.variant, item.plannedCancel, lag)
      .then((value) => save(value, scheduledIndex))
      .catch((error: unknown) => {
        fatal ??= error instanceof Error ? error : new Error("LOAD_LOG_FAILURE");
      })
      .finally(() => pending.delete(task));
    pending.add(task);
    peakInFlight = Math.max(peakInFlight, pending.size);
  }
  await Promise.all(pending);
  loadStarted = undefined;
  const offered = Object.values(counts).reduce((sum, value) => sum + value, 0);
  activeSeconds +=
    offered === count ? seconds : Math.min(seconds, (performance.now() - begin) / 1000);
  const result = {
    label,
    offered,
    scheduled: count,
    rate: configuration.rate,
    elapsedMs: performance.now() - begin,
    plannedCancels: planned,
    cancelFired: cancelled,
    httpCalls,
    peakInFlight,
    maxLagMs: maxLag,
    counts,
    variants,
  };
  phases.push(result);
  await writeFile(`${directory}/phases.json`, JSON.stringify(phases, null, 2) + "\n");
  console.log(`[pqe] ${label} complete: ${JSON.stringify(counts)}, inFlightPeak=${peakInFlight}`);
  check();
  assert.equal(offered, count);
  for (const variant of Object.values(variants)) {
    assert.ok((variant.cancelled ?? 0) > 0, "Every variant must execute actual cancellation");
  }
}

let outcome = "failed";
let failure: string | null = null;
let closed: unknown = null;
let remainingBackends: number | null = null;
try {
  await mkdir(".runtime", { recursive: true });
  const lock = await open(".runtime/resilience.lock", "wx", 0o600);
  lockOwned = true;
  await lock.writeFile(JSON.stringify({ pid: process.pid, kind: "soak", runId }));
  await lock.close();
  await mkdir(directory, { recursive: true });
  await writeFile(
    `${directory}/manifest.json`,
    JSON.stringify(
      {
        runId,
        startedAt,
        kind: smoke ? "smoke" : "soak",
        configuration,
        sourceSha256: hashes,
        qualification: smoke
          ? "Preflight only, never long-soak evidence"
          : "30 minutes of active mixed load, excluding warmup/checkpoints",
        scope:
          "Direct owned local PostgreSQL, Nginx HTTP/1.1 and same-process simulated delivery; application isolated from generator",
      },
      null,
      2,
    ) + "\n",
  );
  process.on("unhandledRejection", parentUnhandledListener);
  process.on("warning", parentWarningListener);
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  const disk = await statfs(".");
  assert.ok(disk.bavail * disk.bsize > 512 * 1024 * 1024);
  admin = await observer();
  admin.on("error", () => {
    fatal ??= new Error("OBSERVER_CONNECTION_LOST");
  });
  await assertNoForeignClients(admin, "pqe.soak.");
  app = await startApplication(`${directory}/application.log`);
  proxy = await startProxy();
  await until(
    async () => {
      try {
        const value = await fetch("http://127.0.0.1:9580/health");
        return value.ok && value.headers.get("x-pqe-proxy") === "nginx";
      } catch {
        return false;
      }
    },
    Boolean,
    5000,
  );
  requests = await JsonLines.create(`${directory}/requests.jsonl`);
  samples = await JsonLines.create(`${directory}/samples.jsonl`);
  await sample("baseline");
  interval = setInterval(() => {
    if (inSample) {
      return;
    }
    inSample = sample(phase)
      .catch((error: unknown) => {
        fatal ??= error instanceof Error ? error : new Error("SAMPLE_FAILURE");
      })
      .finally(() => {
        inSample = undefined;
      });
  }, configuration.sampleEveryMs);
  console.log(
    `[pqe] ${smoke ? "smoke" : "soak"}: ${configuration.cycles * configuration.cycleSeconds}s main active load + ${configuration.warmupSeconds}s warmup; artifacts ${directory}`,
  );
  await load("warmup", configuration.warmupSeconds);
  activeSeconds = 0;
  await checkpoint(0);
  for (let cycle = 1; cycle <= configuration.cycles; cycle++) {
    await load(`cycle-${cycle}`, configuration.cycleSeconds);
    await checkpoint(cycle);
  }
  assert.ok(retained.length === configuration.cycles + 1);
  const baseline = retained[0];
  const final = retained.at(-1);
  assert.ok(baseline && final);
  const drift = final.heapMiB - baseline.heapMiB;
  const trend = slope(retained);
  assert.ok(
    drift <= configuration.maximumRetainedHeapDriftBytes / 1048576,
    `Retained heap drift ${drift.toFixed(2)} MiB exceeds predefined limit`,
  );
  if (!smoke) {
    assert.ok(
      trend <= configuration.maximumHeapSlopeMiBPerMinute,
      `Retained heap slope ${trend.toFixed(3)} MiB/min exceeds predefined limit`,
    );
  }
  for (const file of sourceFiles) {
    assert.equal(
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
      hashes[file],
      `Source changed during run: ${file}`,
    );
  }
  check();
  outcome = "passed";
} catch (error) {
  failure = error instanceof Error ? error.message : "SOAK_FAILURE";
  console.error(`[pqe] ${failure}`);
} finally {
  if (interval) {
    clearInterval(interval);
  }
  await inSample;
  phase = "teardown";
  try {
    if (app) {
      const child = app;
      const now = performance.now();
      await until(
        async () => ({ value: await child.snapshot(), db: await database() }),
        ({ value, db }) =>
          value.ownedRequests === 0 &&
          Object.values(value.status.active).every((count) => count === 0) &&
          value.status.simulator.active === 0 &&
          db.active === 0,
        10_000,
      );
      const value = await child.close();
      assert.equal(value.type, "closed");
      closed = { ...value, cleanupMs: performance.now() - now };
      assert.equal(value.resources.TCPServerWrap ?? 0, 0);
      assert.equal(value.resources.TCPSocketWrap ?? 0, 0);
      assert.equal(value.warnings, 0);
      assert.equal(value.unhandledRejections, 0);
    }
    if (proxy) {
      await stop(proxy.child, "SIGQUIT");
    }
    if (admin) {
      const client = admin;
      remainingBackends = await until(
        async () => {
          const value = await client.query<{ count: number }>(
            "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name LIKE 'pqe.soak.%'",
          );
          return value.rows[0]?.count ?? -1;
        },
        (value) => value === 0,
        5000,
      );
      await client.end();
    }
  } catch (error) {
    failure ??= error instanceof Error ? error.message : "TEARDOWN_FAILURE";
    outcome = "failed";
    if (app) {
      await stop(app.child);
    }
    if (proxy) {
      await stop(proxy.child, "SIGQUIT");
    }
    await admin?.end().catch(() => {
      /* Explicit no-op: this callback has no owned work. */
    });
  }
  try {
    await requests?.close();
    await samples?.close();
  } catch (error) {
    failure ??= error instanceof Error ? error.message : "ARTIFACT_FAILURE";
    outcome = "failed";
  }
  if (fatal || parentUnhandled.length || parentWarnings.length) {
    failure ??= fatal?.message ?? "PARENT_RUNTIME_FAILURE";
    outcome = "failed";
  }
  process.off("unhandledRejection", parentUnhandledListener);
  process.off("warning", parentWarningListener);
  process.off("SIGINT", interrupted);
  process.off("SIGTERM", interrupted);
  if (lockOwned) {
    await mkdir(directory, { recursive: true });
    await writeFile(
      `${directory}/result.json`,
      JSON.stringify(
        {
          runId,
          kind: smoke ? "smoke" : "soak",
          startedAt,
          finishedAt: new Date().toISOString(),
          elapsedSeconds: (performance.now() - started) / 1000,
          outcome,
          failure,
          configuration,
          phases,
          peak,
          retainedHeap: retained,
          heapSlopeMiBPerMinute: slope(retained),
          retainedHeapDriftMiB: (retained.at(-1)?.heapMiB ?? 0) - (retained[0]?.heapMiB ?? 0),
          closed,
          remainingBackends,
          parentUnhandled,
          parentWarnings,
          proxyErrors: proxy?.errors ?? [],
          applicationPid: app?.pid,
          applicationName: app?.applicationName,
          environment: {
            node: process.version,
            os: `${process.platform}/${process.arch}`,
            postgres: serverVersion,
            driver: "pg 8.23.1",
            nginx: "Local Nginx through owned config",
          },
          scope:
            "Single-host 30-minute comparison envelope; no fleet/production SLO or leak-free-for-all-time claim; delivery local_io remains separate from PostgreSQL debt",
        },
        null,
        2,
      ) + "\n",
    );
    await unlink(".runtime/resilience.lock");
    await command(["scripts/report-soak.mjs", directory]);
  }
}
if (outcome !== "passed") {
  process.exitCode = 1;
}
