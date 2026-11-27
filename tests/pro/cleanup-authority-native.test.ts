import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { applicationFixture } from "./application-fixture.ts";
import { guardProfile, connectionConfig } from "./profiles.mjs";
import { rawHttps } from "./http-client.ts";
import { runtimeArtifacts } from "./runtime-artifacts.ts";
import type { RuntimeBinding } from "../../src/execution/application/distributed-ports.ts";

void test(
  "compiled cleanup fences an alive coordinator that loses authority after worker draining before bounded takeover",
  { timeout: 30000 },
  async () => {
    assert.equal(
      (await runtimeArtifacts()).production,
      true,
      "This handoff conformance requires the actual production images",
    );
    await guardProfile("control");
    const fixture = await applicationFixture("pg17", { compiledControl: true });
    const config = await connectionConfig("control", "pqe_pro_owner");
    const blocker = new Client({
      ...config,
      application_name: "pqe.cleanup-authority.blocker",
      connectionTimeoutMillis: 1000,
      statement_timeout: 1000,
      query_timeout: 1500,
    });
    const observer = new Client({
      ...config,
      application_name: "pqe.cleanup-authority.observer",
      connectionTimeoutMillis: 1000,
      statement_timeout: 1000,
      query_timeout: 1500,
      options: "-c default_transaction_read_only=on",
    });
    const connectionFailures: Error[] = [];
    blocker.on("error", (error: Error) => connectionFailures.push(error));
    observer.on("error", (error: Error) => connectionFailures.push(error));
    let locked = false;
    let restoreFence: (() => void) | undefined;

    try {
      await Promise.all([blocker.connect(), observer.connect()]);
      const worker = await fixture.launch();
      const original = fixture.coordination.controllerBinding();
      assert.ok(original);
      const originalToken = fixture.coordination.token();
      const endpoint = `https://127.0.0.1:${fixture.coordination.port}`;
      assert.equal((await rawHttps(endpoint, "/ready", fixture.coordination.ca)).status, 200);
      let faultInjected = false;
      let retainedBeforeControllerFence = false;
      const originalFence = fixture.fencer.fence.bind(fixture.fencer);
      const fence = mock.method(fixture.fencer, "fence", async (binding: RuntimeBinding) => {
        if (binding.generation === worker.binding.generation && !faultInjected) {
          faultInjected = true;
          assert.deepEqual(
            (
              await observer.query<Record<string, unknown>>(
                "SELECT state FROM pqe_control.generations WHERE id=$1",
                [worker.binding.generation],
              )
            ).rows,
            [{ state: "draining" }],
          );
          await blocker.query("BEGIN");
          locked = true;
          await blocker.query(
            "SELECT singleton FROM pqe_control.authority WHERE singleton FOR UPDATE",
          );
          let renewalBlocked = false;
          const waitDeadline = performance.now() + 2500;
          while (performance.now() < waitDeadline) {
            const row = (
              await observer.query<Record<string, unknown>>(
                "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_control_writer_1' AND application_name='pqe.pro.control' AND state='active' AND wait_event_type='Lock'",
              )
            ).rows[0];
            if (typeof row?.waiting === "number" && row.waiting > 0) {
              renewalBlocked = true;
              break;
            }
            await pause(5);
          }
          assert.equal(
            renewalBlocked,
            true,
            "The actual original coordinator renewal must wait on the owned authority row",
          );
          let unready = false;
          while (performance.now() < waitDeadline) {
            const readiness = await rawHttps(endpoint, "/ready", fixture.coordination.ca, {
              deadlineMs: 1000,
            });
            if (readiness.status === 503) {
              unready = true;
              break;
            }
            await pause(5);
          }
          assert.equal(unready, true);
          assert.equal((await rawHttps(endpoint, "/live", fixture.coordination.ca)).status, 200);
          assert.equal(fixture.coordination.controllerBinding()?.generation, original.generation);
          await blocker.query("ROLLBACK");
          locked = false;
        }

        if (binding.generation === original.generation && !retainedBeforeControllerFence) {
          const rows = (
            await observer.query<Record<string, unknown>>(
              "SELECT a.units FROM pqe_control.allocations a JOIN pqe_control.generations g ON g.id=a.generation WHERE g.id=$1 AND g.state<>'retired' ORDER BY a.units",
              [worker.binding.generation],
            )
          ).rows;
          assert.deepEqual(rows, [{ units: 6 }, { units: 13 }]);
          retainedBeforeControllerFence = true;
        }

        return await originalFence(binding);
      });
      restoreFence = () => fence.mock.restore();
      await fixture.close();
      assert.equal(faultInjected, true);
      assert.equal(retainedBeforeControllerFence, true);
      const replacement = fixture.coordination.controllerBinding();
      assert.ok(replacement);
      assert.notEqual(replacement.generation, original.generation);
      assert.notEqual(fixture.coordination.token().epoch, originalToken.epoch);
      assert.equal(worker.retired, true);
      assert.deepEqual(
        (
          await observer.query<Record<string, unknown>>(
            "SELECT state FROM pqe_control.generations WHERE id=$1",
            [worker.binding.generation],
          )
        ).rows,
        [{ state: "retired" }],
      );
      assert.deepEqual(connectionFailures, []);
      const directory = process.env.PQE_EVIDENCE_DIR;
      assert.ok(directory && resolve(directory).startsWith(resolve("docs/evidence/pro") + "/"));
      await writeFile(
        join(directory, "cleanup-authority-native.json"),
        JSON.stringify(
          {
            original,
            replacement,
            originalEpoch: originalToken.epoch,
            replacementEpoch: fixture.coordination.token().epoch,
            liveButUnreadyObserved: true,
            originalRenewalLockObserved: true,
            workerDrainingBeforeFault: true,
            allocationsRetainedBeforeControllerFence: true,
            workerRetiredThroughOriginalPort: worker.retired,
            businessCalls: 0,
            deadlinesChanged: false,
            budgetsChanged: false,
          },
          null,
          2,
        ) + "\n",
        { flag: "wx" },
      );
    } finally {
      try {
        if (locked) {
          await blocker.query("ROLLBACK");
        }
      } finally {
        restoreFence?.();
        try {
          await fixture.close();
        } finally {
          const closed = await Promise.allSettled([blocker.end(), observer.end()]);
          for (const result of closed) {
            assert.equal(result.status, "fulfilled");
          }
        }
      }
    }
  },
);
