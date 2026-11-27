import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import { applicationFixture } from "./application-fixture.ts";
import {
  getApplicationCleanupReport,
  isExpectedUnidentifiedWorkerDebt,
} from "./application-cleanup.ts";
import { connectionConfig, readProfile } from "./profiles.mjs";
import { rawHttps } from "./http-client.ts";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";

const project = resolve(import.meta.dirname, "../..");
const messageSchema = z.object({ type: z.string().min(1).max(64) }).catchall(z.unknown());
const originalSchema = z
  .array(z.object({ pid: z.number().int().positive(), started: z.string() }))
  .max(2);
const resourceSchema = z.object({
  serverId: z.uuid(),
  database: z.literal("pqe_pro_source"),
  role: z.literal("pqe_pro_reader"),
  pid: z.number().int().positive(),
  backendStart: z.string(),
});
const operationSchema = z.object({
  operation_id: z.string(),
  source_id: z.string(),
  phase: z.string(),
  resource_identity: z.unknown(),
});
const ledgerSchema = z.object({
  state: z.string(),
  allocations: z
    .array(
      z.object({
        server_id: z.uuid(),
        units: z.number().int().positive(),
        charged: z.number().int().nonnegative(),
      }),
    )
    .max(2),
  operations: z.array(operationSchema).max(128),
});
const resourcesSchema = z.object({
  resources: z.object({
    owned: z.number().int().nonnegative(),
    quarantine: z.number().int().nonnegative(),
    memoryBytes: z.number().int().nonnegative(),
    sources: z.array(z.object({ debt: z.number().int().nonnegative() })),
  }),
});
type Profile = "pg17" | "pg18";

/** Separate process retains the restore timer after loss of the test process or IPC. */
function watchdog(profile: Profile, restoreOnly = false) {
  const child = fork(
    join(import.meta.dirname, "postgres-restore-watchdog.mjs"),
    [profile, ...(restoreOnly ? ["--restore-only"] : [])],
    {
      cwd: project,
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  const messages: z.infer<typeof messageSchema>[] = [];
  let ended = false;
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  child.on("exit", (code) => {
    ended = true;
    failed ||= code !== 0;
  });
  child.on("message", (raw: unknown) => {
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success || messages.length >= 32) {
      failed = true;
      return;
    }
    messages.push(parsed.data);
    failed ||= parsed.data.type === "failed";
  });
  async function wait(type: string, offset: number, duration = 13000) {
    const deadline = performance.now() + duration;
    for (;;) {
      if (failed) {
        throw new Error("RESTORE_WATCHDOG_FAILED");
      }
      const found = messages.slice(offset).find((message) => message.type === type);
      if (found) {
        return found;
      }
      if (ended || performance.now() >= deadline) {
        throw new Error("RESTORE_WATCHDOG_RESPONSE_UNCONFIRMED");
      }
      await setTimeout(5);
    }
  }
  return {
    messages,
    async prepared() {
      return await wait("prepared", 0);
    },
    async request(
      type: "arm" | "interrupt" | "restore" | "finish",
      proof?: { readonly generation: string; readonly backends: z.infer<typeof originalSchema> },
    ) {
      const offset = messages.length;
      if (!child.connected || failed) {
        throw new Error("RESTORE_WATCHDOG_CHANNEL_UNAVAILABLE");
      }
      child.send({ type, ...proof }, (error) => {
        failed ||= error !== null;
      });
      return await wait(
        { arm: "armed", interrupt: "interrupted", restore: "restore_ack", finish: "finished" }[
          type
        ],
        offset,
      );
    },
    disconnect() {
      if (child.connected) {
        child.disconnect();
      }
    },
    async exited() {
      const deadline = performance.now() + 13000;
      while (!ended && performance.now() < deadline) {
        await setTimeout(5);
      }
      assert.ok(
        ended && !failed,
        "Restore watchdog must exit successfully after acknowledged restoration",
      );
    },
  };
}

async function ledger(observer: Client, generation: string) {
  const result = await observer.query<Record<string, unknown>>({
    text: "SELECT g.state,(SELECT coalesce(jsonb_agg(jsonb_build_object('server_id',a.server_id::text,'units',a.units,'charged',CASE WHEN g.state='retired' THEN 0 ELSE a.units END) ORDER BY a.server_id),'[]'::jsonb) FROM pqe_control.allocations a WHERE a.generation=g.id) AS allocations,(SELECT coalesce(jsonb_agg(row_to_json(o) ORDER BY o.operation_id),'[]'::jsonb) FROM (SELECT operation_id,source_id,phase,resource_identity FROM pqe_control.operations WHERE generation=g.id ORDER BY operation_id LIMIT 129) o) AS operations FROM pqe_control.generations g WHERE g.id=$1",
    values: [generation],
  });
  assert.equal(result.rows.length, 1);
  return ledgerSchema.parse(result.rows[0]);
}
function unknowns(state: z.infer<typeof ledgerSchema>) {
  return state.operations.filter(
    (operation) => operation.phase !== "settled" && operation.resource_identity === null,
  );
}
function charged(state: z.infer<typeof ledgerSchema>, serverId: string) {
  assert.equal(state.allocations.length, 2);
  assert.equal(
    state.allocations.find((allocation) => allocation.server_id === serverId)?.charged,
    13,
  );
  assert.equal(
    state.allocations.find((allocation) => allocation.server_id !== serverId)?.charged,
    6,
  );
}
function isCode(error: unknown, code: string) {
  return error instanceof Error && error.message === code;
}

async function campaign(profile: Profile, directory: string) {
  const fixture = await applicationFixture(profile, { compiledControl: true });
  const control = new Client({
    ...(await connectionConfig("control", "pqe_pro_owner")),
    connectionTimeoutMillis: 250,
    statement_timeout: 250,
    query_timeout: 500,
    options: "-c default_transaction_read_only=on",
    application_name: "pqe.pro.terminal-ledger-observer",
  });
  const evidence: unknown[] = [];
  const failures: unknown[] = [];
  const sourceErrors: string[] = [];
  const onSourceError = () => {
    if (sourceErrors.length < 8) {
      sourceErrors.push("EXPECTED_SOURCE_CONNECTION_LOSS");
    }
  };
  fixture.admin.on("error", onSourceError);
  control.on("error", () => {
    failures.push(new Error("TERMINAL_CONTROL_OBSERVER_FAILED"));
  });
  let guard: ReturnType<typeof watchdog> | undefined;
  let execution: Promise<PromiseSettledResult<unknown>[]> | undefined;
  let armed = false;
  let interrupted = false;
  let restored = false;
  let closed = false;
  let locked = false;
  let originalBackends: z.infer<typeof originalSchema> = [];
  let worker: Awaited<ReturnType<typeof fixture.launch>> | undefined;
  let expectedRetained = false;

  async function restoreSource() {
    assert.ok(guard);
    try {
      await guard.request("restore");
    } catch (error) {
      failures.push(error);
      evidence.push({ phase: "primary-watchdog-failure", messages: guard.messages });
      guard.disconnect();
      // A fresh restore-only helper reads the original write-once binding, never bootstraps.
      guard = watchdog(profile, true);
      await guard.prepared();
      await guard.request("arm");
      await guard.request("restore");
    }
    const proof = guard.messages.findLast((message) => message.type === "restored");
    assert.ok(proof);
    assert.ok(z.number().nonnegative().max(12000).parse(proof.elapsedSinceArmMs) >= 0);
    assert.deepEqual(
      proof.binding,
      guard.messages.find((message) => message.type === "prepared")?.binding,
    );
    restored = true;
    evidence.push({ phase: "source-restored", proof });
  }

  try {
    await control.connect();
    worker = await fixture.launch();
    const generation = worker.binding.generation;
    charged(await ledger(control, generation), fixture.sourceServerId);
    guard = watchdog(profile);
    const preparation = await guard.prepared();
    const source = await readProfile(profile);
    const binding = z
      .object({
        containerId: z.literal(source.containerId),
        serverId: z.literal(source.id),
        port: z.literal(source.port),
        database: z.literal(source.database),
      })
      .parse(preparation.binding);
    assert.equal(source.id, fixture.sourceServerId);
    evidence.push({ phase: "immutable-restore-binding", preparation, binding });
    const authorization = await fixture.token(1);
    await guard.request("arm");
    armed = true;
    await fixture.admin.query("BEGIN");
    locked = true;
    await fixture.admin.query("LOCK TABLE work_items.enrichment IN ACCESS EXCLUSIVE MODE");
    execution = Promise.allSettled([
      fixture.call(
        worker.origin,
        "/v1/query/json",
        {
          protocolVersion: 1,
          query: workItemsContract.id,
          input: { boardId: "board-1", pageSize: 18 },
          defer: ["activity", "owners", "labels", "audit"],
        },
        authorization,
      ),
    ]);
    const witnessDeadline = performance.now() + 600;
    while (performance.now() < witnessDeadline) {
      originalBackends = originalSchema.parse(
        (
          await fixture.admin.query<Record<string, unknown>>({
            text: "SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND query LIKE '%work_items.enrichment%' ORDER BY pid",
            values: [`pqe.pro.${generation}`],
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
      "Observe two actual blocked SQL statements before fault",
    );
    const committed = await ledger(control, generation);
    for (const backend of originalBackends) {
      assert.ok(
        committed.operations.some((operation) => {
          const resource = resourceSchema.safeParse(operation.resource_identity);
          return (
            operation.phase === "running" &&
            resource.success &&
            resource.data.serverId === source.id &&
            resource.data.pid === backend.pid &&
            resource.data.backendStart === backend.started
          );
        }),
        "Each exact source backend must have a committed acquired intent before interruption",
      );
    }
    evidence.push({ phase: "original-sql-and-committed-intents", originalBackends, committed });
    await guard.request("interrupt", { generation, backends: originalBackends });
    interrupted = true;
    const outageStart = performance.now();
    // Scheduling interval controls outage intent; it is not evidence of physical settlement.
    await setTimeout(3000);
    evidence.push({
      phase: "nominal-outage",
      intendedMs: 3000,
      observedBeforeRestoreMs: performance.now() - outageStart,
    });
    await restoreSource();
    const result = (await execution)[0];
    assert.ok(result);
    if (result.status === "fulfilled") {
      const snapshot = validatePublicSnapshot(
        workItemsContract,
        ["activity", "owners", "labels", "audit"],
        result.value,
      );
      assert.notEqual(
        snapshot.completion?.status,
        "full",
        "Source interruption must not silently replay work to full success",
      );
      evidence.push({
        phase: "original-promise-observed",
        transport: "completed",
        completion: snapshot.completion,
      });
    } else {
      evidence.push({ phase: "original-promise-observed", transport: "interrupted-or-rejected" });
    }
    const beforeRetirement = await ledger(control, generation);
    expectedRetained = unknowns(beforeRetirement).length > 0;
    const metrics = resourcesSchema.parse(
      await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
    );
    const readiness = await rawHttps(worker.origin, "/health/ready", fixture.ca);
    evidence.push({
      phase: "post-restore-ownership",
      beforeRetirement,
      metrics,
      readinessStatus: readiness.status,
      sourceErrors,
    });
    if (
      expectedRetained ||
      metrics.resources.quarantine > 0 ||
      metrics.resources.sources.some((item) => item.debt > 0)
    ) {
      assert.equal(
        readiness.status,
        503,
        "Unconfirmed source ownership must fail readiness closed",
      );
    }
    if (expectedRetained) {
      await assert.rejects(fixture.retire(worker, false), (error: unknown) =>
        isCode(error, "UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED"),
      );
      const afterRefusal = await ledger(control, generation);
      charged(afterRefusal, fixture.sourceServerId);
      assert.deepEqual(unknowns(afterRefusal), unknowns(beforeRetirement));
      await assert.rejects(fixture.close(), (error: unknown) => {
        if (
          !isExpectedUnidentifiedWorkerDebt(error, {
            fixtureOwnerId: fixture.ownerId,
            workerGeneration: generation,
          })
        ) {
          return false;
        }
        evidence.push({ phase: "validated-owned-expected-debt-cleanup", report: error.report });
        return true;
      });
      closed = true;
      const afterClose = await ledger(control, generation);
      charged(afterClose, fixture.sourceServerId);
      assert.equal(afterClose.state, "orphan");
      assert.deepEqual(unknowns(afterClose), unknowns(afterRefusal));
      assert.equal(worker.retired, false);
      evidence.push({
        phase: "expected-fail-closed",
        afterClose,
        originalUnidentifiedOperationsRetained: true,
        sourceUnits: 13,
        providerUnits: 6,
        fixtureCloseRefused: true,
      });
    } else {
      const receipt = await fixture.retire(worker, false);
      const afterRetirement = await ledger(control, generation);
      assert.equal(afterRetirement.state, "retired");
      assert.ok(afterRetirement.allocations.every((allocation) => allocation.charged === 0));
      assert.ok(afterRetirement.operations.every((operation) => operation.phase === "settled"));
      assert.equal(worker.retired, true);
      evidence.push({ phase: "positively-settled-retirement", receipt, afterRetirement });
      await fixture.close();
      closed = true;
    }
    const sourceObserver = new Client({
      ...(await connectionConfig(profile, "pqe_pro_owner")),
      connectionTimeoutMillis: 250,
      statement_timeout: 250,
      query_timeout: 500,
      options: "-c default_transaction_read_only=on",
    });
    sourceObserver.on("error", () => {
      failures.push(new Error("TERMINAL_SOURCE_OBSERVER_FAILED"));
    });
    try {
      await sourceObserver.connect();
      const absent = z
        .object({
          marker: z.literal(fixture.sourceServerId),
          database: z.literal("pqe_pro_source"),
          absent: z.literal(true),
        })
        .parse(
          (
            await sourceObserver.query<Record<string, unknown>>({
              text: "WITH identities AS (SELECT unnest($1::integer[]) AS pid,unnest($2::text[])::timestamptz AS started) SELECT (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,current_database() AS database,NOT EXISTS(SELECT 1 FROM pg_stat_activity a JOIN identities i ON a.pid=i.pid AND a.backend_start=i.started) AS absent",
              values: [
                originalBackends.map((item) => item.pid),
                originalBackends.map((item) => item.started),
              ],
            })
          ).rows[0],
        );
      evidence.push({
        phase: "independent-original-backend-absence",
        absent,
        releasesUnknownIntent: false,
      });
    } finally {
      await sourceObserver.end();
    }
  } catch (error) {
    failures.push(error);
  } finally {
    if (armed && !restored) {
      try {
        await restoreSource();
      } catch (error) {
        failures.push(error);
      }
    }
    if (locked && !interrupted) {
      try {
        await fixture.admin.query("ROLLBACK");
      } catch (error) {
        failures.push(error);
      }
    }
    await execution;
    if (guard) {
      try {
        await guard.request("finish");
        await guard.exited();
      } catch (error) {
        failures.push(error);
      } finally {
        guard.disconnect();
      }
    }
    if (!closed) {
      try {
        await fixture.close();
      } catch (error) {
        if (
          expectedRetained &&
          worker &&
          isExpectedUnidentifiedWorkerDebt(error, {
            fixtureOwnerId: fixture.ownerId,
            workerGeneration: worker.binding.generation,
          })
        ) {
          evidence.push({
            phase: "validated-owned-finally-expected-debt-cleanup",
            report: error.report,
          });
        } else {
          failures.push(error);
        }
      }
    }
    try {
      await control.end();
    } catch (error) {
      failures.push(error);
    }
    fixture.admin.removeListener("error", onSourceError);
    await writeFile(
      join(directory, `${profile}-terminal-interruption.json`),
      JSON.stringify(
        {
          profile,
          intendedOutageMs: 3000,
          safetyCutoffMs: 12000,
          sourceSignal: "SIGINT",
          armed,
          interrupted,
          restored,
          expectedRetained,
          evidence,
          passed: failures.length === 0,
          failures: failures.map((error) => ({
            name: error instanceof Error ? error.name : "UnknownFailure",
            cleanupReport: getApplicationCleanupReport(error),
            code:
              error instanceof Error && /^[A-Z][A-Z0-9_]{1,127}$/u.test(error.message)
                ? error.message
                : "TERMINAL_INTERRUPTION_ASSERTION_OR_CLEANUP_FAILED",
          })),
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
  if (failures.length) {
    throw new AggregateError(failures, "TERMINAL_POSTGRES_INTERRUPTION_FAILED");
  }
}

void test(
  "LAST-only PG17 then PG18 source interruption restores exact containers and retains unidentified debt",
  { timeout: 180000 },
  async () => {
    assert.equal(process.env.PQE_PRO_QUALIFICATION_SET, activeQualification.qualificationSet);
    assert.equal(await realpath(process.cwd()), await realpath(project));
    const directory = await realpath(process.env.PQE_EVIDENCE_DIR ?? "");
    assert.ok(directory.startsWith(resolve(project, "docs/evidence/pro") + "/"));
    const run = z
      .object({ runId: z.uuid(), suite: z.literal("postgres-interruption-terminal") })
      .parse(JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")));
    z.object({
      runId: z.literal(run.runId),
      target: z.literal("pro-postgres-interruption-terminal"),
    }).parse(JSON.parse(await readFile(join(project, ".runtime/resilience.lock"), "utf8")));
    for (const profile of ["pg17", "pg18"] as const) {
      await campaign(profile, directory);
    }
  },
);
