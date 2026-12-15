import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { channel } from "node:diagnostics_channel";
import { ClientRequest, IncomingMessage } from "node:http";
import { Client } from "pg";
import { z } from "zod";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { connectionConfig } from "./profiles.mjs";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { phaseRecordSchema } from "../../src/telemetry/phase.ts";
import { sourceTraceSchema, terminalRecordSchema } from "../../src/telemetry/bounded.ts";

const count = z.number().int().nonnegative();
const metricsSchema = z.object({
  process: z.object({
    cpu: z.object({ user: count, system: count }),
    uptimeSeconds: z.number().nonnegative(),
    eventLoopP99Ms: z.number().nonnegative().nullable(),
  }),
  telemetry: z.object({
    recentPhases: z.array(phaseRecordSchema).max(32),
    recentSourceSpans: z.array(sourceTraceSchema).max(32),
    recentTerminals: z.array(terminalRecordSchema).max(128),
  }),
  resources: z.object({
    owned: count,
    memoryBytes: count,
    quarantine: count,
    sources: z.array(z.object({ active: count, queued: count, debt: count })),
    physical: z.object({ active: count, debt: count }),
    postgres: z.object({
      active: count,
      cancelActive: count,
      cancelRequests: count,
      debt: count,
      pool: z.object({ total: count.max(6), queued: count }),
      probe: z.object({ total: count.max(1) }),
    }),
  }),
});
const backendsSchema = z.array(
  z.strictObject({
    pid: z.number().int().positive(),
    started: z.string(),
    task: z.enum(["group", "authorization"]),
  }),
);

for (const profile of ["pg17", "pg18"] as const) {
  void test(
    `three compiled workers cancel six independently observed physical statements per wave on ${profile}`,
    { timeout: 90000 },
    async () => {
      const fixture = await applicationFixture(profile, {
        ...applicationCoreOptions,
        compiledControl: true,
      });
      const observer = new Client(await connectionConfig(profile, "pqe_pro_owner"));
      const evidence: unknown[] = [];
      const failures: unknown[] = [];
      let locked = false;
      let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      let aborts: AbortController[] = [];
      const workers: Awaited<ReturnType<typeof fixture.launch>>[] = [];
      const workerHosts = new Map<string, string>();
      const httpFailures: unknown[] = [];
      let phase = "startup";
      let wave = -1;
      let warmupDispositions: string[] = [];
      const responseChannel = channel("http.client.response.finish");
      const observeResponse = (message: unknown) => {
        if (
          httpFailures.length >= 16 ||
          typeof message !== "object" ||
          message === null ||
          !("request" in message) ||
          !(message.request instanceof ClientRequest) ||
          !("response" in message) ||
          !(message.response instanceof IncomingMessage)
        ) {
          return;
        }
        const host = message.request.getHeader("host");
        const status = message.response.statusCode;
        const generation = typeof host === "string" ? workerHosts.get(host) : undefined;
        if (!generation || status === undefined || status === 200) {
          return;
        }
        const route = ["/v1/query/json", "/metrics", "/health/ready"].includes(message.request.path)
          ? message.request.path
          : "other";
        httpFailures.push({ generation, phase, wave, route, status });
      };
      responseChannel.subscribe(observeResponse);
      try {
        await observer.connect();
        for (let index = 0; index < 3; index++) {
          const worker = await fixture.launch();
          workers.push(worker);
          workerHosts.set(new URL(worker.origin).host, worker.binding.generation);
        }
        const tokens = await Promise.all([1, 2, 3, 4].map((tenant) => fixture.token(tenant)));
        for (const [index, worker] of workers.entries()) {
          wave = index;
          warmupDispositions = [];
          const body = (tenant: number, groups: readonly string[]) => ({
            protocolVersion: 1,
            query: workItemsContract.id,
            input: { boardId: `board-${tenant}`, pageSize: 18 },
            defer: groups,
          });
          phase = "grouped_warmup";
          const groupedWarmup = validatePublicSnapshot(
            workItemsContract,
            ["activity", "owners"],
            await fixture.call(
              worker.origin,
              "/v1/query/json",
              body(1, ["activity", "owners"]),
              tokens[0],
            ),
          );
          assert.equal(groupedWarmup.completion?.status, "full");
          assert.equal(groupedWarmup.completion.summary.ready, 36);
          phase = "warmup";
          const warmup = await Promise.allSettled(
            Array.from({ length: 6 }, async (_, index) => {
              const tenant = (index % 4) + 1;
              return await fixture.call(
                worker.origin,
                "/v1/query/json",
                body(tenant, []),
                tokens[tenant - 1],
              );
            }),
          );
          warmupDispositions = warmup.map((result) => result.status);
          phase = "warmup_validation";
          for (const result of warmup) {
            if (result.status === "rejected") {
              const failure: unknown = result.reason;
              throw failure instanceof Error ? failure : new Error("WARMUP_REQUEST_REJECTED");
            }
            assert.equal(
              validatePublicSnapshot(workItemsContract, [], result.value).completion?.status,
              "full",
            );
          }
          phase = "warmup_cleanup";
          let before = metricsSchema.parse(
            await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
          );
          const warmupCleanupDeadline = performance.now() + 2500;
          while (
            (before.resources.owned || before.resources.physical.active) &&
            performance.now() < warmupCleanupDeadline
          ) {
            await setTimeout(5);
            before = metricsSchema.parse(
              await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
            );
          }
          assert.equal(before.resources.owned, 0);
          assert.equal(before.resources.memoryBytes, 0);
          assert.equal(before.resources.quarantine, 0);
          assert.equal(before.resources.physical.active, 0);
          assert.equal(before.resources.physical.debt, 0);
          assert.equal(before.resources.postgres.active, 0);
          assert.equal(before.resources.postgres.cancelActive, 0);
          assert.equal(before.resources.postgres.debt, 0);
          assert.ok(
            before.resources.sources.every(
              (source) => source.active === 0 && source.queued === 0 && source.debt === 0,
            ),
          );
          const warmupSql = z.strictObject({ active: count, transactions: count }).parse(
            (
              await observer.query<Record<string, unknown>>({
                text: "SELECT count(*) FILTER(WHERE state='active')::integer AS active,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE application_name=$1",
                values: [`pqe.pro.${worker.binding.generation}`],
              })
            ).rows[0],
          );
          assert.deepEqual(warmupSql, { active: 0, transactions: 0 });
          const waiting = async (expected: number) => {
            const deadline = performance.now() + 600;
            let backends: z.infer<typeof backendsSchema> = [];
            while (performance.now() < deadline) {
              backends = backendsSchema.parse(
                (
                  await observer.query<Record<string, unknown>>({
                    text: "SELECT pid,backend_start::text AS started,CASE WHEN query LIKE '%work_items.enrichment%' THEN 'group' ELSE 'authorization' END AS task FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND (query LIKE '%work_items.enrichment%' OR query LIKE '%work_items.memberships%') ORDER BY pid",
                    values: [`pqe.pro.${worker.binding.generation}`],
                  })
                ).rows,
              );
              if (backends.length === expected) {
                break;
              }
              await setTimeout(2);
            }
            assert.equal(
              backends.length,
              expected,
              "The fault starts only at positively observed SQL, with unchanged 200ms lock timeouts",
            );
            return backends;
          };
          phase = "lock_optional";
          await fixture.admin.query("BEGIN");
          locked = true;
          await fixture.admin.query("LOCK TABLE work_items.enrichment IN ACCESS EXCLUSIVE MODE");
          aborts = Array.from({ length: 4 }, () => new AbortController());
          phase = "dispatch_optional";
          const calls = [1, 2].map((tenant, index) =>
            fixture.call(
              worker.origin,
              "/v1/query/json",
              body(tenant, ["activity", "owners"]),
              tokens[tenant - 1],
              3000,
              aborts[index]?.signal,
            ),
          );
          pending = Promise.allSettled(calls);
          phase = "observe_optional";
          const optional = await waiting(4);
          assert.ok(optional.every((backend) => backend.task === "group"));
          phase = "lock_authorization";
          await fixture.admin.query("LOCK TABLE work_items.memberships IN ACCESS EXCLUSIVE MODE");
          phase = "dispatch_authorization";
          for (const [index, tenant] of [3, 4].entries()) {
            calls.push(
              fixture.call(
                worker.origin,
                "/v1/query/json",
                body(tenant, []),
                tokens[tenant - 1],
                3000,
                aborts[index + 2]?.signal,
              ),
            );
          }
          pending = Promise.allSettled(calls);
          phase = "observe_saturation";
          const original = await waiting(6);
          assert.equal(original.filter((backend) => backend.task === "group").length, 4);
          assert.equal(
            original.filter((backend) => backend.task === "authorization").length,
            2,
            "Required preparation retains its two reserved source slots",
          );
          phase = "cancel_clients";
          for (const abort of aborts) {
            abort.abort(new Error("QUALIFICATION_MASS_CANCELLATION"));
          }
          const outcomes = await pending;
          assert.ok(outcomes.every((outcome) => outcome.status === "rejected"));
          phase = "observe_settlement";
          let remaining = original.length;
          const settlementDeadline = performance.now() + 2500;
          while (remaining && performance.now() < settlementDeadline) {
            remaining = z
              .number()
              .int()
              .nonnegative()
              .parse(
                (
                  await observer.query<Record<string, unknown>>({
                    text: "WITH original AS(SELECT unnest($1::integer[]) AS pid,unnest($2::text[])::timestamptz AS started) SELECT count(*)::integer AS count FROM pg_stat_activity a JOIN original o ON o.pid=a.pid AND o.started=a.backend_start",
                    values: [
                      original.map((backend) => backend.pid),
                      original.map((backend) => backend.started),
                    ],
                  })
                ).rows[0]?.count,
              );
            if (remaining) {
              await setTimeout(2);
            }
          }
          assert.equal(
            remaining,
            0,
            "Every exact original PID/start is absent while both table locks are still held",
          );
          phase = "unlock";
          await fixture.admin.query("ROLLBACK");
          locked = false;
          phase = "cleanup_metrics";
          let after = before;
          const cleanupDeadline = performance.now() + 2500;
          while (performance.now() < cleanupDeadline) {
            after = metricsSchema.parse(
              await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
            );
            if (
              !after.resources.owned &&
              !after.resources.postgres.cancelActive &&
              !after.resources.physical.active
            ) {
              break;
            }
            await setTimeout(5);
          }
          assert.equal(after.resources.owned, 0);
          assert.equal(after.resources.memoryBytes, 0);
          assert.equal(after.resources.quarantine, 0);
          assert.equal(after.resources.physical.active, 0);
          assert.equal(after.resources.physical.debt, 0);
          assert.equal(after.resources.postgres.active, 0);
          assert.equal(after.resources.postgres.cancelActive, 0);
          assert.equal(after.resources.postgres.debt, 0);
          assert.equal(after.resources.postgres.pool.queued, 0);
          assert.ok(
            after.resources.sources.every(
              (source) => source.active === 0 && source.queued === 0 && source.debt === 0,
            ),
          );
          assert.ok(
            after.resources.postgres.cancelRequests - before.resources.postgres.cancelRequests >= 6,
          );
          phase = "ready_after";
          assert.deepEqual(await fixture.call(worker.origin, "/health/ready"), { ready: true });
          phase = "resumed_root";
          const resumed = validatePublicSnapshot(
            workItemsContract,
            [],
            await fixture.call(worker.origin, "/v1/query/json", body(1, []), tokens[0]),
          );
          assert.equal(resumed.completion?.status, "full");
          evidence.push({
            generation: worker.binding.generation,
            observedBeforeCancellation: original,
            originalBackendsRemaining: remaining,
            requestedClientCancellations: 4,
            dispatchedTlsCancels:
              after.resources.postgres.cancelRequests - before.resources.postgres.cancelRequests,
            after: after.resources,
            groupedWarmupReadyCells: groupedWarmup.completion.summary.ready,
            independentlyObservedWarmup: warmupSql,
            scope:
              "Three sequential per-worker saturation waves, not a simultaneous 18-statement fleet burst; lock-timeout and cancel races retain their original fixed bounds",
          });
        }
      } catch (error) {
        failures.push(error);
      } finally {
        for (const abort of aborts) {
          abort.abort();
        }
        if (locked) {
          try {
            await fixture.admin.query("ROLLBACK");
          } catch (error) {
            failures.push(error);
          }
        }
        await pending;
        const failureWorkers: unknown[] = [];
        if (failures.length) {
          for (const worker of workers) {
            try {
              const metrics = metricsSchema.parse(
                await fixture.call(
                  worker.origin,
                  "/metrics",
                  undefined,
                  worker.metricsCredential,
                  1000,
                ),
              );
              failureWorkers.push({ generation: worker.binding.generation, metrics });
            } catch {
              failureWorkers.push({
                generation: worker.binding.generation,
                metricsUnavailable: true,
              });
            }
          }
        }
        responseChannel.unsubscribe(observeResponse);
        for (const close of [() => observer.end(), () => fixture.close()]) {
          try {
            await close();
          } catch (error) {
            failures.push(error);
          }
        }
        const directory = process.env.PQE_EVIDENCE_DIR;
        if (directory) {
          try {
            await writeFile(
              join(directory, `mass-cancellation-${profile}.json`),
              JSON.stringify(
                {
                  evidence,
                  failed: failures.length > 0,
                  failureDiagnostic: failures.length
                    ? { phase, wave, warmupDispositions, httpFailures, workers: failureWorkers }
                    : null,
                },
                null,
                2,
              ) + "\n",
              { flag: "wx", mode: 0o600 },
            );
          } catch (error) {
            failures.push(error);
          }
        }
      }
      if (failures.length) {
        throw new AggregateError(failures, "MASS_CANCELLATION_QUALIFICATION_FAILED");
      }
    },
  );
}
