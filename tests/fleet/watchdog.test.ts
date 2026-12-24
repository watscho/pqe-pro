// The fleet scenarios stop a PostgreSQL backend and resume it themselves. Here nobody does, so only
// the watchdog can: at once when the process that stopped the backend is gone, or by its deadline.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { claimRunLock } from "../../scripts/run-lock.mjs";
import { loadPostgresConfig } from "../postgres/config.ts";
import { observer } from "../postgres/helpers.ts";
import { launch } from "./owners.ts";

const directory = `artifacts/delivery/fleet-watchdog/${new Date().toISOString().replaceAll(":", "-")}`;
let lock: Awaited<ReturnType<typeof claimRunLock>> | undefined;
let admin: Client;

before(async () => {
  lock = await claimRunLock("fleet-watchdog");
  await mkdir(directory, { recursive: true });
  admin = await observer();
});
after(async () => {
  await admin?.end();
  await lock?.release();
});

for (const [name, disconnect, earliestMs, latestMs] of [
  ["parent-gone", true, 0, 5000],
  ["deadline", false, 14_000, 20_000],
] as const) {
  void test(`a stopped backend runs again without its owner: ${name}`, async () => {
    const { host, port, database, user, password } = await loadPostgresConfig();
    const applicationName = `pqe.fleet.watchdog.${name}`;
    const client = new Client({
      host,
      port,
      database,
      user,
      password,
      application_name: applicationName,
    });
    await client.connect();
    const { rows } = await admin.query<{ pid: number; backendStart: string }>(
      `SELECT pid, backend_start::text AS "backendStart" FROM pg_stat_activity
       WHERE application_name = $1 AND usename = 'pqe_reader'`,
      [applicationName],
    );
    const [backend] = rows;
    assert.ok(backend && rows.length === 1);
    const watchdog = await launch(
      "tests/fleet/resume-backend.ts",
      { ...backend, applicationName },
      `${directory}/${name}.log`,
    );
    try {
      await watchdog.ready;
      const started = performance.now();
      process.kill(backend.pid, "SIGSTOP");
      const answer = client.query("SELECT 1").then(() => performance.now() - started);
      assert.equal(await Promise.race([answer, sleep(300, "stopped")]), "stopped");
      if (disconnect) {
        watchdog.child.disconnect();
      }
      const elapsedMs = await answer;
      assert.ok(elapsedMs >= earliestMs && elapsedMs < latestMs, `resumed after ${elapsedMs} ms`);
      await watchdog.exited();
      assert.equal(watchdog.child.exitCode, 0);
    } finally {
      // The connection is still open, so the process ID still belongs to this backend.
      process.kill(backend.pid, "SIGCONT");
      await client.end();
      await watchdog.terminate();
    }
  });
}
