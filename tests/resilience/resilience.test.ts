import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, open, unlink, writeFile, statfs } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Client } from "pg";
import { fixtureScopeA, fixtureScopeB } from "../delivery/identities.ts";
import { FixtureError } from "../delivery/fixtures.ts";
import { assertNoForeignClients, context } from "../postgres/helpers.ts";
import { driverVersion } from "../../scripts/observed-versions.mjs";
import { deliveryReducer } from "../delivery/protocol.ts";
import {
  activity,
  baseUrl,
  command,
  httpApplicationName,
  native,
  observe,
  observer,
  pause,
  processSampler,
  quantile,
  requestBody,
  runQuery,
  settled,
  startComparison,
  startLoad,
  status,
  unanswered,
  until,
} from "./harness.ts";
import { pausedQuery, writerPressure } from "./slow-clients.ts";

let admin: Client;
let comparison: Awaited<ReturnType<typeof startComparison>>;
let locked = false;
let databaseStopped = false;
const evidenceDirectory = join(
  "artifacts/delivery/resilience",
  `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`,
);
const checks: {
  name: string;
  status: "passed" | "failed";
  durationMs: number;
  details: unknown;
  process: unknown;
}[] = [];
const unhandled: string[] = [];
const warnings: string[] = [];
const onUnhandled = (value: unknown) => {
  unhandled.push(value instanceof Error ? value.name : "unknown");
};
const onWarning = (value: Error) => {
  if (value.name === "MaxListenersExceededWarning") {
    warnings.push(value.name);
  }
};

before(async () => {
  await mkdir(".runtime", { recursive: true });
  const lock = await open(".runtime/resilience.lock", "wx", 0o600);
  locked = true;
  await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  await lock.close();
  const disk = await statfs(".");
  assert.ok(
    disk.bavail * disk.bsize > 512 * 1024 * 1024,
    "Require at least 512 MiB free before local faults",
  );
  process.on("unhandledRejection", onUnhandled);
  process.on("warning", onWarning);
  admin = await observer();
  admin.on("error", () => {
    /* Expected only during the owned cluster outage. */
  });
  await assertNoForeignClients(admin, "pqe.resilience.");
  comparison = await startComparison();
  await settled();
});

after(async () => {
  if (!locked) {
    return;
  }
  let cleanupFailure: string | null = null;
  let finalBeforeClose: Awaited<ReturnType<typeof status>> | null = null;
  let ownedBackendsAfterClose: number | null = null;
  let quiescent: {
    postCloseHeapUsedBytes: number;
    postQuiescenceHeapUsedBytes: number;
    observationMs: number;
    activeResources: Record<string, number>;
  } | null = null;
  try {
    if (databaseStopped) {
      await command(["scripts/postgres.mjs", "up"]);
      databaseStopped = false;
    }
    if (comparison) {
      await comparison.app.reconcile();
      finalBeforeClose = await settled();
      await comparison.close();
    }
    if (admin) {
      const remaining = await until(
        async () => {
          const value = await admin.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM pg_stat_activity WHERE application_name LIKE 'pqe.resilience.%'",
          );
          return value.rows[0]?.count;
        },
        (value) => value === "0",
      );
      ownedBackendsAfterClose = Number(remaining);
      await admin.end();
    }
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    globalThis.gc?.();
    const postCloseHeapUsedBytes = process.memoryUsage().heapUsed;
    // Allow aborted fetch timeout/finalization callbacks to age out; remote settlement was already proven above.
    await pause(2000);
    globalThis.gc?.();
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    globalThis.gc?.();
    const activeResources = Object.fromEntries(
      [...new Set(process.getActiveResourcesInfo())].map((name) => [
        name,
        process.getActiveResourcesInfo().filter((value) => value === name).length,
      ]),
    );
    quiescent = {
      postCloseHeapUsedBytes,
      postQuiescenceHeapUsedBytes: process.memoryUsage().heapUsed,
      observationMs: 2000,
      activeResources,
    };
    assert.equal(activeResources.TCPServerWrap ?? 0, 0);
    assert.equal(activeResources.TCPSocketWrap ?? 0, 0);
  } catch (error) {
    cleanupFailure = error instanceof Error ? error.message : "cleanup failure";
  }
  process.off("unhandledRejection", onUnhandled);
  process.off("warning", onWarning);
  await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(evidenceDirectory, "results.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        environment: {
          node: process.version,
          postgres: comparison?.executor.snapshot().serverVersion ?? "unverified",
          driver: await driverVersion(),
          os: `${process.platform}/${process.arch}`,
          route: baseUrl,
          database: "127.0.0.1:55432/pqe_local_test",
          sourceGate: 20,
          appPool: 20,
          deliveryGate: 16,
          sharedClientBudgetMs: 1500,
        },
        checks,
        finalBeforeClose,
        ownedBackendsAfterClose,
        quiescent,
        unhandledRejections: unhandled,
        maxListenerWarnings: warnings,
        cleanupFailure,
        limitations: [
          "Short single-host synthetic load, not sustainable capacity, production SLO or long soak",
          "Application, delivery simulator and observer share one process; the clients of the load, Nginx and PostgreSQL have their own",
          "Delivery is an HTTP simulator and retains local_io scope",
          "Paused real query bodies can fit in network buffers; separate padded writer probe establishes actual TCP backpressure",
          "Outage is a guarded fast stop/start of the owned test cluster, not packet-loss/TLS/PgBouncer/failover qualification",
          "Debt reconciliation is explicit owner-driven, process-local and never retries business SQL; fleet/restart debt remains open",
        ],
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  await command(["scripts/report-resilience.mjs", evidenceDirectory]);
  if (locked) {
    await unlink(".runtime/resilience.lock");
  }
  assert.equal(cleanupFailure, null);
  assert.deepEqual(unhandled, []);
  assert.deepEqual(warnings, []);
});

function qualify(name: string, action: () => Promise<unknown>): void {
  void test(name, { timeout: 30_000 }, async () => {
    const start = performance.now();
    const stop = processSampler();
    try {
      const details = await action();
      checks.push({
        name,
        status: "passed",
        durationMs: performance.now() - start,
        details,
        process: stop(),
      });
    } catch (error) {
      checks.push({
        name,
        status: "failed",
        durationMs: performance.now() - start,
        details: error instanceof Error ? error.message : "failure",
        process: stop(),
      });
      throw error;
    }
  });
}

qualify(
  "native pool saturation bounds acquired/waiting work and rejects excess admission",
  async () => {
    const source = await native(4, 20);
    await admin.query("SELECT pg_advisory_lock(782103,200)");
    const first = Array.from({ length: 20 }, () =>
      observe(
        source.instance.read(fixtureScopeA, context(1400), "root", {
          text: "SELECT pg_advisory_xact_lock_shared(782103,200)",
        }),
      ),
    );
    try {
      await until(
        async () => ({
          pool: source.instance.snapshot().pool,
          rows: await activity(admin, source.name),
        }),
        (value) =>
          value.pool.waiting === 16 &&
          value.rows.filter((row) => row.wait_event === "advisory").length === 4,
      );
      const occupied = {
        gate: source.gate.active,
        pool: source.instance.snapshot().pool,
        observedRemoteWaiting: 4,
      };
      assert.equal(occupied.gate, 20);
      assert.equal(await source.instance.reconcile(), false);
      assert.equal(source.gate.active, 20);
      const excess = await Promise.all(
        Array.from({ length: 44 }, () =>
          observe(source.instance.read(fixtureScopeA, context(), "root", { text: "SELECT 1" })),
        ),
      );
      assert.ok(excess.every((value) => !value.ok && value.code === "OVERLOADED"));
      await until(
        async () => source.instance.snapshot(),
        (value) => value.counters.acquisitionFailures === 16,
      );
      await admin.query("SELECT pg_advisory_unlock(782103,200)");
      const results = [...(await Promise.all(first)), ...excess];
      assert.equal(results.filter((value) => value.ok).length, 4);
      assert.equal(source.gate.active, 0);
      assert.equal(source.instance.snapshot().pool.waiting, 0);
      await until(
        () => activity(admin, source.name),
        (rows) => rows.every((row) => row.state === "idle"),
      );
      return {
        offered: 64,
        successful: 4,
        overloaded: 60,
        occupied,
        final: source.instance.snapshot(),
      };
    } finally {
      await admin.query("SELECT pg_advisory_unlock(782103,200)");
      await Promise.all(first);
      await source.instance.close();
    }
  },
);

qualify("120 observed running SQL cancellations clean up across ten waves", async () => {
  const source = await native(12);
  const latencies: number[] = [];
  try {
    for (let wave = 0; wave < 10; wave++) {
      const controllers = Array.from({ length: 12 }, () => new AbortController());
      const operations = controllers.map((controller) =>
        observe(
          source.instance.read(fixtureScopeA, context(2000, controller.signal), "root", {
            text: "SELECT pg_sleep(10)",
          }),
        ),
      );
      await until(
        () => activity(admin, source.name),
        (rows) => rows.filter((row) => row.wait_event === "PgSleep").length === 12,
      );
      assert.equal(source.gate.active, 12);
      const start = performance.now();
      controllers.forEach((controller) => controller.abort(new FixtureError("CANCELLED", 499)));
      const results = await Promise.all(operations);
      latencies.push(performance.now() - start);
      assert.ok(results.every((value) => !value.ok && value.code === "CANCELLED"));
      await until(
        () => activity(admin, source.name),
        (rows) => rows.length === 0,
      );
      assert.equal(source.gate.active, 0);
      assert.equal(source.instance.snapshot().debt, 0);
      const next = await source.instance.read(fixtureScopeB, context(), "root", {
        text: "SELECT name FROM pqe.catalog_product_cards WHERE id='00000000-0000-4000-8000-000000000001'",
      });
      assert.equal(next[0]?.name, "Tenant B Aeris chair");
    }
    assert.equal(source.instance.snapshot().counters.cancelledStatements, 120);
    assert.equal(source.instance.snapshot().counters.destroyedClients, 120);
    return {
      waves: 10,
      parallel: 12,
      cancellations: 120,
      settlementMedianMs: quantile(latencies, 0.5),
      settlementP95Ms: quantile(latencies, 0.95),
      latencies,
      final: source.instance.snapshot(),
    };
  } finally {
    await source.instance.close();
  }
});

qualify(
  "open-loop B C D traffic records offered load and bounded admission through Nginx",
  async () => {
    comparison.simulator.scenario("fast");
    const cohorts = [];
    const load = startLoad();
    try {
      for (const variant of ["B", "C", "D"] as const) {
        const cohort = await load.run(variant);
        assert.equal(cohort.counts.transport_error, 0, unanswered(cohort));
        assert.equal(cohort.counts.generator_drop, 0, unanswered(cohort));
        assert.ok(
          cohort.results.every(
            (row) => row.httpStatus === 200 || row.httpStatus === 503 || row.httpStatus === 504,
          ),
        );
        assert.ok(cohort.results.some((row) => row.status === "full"));
        cohorts.push(cohort);
        await settled();
      }
    } finally {
      await load.close();
    }
    const final = await status();
    assert.equal(final.catalog.kind, "postgres");
    if (final.catalog.kind === "postgres") {
      assert.equal(final.catalog.debt, 0);
      assert.equal(final.catalog.pool.waiting, 0);
      assert.ok(final.catalog.pool.total <= 20);
    }
    return { cohorts, final };
  },
);

qualify(
  "slow optional source overload stays explicit and recovers without queued fan-out",
  async () => {
    comparison.simulator.scenario("slow");
    const before = await status();
    const load = startLoad();
    const cohort = await load.run("C").finally(() => load.close());
    assert.equal(cohort.counts.transport_error, 0, unanswered(cohort));
    assert.equal(cohort.counts.generator_drop, 0, unanswered(cohort));
    assert.ok(cohort.results.some((row) => row.status === "partial"));
    assert.ok(
      cohort.results
        .filter((row) => row.status === "partial")
        .every((row) => row.skippedCells === 18 && row.errorCells === 0),
    );
    assert.ok(
      cohort.results.every(
        (row) => row.httpStatus === 200 || row.httpStatus === 503 || row.httpStatus === 504,
      ),
    );
    const final = await settled();
    assert.ok(final.simulator.peakActive <= 16);
    comparison.simulator.scenario("fast");
    assert.equal((await runQuery("C")).status, "full");
    await settled();
    return {
      cohort,
      deliveredCalls: final.counters.deliveryCalls - before.counters.deliveryCalls,
      independentRemotePeak: final.simulator.peakActive,
      final,
    };
  },
);

qualify(
  "128 HTTP stream cancellations release local ownership while remote HTTP work is explicit",
  async () => {
    const before = await status();
    const waves = [];
    for (let wave = 0; wave < 8; wave++) {
      comparison.simulator.scenario("blocked");
      const controllers = Array.from({ length: 16 }, () => new AbortController());
      const readers = await Promise.all(
        controllers.map(async (controller) => {
          const response = await fetch(`${baseUrl}/v1/query/ndjson`, {
            method: "POST",
            headers: { accept: "application/x-ndjson", "content-type": "application/json" },
            body: JSON.stringify(requestBody),
            signal: controller.signal,
          });
          assert.equal(response.status, 200);
          const reader = response.body?.getReader();
          assert.ok(reader);
          const first = await reader.read();
          assert.ok(first.value instanceof Uint8Array);
          const reducer = deliveryReducer(true, response.headers.get("x-pqe-request-id"));
          assert.equal(
            reducer.accept(JSON.parse(new TextDecoder().decode(first.value).trimEnd())).type,
            "initial",
          );
          return reader;
        }),
      );
      await until(status, (value) => value.simulator.active === 16);
      const start = performance.now();
      controllers.forEach((controller) => controller.abort());
      await Promise.all(
        readers.map(async (reader) => {
          await reader.cancel().catch(() => {
            /* Explicit no-op: this callback has no owned work. */
          });
          reader.releaseLock();
        }),
      );
      const local = await settled(false);
      const latency = performance.now() - start;
      assert.equal(local.simulator.active, 16);
      if (local.catalog.kind === "postgres") {
        assert.equal(local.catalog.debt, 0);
      }
      comparison.simulator.release();
      await settled();
      waves.push({
        wave: wave + 1,
        localCleanupMs: latency,
        remoteStillActive: local.simulator.active,
      });
    }
    const final = await status();
    assert.equal(final.counters.unknownRemoteOutcomes - before.counters.unknownRemoteOutcomes, 128);
    return { cancellations: 128, waves, unknownRemoteOutcomes: 128, final };
  },
);

qualify("paused and disconnected real query clients hold no database transaction", async () => {
  comparison.simulator.scenario("slow");
  const readers = await Promise.all(Array.from({ length: 8 }, () => pausedQuery()));
  try {
    const whilePaused = await settled();
    assert.ok(readers.every((reader) => reader.response.isPaused()));
    const remote = await activity(admin, httpApplicationName);
    assert.ok(remote.every((row) => row.state === "idle"));
    const resumed = await Promise.all(readers.map((reader) => reader.resume()));
    comparison.simulator.scenario("blocked");
    const dropped = await Promise.all(Array.from({ length: 8 }, () => pausedQuery()));
    await until(status, (value) => value.simulator.active === 8);
    await Promise.all(dropped.map((reader) => reader.disconnect()));
    const afterDisconnect = await settled(false);
    assert.equal(afterDisconnect.simulator.active, 8);
    comparison.simulator.release();
    await settled();
    return {
      pausedClients: 8,
      completedOnResume: resumed.length,
      whilePaused,
      remoteTransactions: remote.filter((row) => row.state !== "idle").length,
      resumed,
      disconnectedClients: 8,
      remoteAfterDisconnect: 8,
      scope:
        "Real query traffic through Nginx; small bodies fit network buffers, so actual drain stalls are tested separately",
    };
  } finally {
    readers.forEach((reader) => reader.response.destroy());
    comparison.simulator.release();
  }
});

qualify(
  "actual TCP backpressure and disconnect remove writer listeners and close transport",
  async () => {
    return {
      timeout: await writerPressure(false),
      disconnect: await writerPressure(true),
      final: await settled(),
    };
  },
);

qualify(
  "owned PostgreSQL outage retains debt fails closed and explicitly reconciles after restart",
  async () => {
    const source = await native(4);
    const nativeWork = Array.from({ length: 4 }, () =>
      observe(
        source.instance.read(fixtureScopeA, context(2000), "root", { text: "SELECT pg_sleep(10)" }),
      ),
    );
    const httpWork: Promise<{ ok: true; value: number } | { ok: false; code: string }>[] = [];
    let observerClosed = false;
    try {
      const nativeBefore = await until(
        () => activity(admin, source.name),
        (rows) => rows.filter((row) => row.wait_event === "PgSleep").length === 4,
      );
      await admin.query("BEGIN");
      await admin.query("LOCK TABLE pqe.catalog_product_cards IN ACCESS EXCLUSIVE MODE");
      for (let index = 0; index < 16; index++) {
        httpWork.push(
          observe(
            (async () => {
              const response = await fetch(`${baseUrl}/v1/query/ndjson`, {
                method: "POST",
                headers: { accept: "application/x-ndjson", "content-type": "application/json" },
                body: JSON.stringify({ ...requestBody, defer: [] }),
                signal: AbortSignal.timeout(5000),
              });
              await response.arrayBuffer();
              return response.status;
            })(),
          ),
        );
      }
      const httpBefore = await until(
        async () => {
          await admin.query("SELECT pg_stat_clear_snapshot()");
          return activity(admin, httpApplicationName);
        },
        (rows) => rows.filter((row) => row.wait_event === "relation").length === 16,
      );
      databaseStopped = true;
      await command(["scripts/postgres.mjs", "down"]);
      const [nativeResults, httpResults] = await Promise.all([
        Promise.all(nativeWork),
        Promise.all(httpWork),
      ]);
      assert.ok(nativeResults.every((value) => !value.ok && value.code === "UPSTREAM_ERROR"));
      assert.ok(
        httpResults.every((value) => value.ok && (value.value === 502 || value.value === 504)),
      );
      await admin.end().catch(() => {
        /* Explicit no-op: this callback has no owned work. */
      });
      observerClosed = true;
      // The reader's debt also keeps the engine's execution leases quarantined.
      const outage = await until(
        status,
        (value) =>
          value.active.preparations === 0 &&
          value.active.executions === 16 &&
          value.active.quarantine === 16 &&
          value.active.catalogOperations === 0,
      );
      assert.equal(source.instance.snapshot().debt, 4);
      assert.equal(source.gate.active, 4);
      assert.equal(source.instance.healthy, false);
      assert.equal(outage.catalog.kind, "postgres");
      if (outage.catalog.kind === "postgres") {
        assert.equal(outage.catalog.debt, 16);
        assert.equal(outage.catalog.healthy, false);
      }
      assert.equal(outage.active.catalog, 16);
      assert.equal((await fetch(`${baseUrl}/health`)).status, 503);
      const businessBefore = source.instance.snapshot().counters.businessStatements;
      const rejected = await observe(
        source.instance.read(fixtureScopeA, context(), "root", { text: "SELECT 1" }),
      );
      assert.ok(!rejected.ok && rejected.code === "OVERLOADED");
      assert.equal(source.instance.snapshot().counters.businessStatements, businessBefore);
      assert.equal(await source.instance.reconcile(), false);
      assert.equal(await comparison.app.reconcile(), false);
      assert.equal(source.gate.active, 4);
      assert.equal((await status()).active.catalog, 16);
      await command(["scripts/postgres.mjs", "up"]);
      databaseStopped = false;
      admin = await observer();
      admin.on("error", () => {
        /* Explicit no-op: this callback has no owned work. */
      });
      observerClosed = false;
      const nativeGone = await activity(admin, source.name);
      const httpGone = await activity(admin, httpApplicationName);
      assert.equal(nativeGone.length, 0);
      assert.equal(httpGone.length, 0);
      const first = source.instance.reconcile();
      const second = source.instance.reconcile();
      assert.equal(first, second);
      assert.deepEqual(await Promise.all([first, second, comparison.app.reconcile()]), [
        true,
        true,
        true,
      ]);
      assert.equal(source.gate.active, 0);
      assert.equal(source.instance.snapshot().debt, 0);
      assert.equal(source.instance.healthy, true);
      const reconciled = await settled();
      assert.equal(reconciled.active.executions, 0);
      assert.equal(reconciled.active.quarantine, 0);
      assert.equal(reconciled.active.catalog, 0);
      assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
      comparison.simulator.scenario("fast");
      const recovery = await Promise.all(
        (["B", "C", "D"] as const).map((variant) => runQuery(variant)),
      );
      assert.ok(recovery.every((value) => value.status === "full"));
      const final = await settled();
      assert.equal(await source.instance.reconcile(), true);
      assert.equal(source.gate.active, 0);
      return {
        fault: "guarded pg_ctl fast stop/start of owned cluster",
        observedBefore: { nativeSleep: nativeBefore.length, httpRelationWait: httpBefore.length },
        nativeResults,
        httpResults,
        retainedNativeDebt: 4,
        retainedHttpDebt: 16,
        readinessDuringOutage: 503,
        unavailableReconciliationReleasedNothing: true,
        independentOldBackendsAfterRestart: 0,
        concurrentReconciliationJoined: true,
        recovery,
        final,
      };
    } finally {
      if (databaseStopped) {
        await command(["scripts/postgres.mjs", "up"]);
        databaseStopped = false;
      }
      if (observerClosed) {
        admin = await observer();
        admin.on("error", () => {
          /* Explicit no-op: this callback has no owned work. */
        });
      }
      await admin.query("ROLLBACK").catch(() => {
        /* Explicit no-op: this callback has no owned work. */
      });
      await Promise.all(nativeWork);
      await Promise.all(httpWork);
      await source.instance.close();
    }
  },
);
