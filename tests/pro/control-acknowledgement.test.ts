import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import { applicationFixture } from "./application-fixture.ts";
import { connectionConfig } from "./profiles.mjs";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { phaseRecordSchema } from "../../src/telemetry/phase.ts";
import { sourceTraceSchema, terminalRecordSchema } from "../../src/telemetry/bounded.ts";

const metricsSchema = z.object({
  process: z.object({
    cpu: z.object({ user: z.number().nonnegative(), system: z.number().nonnegative() }),
    uptimeSeconds: z.number().nonnegative(),
    eventLoopP99Ms: z.number().nonnegative().nullable(),
  }),
  telemetry: z.object({
    recentPhases: z.array(phaseRecordSchema).max(32),
    recentSourceSpans: z.array(sourceTraceSchema).max(32),
    recentTerminals: z.array(terminalRecordSchema).max(128),
  }),
  resources: z.object({
    owned: z.number().int(),
    quarantine: z.number().int(),
    memoryBytes: z.number().int(),
    postgres: z.object({
      businessByKind: z.record(z.string(), z.number().int()),
      active: z.number().int().nonnegative(),
      cancelRequests: z.number().int().nonnegative(),
      debt: z.number().int().nonnegative(),
    }),
    sources: z.array(z.object({ debt: z.number().int() })),
  }),
});
const stateSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number().int() })),
  operations: z.array(z.object({ generation: z.string(), phase: z.string() })),
});
const backendSchema = z.array(z.object({ pid: z.number().int(), started: z.string() }));

void test(
  "compiled workers resolve committed lost acknowledgements without replay and retain debt through a control-network partition",
  { timeout: 60000 },
  async () => {
    const fixture = await applicationFixture("pg17", {
      compiledControl: true,
      controlFaults: true,
    });
    const relay = fixture.coordination.faults;
    assert.ok(relay);
    const observer = new Client(await connectionConfig("pg17", "pqe_pro_owner"));
    const evidence: unknown[] = [];
    const groups = ["activity", "owners", "labels", "audit"];
    let locked = false;
    let running: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await observer.connect();
      relay.dropNext("boot");
      const workers = [await fixture.launch(), await fixture.launch(), await fixture.launch()];
      assert.equal(relay.snapshot().lost.boot, 1);
      assert.ok(relay.snapshot().forwarded.lookup >= 1);
      for (const [index, kind] of (["begin_registered", "settle"] as const).entries()) {
        const worker = workers[index];
        assert.ok(worker);
        const baseline = metricsSchema.parse(
          await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
        );
        const before = baseline.resources.postgres.businessByKind;
        const wireBefore = relay.snapshot();
        relay.dropNext(kind);
        const startedAt = performance.now();
        const value = await fixture.call(
          worker.origin,
          "/v1/query/json",
          {
            protocolVersion: 1,
            query: workItemsContract.id,
            input: { boardId: `board-${index + 1}`, pageSize: 18 },
            defer: groups,
          },
          await fixture.token(index + 1),
        );
        const elapsedMs = performance.now() - startedAt;
        const snapshot = validatePublicSnapshot(workItemsContract, groups, value);
        const observed = metricsSchema.parse(
          await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
        );
        const groupCounts = snapshot.patches.map((patch) => {
          const counts: Record<string, number> = {};
          for (const { result } of patch.items) {
            let label: string = result.status;
            if (result.status === "error") {
              label += `:${result.code}`;
            } else if (result.status === "skipped" || result.status === "unavailable") {
              label += `:${result.reason}`;
            }
            counts[label] = (counts[label] ?? 0) + 1;
          }
          return { group: patch.group, counts };
        });
        const diagnosticDirectory = process.env.PQE_EVIDENCE_DIR;
        if (diagnosticDirectory) {
          // Keep bounded sanitized metadata before assertions can stop the fault campaign.
          await writeFile(
            join(diagnosticDirectory, `control-acknowledgement-${kind}-diagnostic.json`),
            JSON.stringify(
              {
                loss: kind,
                elapsedMs,
                completion: snapshot.completion,
                groupCounts,
                wireBefore,
                relay: relay.snapshot(),
                processBefore: baseline.process,
                processAfter: observed.process,
                resources: observed.resources,
                telemetry: observed.telemetry,
              },
              null,
              2,
            ) + "\n",
            { flag: "wx", mode: 0o600 },
          );
        }
        assert.equal(
          snapshot.completion?.status,
          "full",
          `Committed ${kind} response loss must preserve full completion; inspect the retained phase diagnostic`,
        );
        assert.equal(snapshot.completion.summary.ready, 72);
        let after = observed.resources;
        const deadline = performance.now() + 1000;
        while (after.owned && performance.now() < deadline) {
          await setTimeout(5);
          after = metricsSchema.parse(
            await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
          ).resources;
        }
        assert.equal(after.owned, 0);
        assert.equal(after.quarantine, 0);
        assert.equal(after.memoryBytes, 0);
        assert.ok(after.sources.every((source) => source.debt === 0));
        for (const [task, calls] of [
          ["authorization", 1],
          ["root", 1],
          ["group", 4],
        ] as const) {
          assert.equal((after.postgres.businessByKind[task] ?? 0) - (before[task] ?? 0), calls);
        }
        const wireAfter = relay.snapshot();
        assert.equal(wireAfter.lost[kind] - wireBefore.lost[kind], 1);
        assert.equal(wireAfter.forwarded.lookup - wireBefore.forwarded.lookup, 1);
        for (const [command, expectedCalls] of [
          ["begin", 0],
          ["begin_registered", 6],
          ["acquired", 0],
          ["settle", 6],
        ] as const) {
          assert.equal(
            wireAfter.forwarded[command] - wireBefore.forwarded[command],
            expectedCalls,
            "Lookup may recover metadata; no source operation or mutation is replayed",
          );
        }
        evidence.push({ phase: `committed-${kind}-response-lost`, businessCalls: 6, wireAfter });
      }

      const worker = workers[0];
      const survivor = workers[1];
      assert.ok(worker && survivor);
      await fixture.admin.query("BEGIN");
      locked = true;
      await fixture.admin.query("LOCK TABLE work_items.enrichment IN ACCESS EXCLUSIVE MODE");
      running = Promise.allSettled([
        fixture.call(
          worker.origin,
          "/v1/query/json",
          {
            protocolVersion: 1,
            query: workItemsContract.id,
            input: { boardId: "board-1", pageSize: 18 },
            defer: groups,
          },
          await fixture.token(1),
        ),
      ]);
      let backends: z.infer<typeof backendSchema> = [];
      const observationDeadline = performance.now() + 600;
      while (performance.now() < observationDeadline) {
        backends = backendSchema.parse(
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND query LIKE '%work_items.enrichment%' ORDER BY pid",
              values: [`pqe.pro.${worker.binding.generation}`],
            })
          ).rows,
        );
        if (backends.length === 2) {
          break;
        }
        await setTimeout(2);
      }
      assert.equal(backends.length, 2, "Partition starts only after two real acquired statements");
      relay.partition();
      await fixture.admin.query("ROLLBACK");
      locked = false;
      const result = (await running)[0];
      assert.ok(result);
      if (result.status === "fulfilled") {
        assert.notEqual(
          validatePublicSnapshot(workItemsContract, groups, result.value).completion?.status,
          "full",
        );
      }
      let debt = metricsSchema.parse(
        await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
      ).resources;
      const cleanupDeadline = performance.now() + 2500;
      while (!debt.quarantine && performance.now() < cleanupDeadline) {
        await setTimeout(10);
        debt = metricsSchema.parse(
          await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
        ).resources;
      }
      assert.ok(debt.owned > 0 && debt.quarantine > 0 && debt.memoryBytes > 0);
      assert.ok(debt.sources.some((source) => source.debt > 0));
      const reservation = (raw: unknown) =>
        stateSchema.parse(raw).budgets.find((budget) => budget.server_id === fixture.sourceServerId)
          ?.reserved;
      assert.equal(reservation(await fixture.store.snapshot()), 39);
      relay.heal();
      await assert.rejects(
        fixture.call(worker.origin, "/health/ready"),
        "Network repair cannot silently clear unconfirmed ownership",
      );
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
      await fixture.retire(worker, false);
      assert.equal(reservation(await fixture.store.snapshot()), 26);
      const originalRemaining = (
        await observer.query<Record<string, unknown>>({
          text: "WITH original AS(SELECT unnest($1::integer[]) AS pid,unnest($2::text[])::timestamptz AS started) SELECT count(*)::integer AS count FROM pg_stat_activity a JOIN original o ON o.pid=a.pid AND o.started=a.backend_start",
          values: [
            backends.map((backend) => backend.pid),
            backends.map((backend) => backend.started),
          ],
        })
      ).rows[0]?.count;
      assert.equal(originalRemaining, 0);
      assert.ok(
        stateSchema
          .parse(await fixture.store.snapshot())
          .operations.filter((operation) => operation.generation === worker.binding.generation)
          .every((operation) => operation.phase === "settled"),
      );
      evidence.push({
        phase: "control-partition-and-explicit-retirement",
        originalBackends: backends,
        retainedDuringPartition: debt,
        sourceReservationBeforeTrustedRetirement: 39,
        sourceReservationAfterTrustedRetirement: 26,
        originalBackendsRemaining: originalRemaining,
        networkRepairClearedNoDebt: true,
        untouchedWorkerContinued: true,
        wire: relay.snapshot(),
      });
    } finally {
      relay.heal();
      try {
        if (locked) {
          await fixture.admin.query("ROLLBACK");
        }
      } finally {
        await running;
        await observer.end();
        await fixture.close();
      }
    }
    const directory = process.env.PQE_EVIDENCE_DIR;
    if (directory) {
      await writeFile(
        join(directory, "control-acknowledgement.json"),
        JSON.stringify(evidence, null, 2) + "\n",
      );
    }
  },
);
