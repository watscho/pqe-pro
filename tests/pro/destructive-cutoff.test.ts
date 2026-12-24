import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import { applicationFixture } from "./application-fixture.ts";
import { connectionConfig } from "./profiles.mjs";

const backendsSchema = z.array(z.object({ pid: z.number().int(), started: z.string() }));
const stateSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number().int() })),
});
const drainSchema = z.strictObject({
  type: z.literal("pqe_drain"),
  generation: z.uuid(),
  phase: z.enum(["started", "grace_expired", "hard_cutoff", "released", "quarantined"]),
  handlers: z.number().int().nonnegative(),
  owned: z.number().int().nonnegative(),
  hardCutoff: z.boolean(),
});

void test(
  "compiled destructive transport cutoff preserves uncertain cleanup until trusted runtime fencing and source settlement",
  { timeout: 30000 },
  async (t) => {
    const fixture = await applicationFixture("pg17", {
      compiledControl: true,
      controlFaults: true,
    });
    const relay = fixture.coordination.faults;
    assert.ok(relay);
    const observer = new Client(await connectionConfig("pg17", "pqe_pro_owner"));
    let blocked = false;
    let execution: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let evidence: unknown;
    try {
      await observer.connect();
      const worker = await fixture.launch({ drainMs: 0, hardCutoffMs: 50 });
      const target = z
        .array(
          z.object({
            Id: z.literal(worker.binding.containerId),
            Image: z.literal(fixture.artifacts.worker.image),
            Config: z.object({ Labels: z.record(z.string(), z.string()) }),
            State: z.object({ Running: z.literal(true) }),
          }),
        )
        .length(1)
        .parse(
          JSON.parse((await execute("docker", ["inspect", worker.binding.containerId])).stdout),
        )[0];
      assert.equal(target?.Config.Labels["org.pqe.project"], "progressive-query-engine");
      assert.equal(target?.Config.Labels["org.pqe.generation"], worker.binding.generation);
      assert.equal(target?.Config.Labels["org.pqe.artifact"], fixture.artifactHash);
      await fixture.admin.query("BEGIN");
      blocked = true;
      await fixture.admin.query("LOCK TABLE work_items.enrichment IN ACCESS EXCLUSIVE MODE");
      // The groups give up after 900 ms. A signal that arrives later finds no request to cut off.
      const requestedAt = performance.now();
      const sinceRequest = () => Math.round(performance.now() - requestedAt);
      execution = Promise.allSettled([
        fixture.call(
          worker.origin,
          "/v1/query/json",
          {
            protocolVersion: 1,
            query: "work-items.list.v1",
            input: { boardId: "board-1", pageSize: 18 },
            defer: ["activity", "owners", "labels", "audit"],
          },
          await fixture.token(1),
        ),
      ]);
      let originalBackends: z.infer<typeof backendsSchema> = [];
      const observationDeadline = performance.now() + 600;
      while (performance.now() < observationDeadline) {
        originalBackends = backendsSchema.parse(
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND query LIKE '%work_items.enrichment%' ORDER BY pid",
              values: [`pqe.pro.${worker.binding.generation}`],
            })
          ).rows,
        );
        if (originalBackends.length === 2) {
          break;
        }
        await setTimeout(2);
      }
      assert.equal(originalBackends.length, 2);
      relay.partition();
      const signalAt = sinceRequest();
      const ended = execution.then(sinceRequest);
      await execute("docker", ["kill", "--signal", "TERM", worker.binding.containerId]);
      const signalledAt = sinceRequest();
      t.diagnostic(
        `After the request: SIGTERM sent between ${signalAt} and ${signalledAt} ms, response ended at ${await ended} ms`,
      );
      let drains: z.infer<typeof drainSchema>[] = [];
      let stderr = "";
      const drainDeadline = performance.now() + 3000;
      while (performance.now() < drainDeadline) {
        const logs = await execute("docker", ["logs", worker.binding.containerId]);
        stderr = logs.stderr;
        drains = logs.stdout
          .trim()
          .split("\n")
          .flatMap((line) => {
            const record = drainSchema.safeParse(JSON.parse(line));
            return record.success ? [record.data] : [];
          });
        if (drains.some((record) => record.phase === "quarantined")) {
          break;
        }
        await setTimeout(10);
      }
      assert.deepEqual(
        drains.map((record) => record.phase),
        ["started", "grace_expired", "hard_cutoff", "quarantined"],
      );
      const hard = drains.find((record) => record.phase === "hard_cutoff");
      const quarantined = drains.at(-1);
      assert.ok(hard && quarantined);
      assert.equal(hard.hardCutoff, true);
      assert.ok(hard.owned > 0 && hard.handlers > 0);
      assert.ok(quarantined.owned > 0);
      assert.equal(stderr.trim(), "REFERENCE_WORKER_DRAIN_REQUIRES_TRUSTED_OWNER_RECOVERY");
      await assert.rejects(fixture.call(worker.origin, "/health/ready"));
      const sourceReservation = (raw: unknown) =>
        stateSchema.parse(raw).budgets.find((budget) => budget.server_id === fixture.sourceServerId)
          ?.reserved;
      assert.equal(sourceReservation(await fixture.store.snapshot()), 13);
      await fixture.admin.query("ROLLBACK");
      blocked = false;
      relay.heal();
      const receipt = await fixture.retire(worker, false);
      assert.equal(sourceReservation(await fixture.store.snapshot()), 0);
      const originalRemaining = (
        await observer.query<Record<string, unknown>>({
          text: "WITH original AS(SELECT unnest($1::integer[]) AS pid,unnest($2::text[])::timestamptz AS started) SELECT count(*)::integer AS count FROM pg_stat_activity a JOIN original o ON o.pid=a.pid AND o.started=a.backend_start",
          values: [
            originalBackends.map((backend) => backend.pid),
            originalBackends.map((backend) => backend.started),
          ],
        })
      ).rows[0]?.count;
      assert.equal(originalRemaining, 0);
      evidence = {
        profile: "pg17/TLS",
        cutoff: {
          drainMs: 0,
          hardCutoffMs: 50,
          scope: "Explicit short destructive qualification policy",
        },
        originalBackends,
        drains,
        sourceReservationBeforeTrustedRetirement: 13,
        sourceReservationAfterTrustedRetirement: 0,
        originalBackendsRemaining: originalRemaining,
        runtimeReceipt: receipt,
        scope:
          "Transport cutoff never acknowledged physical cleanup or released durable source allocation",
      };
    } finally {
      relay.heal();
      try {
        if (blocked) {
          await fixture.admin.query("ROLLBACK");
        }
      } finally {
        await execution;
        await observer.end();
        await fixture.close();
      }
    }
    const directory = process.env.PQE_EVIDENCE_DIR;
    if (directory) {
      await writeFile(
        join(directory, "destructive-cutoff.json"),
        JSON.stringify(evidence, null, 2) + "\n",
      );
    }
  },
);
