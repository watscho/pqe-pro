import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { setTimeout } from "node:timers/promises";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isCiComponentMode } from "../../scripts/qualification/docker-host.mjs";
import { applicationFixture } from "./application-fixture.ts";
import { connectionConfig } from "./profiles.mjs";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";

const stateSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number().int() })),
  operations: z.array(
    z.object({ generation: z.string(), phase: z.string(), resource_identity: z.unknown() }),
  ),
});
const metricsSchema = z.object({
  resources: z.object({
    owned: z.number().int(),
    memoryBytes: z.number().int(),
    quarantine: z.number().int(),
    sources: z.array(z.object({ debt: z.number().int() })),
  }),
});
const backendSchema = z.array(z.object({ pid: z.number().int(), started: z.string() }));

void test(
  "real workers retain source debt across coordinator SIGKILL, resume on a successor and enforce the shared surge slot",
  { timeout: 60000 },
  async () => {
    const fixture = await applicationFixture("pg17", {
      compiledControl: true,
      // The relay owns one endpoint across both controller generations on hosted Linux.
      controlFaults: isCiComponentMode(),
    });
    const observer = new Client(await connectionConfig("pg17", "pqe_pro_owner"));
    const evidence: unknown[] = [];
    const failures: unknown[] = [];
    let blocked = false;
    let execution: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const groups = ["activity", "owners", "labels", "audit"];
    const reserved = (raw: unknown) =>
      stateSchema.parse(raw).budgets.find((budget) => budget.server_id === fixture.sourceServerId)
        ?.reserved;
    try {
      await observer.connect();
      const workers = [await fixture.launch(), await fixture.launch(), await fixture.launch()];
      const relay = fixture.coordination.faults;
      if (isCiComponentMode()) {
        assert.ok(relay?.gateway);
        assert.equal(relay.snapshot().forwarded.boot, workers.length);
      }
      for (const worker of workers) {
        const configuration: unknown = JSON.parse(
          await readFile(
            join(".runtime/application-components", worker.binding.generation, "config.json"),
            "utf8",
          ),
        );
        z.object({
          authority: z.object({
            endpoint: z.literal(`https://host.docker.internal:${fixture.coordination.port}`),
          }),
        }).parse(configuration);
      }
      const bad = workers[0];
      const survivor = workers[1];
      assert.ok(bad && survivor);
      assert.equal(reserved(await fixture.store.snapshot()), 39);
      const originalAuthority = fixture.coordination.token();
      await fixture.admin.query("BEGIN");
      blocked = true;
      await fixture.admin.query("LOCK TABLE work_items.enrichment IN ACCESS EXCLUSIVE MODE");
      const query = fixture.call(
        bad.origin,
        "/v1/query/json",
        {
          protocolVersion: 1,
          query: workItemsContract.id,
          input: { boardId: "board-1", pageSize: 18 },
          defer: groups,
        },
        await fixture.token(1),
      );
      execution = Promise.allSettled([query]);
      let originalBackends: z.infer<typeof backendSchema> = [];
      const observationDeadline = performance.now() + 600;
      while (performance.now() < observationDeadline) {
        originalBackends = backendSchema.parse(
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND query LIKE '%work_items.enrichment%' ORDER BY pid",
              values: [`pqe.pro.${bad.binding.generation}`],
            })
          ).rows,
        );
        if (originalBackends.length === 2) {
          break;
        }
        await setTimeout(2);
      }
      assert.equal(
        originalBackends.length,
        2,
        "Two real business statements must be observed after acknowledged acquisition",
      );
      const running = stateSchema
        .parse(await fixture.store.snapshot())
        .operations.filter(
          (operation) =>
            operation.generation === bad.binding.generation && operation.phase === "running",
        );
      assert.equal(running.length, 2);
      assert.ok(running.every((operation) => operation.resource_identity !== null));
      const controllerReceipt = await fixture.coordination.crash();
      await fixture.admin.query("ROLLBACK");
      blocked = false;
      const result = (await execution)[0];
      assert.ok(result);
      let outcome: unknown;
      if (result.status === "fulfilled") {
        const snapshot = validatePublicSnapshot(workItemsContract, groups, result.value);
        assert.notEqual(
          snapshot.completion?.status,
          "full",
          "Lost settlement acknowledgements cannot produce full completion",
        );
        outcome = {
          transport: "completed",
          status: snapshot.completion?.status,
          summary: snapshot.completion?.summary,
        };
      } else {
        outcome = { transport: "interrupted_or_rejected", code: "CONTROL_FAILURE_CAMPAIGN" };
      }
      assert.equal(
        reserved(await fixture.store.snapshot()),
        39,
        "Coordinator death releases no worker allocation",
      );
      let debt = metricsSchema.parse(
        await fixture.call(bad.origin, "/metrics", undefined, bad.metricsCredential),
      ).resources;
      const cleanupDeadline = performance.now() + 2500;
      while (!debt.quarantine && performance.now() < cleanupDeadline) {
        await setTimeout(10);
        debt = metricsSchema.parse(
          await fixture.call(bad.origin, "/metrics", undefined, bad.metricsCredential),
        ).resources;
      }
      assert.ok(debt.quarantine > 0 && debt.owned > 0 && debt.memoryBytes > 0);
      assert.ok(debt.sources.some((source) => source.debt > 0));
      await assert.rejects(fixture.call(bad.origin, "/health/ready"));
      evidence.push({
        phase: "controller-fenced-with-real-SQL",
        controllerReceipt,
        originalBackends,
        outcome,
        sourceReservation: 39,
        retained: debt,
      });

      const successor = await fixture.coordination.takeover();
      assert.notEqual(successor.epoch, originalAuthority.epoch);
      await assert.rejects(
        fixture.store.renew(originalAuthority),
        (error: unknown) =>
          error instanceof AuthorityError && error.code === "STALE_AUTHORITY_EPOCH",
      );
      assert.equal(reserved(await fixture.store.snapshot()), 39, "Election alone releases no debt");
      const beforeResume = relay?.snapshot().forwarded.begin_registered;
      const resumed = validatePublicSnapshot(
        workItemsContract,
        groups,
        await fixture.call(
          survivor.origin,
          "/v1/query/json",
          {
            protocolVersion: 1,
            query: workItemsContract.id,
            input: { boardId: "board-2", pageSize: 18 },
            defer: groups,
          },
          await fixture.token(2),
        ),
      );
      assert.equal(resumed.completion?.status, "full");
      assert.equal(resumed.completion.summary.ready, 72);
      if (relay) {
        assert.ok(beforeResume !== undefined);
        assert.equal(relay.snapshot().forwarded.begin_registered - beforeResume, 6);
      }
      await fixture.store.transition(successor, randomUUID(), bad.binding.generation, "orphan");
      const firstReplacement = await fixture.launch();
      assert.equal(reserved(await fixture.store.snapshot()), 52);
      await assert.rejects(
        fixture.launch(),
        (error: unknown) =>
          error instanceof AuthorityError &&
          error.disposition === "not_started" &&
          error.code === "OVERLOADED",
      );
      assert.equal(
        reserved(await fixture.store.snapshot()),
        52,
        "A full orphan/surge slot rejects another generation before connection acquisition",
      );
      evidence.push({
        phase: "successor-and-full-orphan-slot",
        successor,
        resumedGeneration: survivor.binding.generation,
        replacement: firstReplacement.binding.generation,
        sourceReservation: 52,
        fifthRejectedBeforeStart: true,
      });

      await fixture.retire(bad, false);
      assert.equal(reserved(await fixture.store.snapshot()), 39);
      await fixture.store.transition(
        successor,
        randomUUID(),
        survivor.binding.generation,
        "draining",
      );
      const rollingReplacement = await fixture.launch();
      assert.equal(reserved(await fixture.store.snapshot()), 52);
      await fixture.retire(survivor);
      assert.equal(reserved(await fixture.store.snapshot()), 39);
      evidence.push({
        phase: "positive-retirement-and-rolling-surge",
        rollingReplacement: rollingReplacement.binding.generation,
        sourceReservation: 39,
        debtGenerationRetiredThroughRuntimeAndSourceProof: true,
      });
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        if (blocked) {
          await fixture.admin.query("ROLLBACK");
        }
      } catch (error) {
        failures.push(error);
      }
      await execution;
      for (const close of [() => observer.end(), () => fixture.close()]) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
      const directory = process.env.PQE_EVIDENCE_DIR;
      if (directory) {
        await writeFile(
          join(directory, "fleet-control.json"),
          JSON.stringify(
            {
              evidence,
              failures: failures.map((error) => ({
                name: error instanceof Error ? error.name : "UnknownFailure",
                message:
                  error instanceof Error
                    ? error.message.slice(0, 256)
                    : "UNKNOWN_QUALIFICATION_FAILURE",
              })),
            },
            null,
            2,
          ) + "\n",
        );
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, "FLEET_CONTROL_QUALIFICATION_FAILED");
    }
  },
);
