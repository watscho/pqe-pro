import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { Client } from "pg";
import { z } from "zod";
import { BoundedPostgresClient } from "../../src/execution/infrastructure/postgres/bounded-client.ts";
import { PostgresSource } from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { PhysicalOperations } from "../../src/execution/application/physical-operations.ts";
import { postgresPreparationDiagnosticSchema } from "../../src/execution/infrastructure/postgres/preparation-diagnostic.ts";
import {
  callContext,
  deferred,
  TaskFailure,
} from "../../src/execution/application/task-boundary.ts";
import type {
  OperationAuthority,
  SourceContext,
} from "../../src/execution/application/generic-contracts.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { sourceActivity, validateSourceActivity } from "./performance/observer.ts";

type Profile = "pg17" | "pg18";
const identitySchema = z.strictObject({
  serverId: z.uuid(),
  database: z.literal("pqe_pro_source"),
  role: z.literal("pqe_pro_reader"),
  pid: z.number().int().positive(),
  backendStart: z.string().min(1).max(64),
  generation: z.uuid(),
});
type Identity = z.infer<typeof identitySchema>;
const variant: SqlVariant = {
  id: "scoped-count",
  text: "SELECT pg_backend_pid() AS pid,current_setting('pqe.tenant_id') AS tenant,count(*)::text AS count FROM catalog.products",
  parameters: z.tuple([]),
  row: z.strictObject({
    pid: z.number().int().positive(),
    tenant: z.string(),
    count: z.literal("25000"),
  }),
  maxRows: 1,
  maxBytes: 256,
};

/** Deadlines bound the observer, but only a positive observation establishes ordering. */
async function observeUntil<T>(read: () => Promise<T>, accepts: (value: T) => boolean): Promise<T> {
  const deadline = performance.now() + 750;
  do {
    const value = await read();
    if (accepts(value)) {
      return value;
    }
    await nextTurn();
  } while (performance.now() < deadline);
  throw new Error("POSTGRES_RACE_OBSERVATION_MISSING");
}

/**
 * Settlement proves that the backend is gone. The event of the local socket may follow a moment
 * later, so it is observed on its own.
 */
async function connectionClosed(hook: { closed(): boolean }): Promise<void> {
  await observeUntil(
    async () => hook.closed(),
    (closed) => closed,
  );
}

/**
 * A collected failure on one bounded line for the test message and the evidence file: its name,
 * its message with whitespace collapsed, and the lines of this file that raised it.
 */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return `non-error: ${String(error)}`.slice(0, 300);
  }
  // Up to three frames of this file, innermost first, so a shared helper also shows its caller.
  const lines = [...(error.stack ?? "").matchAll(/postgres-races\.test\.ts:(\d+):\d+/gu)]
    .map((match) => match[1])
    .slice(0, 3);
  const message = error.message.replaceAll(/\s+/gu, " ").trim();
  const where = lines.length ? ` at line ${lines.join(" < ")}` : "";
  return `${error.name}${where}: ${message}`.slice(0, 600);
}

function queryFunction(
  value: unknown,
): value is (this: unknown, ...arguments_: unknown[]) => unknown {
  return typeof value === "function";
}

function latch() {
  const gate = deferred<undefined>();
  return {
    release: () => gate.resolve(undefined),
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          gate.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("POSTGRES_RACE_LATCH_TIMEOUT")), 750);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function fixture(profile: Profile, scenario: string) {
  const evidenceDirectory = process.env.PQE_EVIDENCE_DIR;
  assert.ok(evidenceDirectory, "Use the guarded native suite runner");
  const directory = await realpath(evidenceDirectory);
  assert.ok(directory.startsWith(resolve("docs/evidence/pro") + "/"));
  const owned = await guardProfile(profile);
  const generation = randomUUID();
  const controls: unknown[] = [];
  const identities = new Map<string, Identity>();
  const originalPromises: Promise<unknown>[] = [];
  const controllers: AbortController[] = [];
  const releases: (() => void)[] = [];
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      controls.push({
        stage: "control-intent",
        kind: context.kind,
        operationId: context.operationId,
      });
      return { generation, sourceId, operationId: context.operationId };
    },
    async acquired(receipt, identity) {
      controls.push({ stage: "control-acquired", operationId: receipt.operationId, identity });
    },
    async settle(receipt, report) {
      controls.push({ stage: "control-settled", operationId: receipt.operationId, report });
    },
  };
  const physical = new PhysicalOperations(authority, systemClock, generation);
  const source = new PostgresSource(
    {
      id: "postgres-race-source",
      serverId: owned.id,
      host: "127.0.0.1",
      port: owned.port,
      database: owned.database,
      user: "pqe_pro_reader",
      password: owned.readerPassword,
      servername: "localhost",
      ca: await readFile(join(owned.directory, "ca.crt"), "utf8"),
      expectedMajor: profile === "pg17" ? 17 : 18,
      rlsRelations: ["catalog.products"],
      generation,
      capacity: 1,
      rootReserve: 0,
      maxQueuedTasks: 16,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    },
    [variant],
    physical,
  );
  const observer = new Client({
    ...(await connectionConfig(profile, "pqe_pro_owner")),
    statement_timeout: 200,
    query_timeout: 300,
    connectionTimeoutMillis: 250,
  });
  const originals = new Set<Promise<unknown>>();
  const restores: (() => void)[] = [];
  let observerConnected = false;
  let verified: unknown;

  async function exactBackend(identity: Identity) {
    const rows: unknown = (
      await observer.query({
        text: `SELECT a.pid,a.backend_start::text AS start,a.state,a.xact_start IS NULL AS "noTransaction",s.ssl,
        current_database() AS database,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker
        FROM pg_stat_activity a JOIN pg_stat_ssl s USING(pid)
        WHERE a.pid=$1 AND a.backend_start=$2::timestamptz AND a.datname=$3 AND a.usename=$4 AND a.application_name=$5`,
        values: [
          identity.pid,
          identity.backendStart,
          owned.database,
          "pqe_pro_reader",
          `pqe.pro.${generation}`,
        ],
      })
    ).rows;
    const values = z
      .array(
        z.strictObject({
          pid: z.number().int().positive(),
          start: z.string(),
          state: z.string(),
          noTransaction: z.boolean(),
          ssl: z.literal(true),
          database: z.literal(owned.database),
          marker: z.literal(owned.id),
        }),
      )
      .max(1)
      .parse(rows);
    return values;
  }

  function ownGate() {
    const gate = latch();
    releases.push(gate.release);
    return gate;
  }

  function start(
    label: string,
    tenant: "tenant-1" | "tenant-2",
    acquired?: (identity: Identity) => Promise<void>,
    kind: "root" | "authorization" = "root",
    clock = systemClock,
  ) {
    const controller = new AbortController();
    controllers.push(controller);
    const context: SourceContext = {
      ...callContext({
        requestId: `race-${scenario}-${label}`,
        operationId: `${generation}:${label}`,
        tenantId: tenant,
        kind,
        clock,
        deadlineAtMs: clock.now() + 1500,
        signal: controller.signal,
      }),
      async acquired(raw) {
        const identity = identitySchema.parse(raw);
        assert.equal(identity.serverId, owned.id);
        assert.equal(identity.generation, generation);
        assert.equal(identities.has(label), false);
        identities.set(label, identity);
        controls.push({ stage: "business-acquired", label, identity });
        if (acquired) {
          await acquired(identity);
        }
      },
    };
    const operation = source.start({ variant: variant.id, parameters: [] }, context);
    originalPromises.push(operation.result, operation.settled);
    void operation.settled.then((report) => {
      controls.push({ stage: "business-settled", label, report });
    });
    // Observe rejection immediately while retaining the original promise for teardown.
    void operation.result.catch(() => undefined);
    return { operation, controller, deadlineAtMs: context.deadlineAtMs };
  }

  function guardClient(client: unknown, identity: Identity): TLSSocket {
    assert.ok(client instanceof BoundedPostgresClient);
    assert.equal(identity.generation, generation);
    assert.equal(identity.serverId, owned.id);
    assert.equal(Reflect.get(client, "processID"), identity.pid);
    assert.equal(Reflect.get(client, "database"), owned.database);
    assert.equal(Reflect.get(client, "user"), "pqe_pro_reader");
    assert.equal(Reflect.get(client, "host"), "127.0.0.1");
    assert.equal(Reflect.get(client, "port"), owned.port);
    const parameters: unknown = Reflect.get(client, "connectionParameters");
    assert.ok(parameters && typeof parameters === "object");
    assert.equal(Reflect.get(parameters, "application_name"), `pqe.pro.${generation}`);
    const stream: unknown = Reflect.get(client.connection, "stream");
    assert.ok(stream instanceof TLSSocket);
    assert.equal(stream.authorized, true);
    assert.equal(stream.remoteAddress, "127.0.0.1");
    assert.equal(stream.remotePort, owned.port);
    assert.equal(stream.destroyed, false);
    return stream;
  }

  function hookRollback(label: string, mode: "hold-success" | "cut-transport") {
    const prototype = BoundedPostgresClient.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "query");
    const original: unknown = Reflect.get(prototype, "query");
    assert.ok(queryFunction(original));
    const forward = original;
    const reached = ownGate();
    const resume = ownGate();
    let intercepted = false;
    let originalRejected = false;
    let closed = false;
    function replacement(this: unknown, ...arguments_: unknown[]): unknown {
      const identity = identities.get(label);
      const matches =
        arguments_[0] === "ROLLBACK" &&
        identity &&
        this instanceof BoundedPostgresClient &&
        Reflect.get(this, "processID") === identity.pid;
      if (!matches || intercepted) {
        return Reflect.apply(forward, this, arguments_);
      }
      const socket = guardClient(this, identity);
      intercepted = true;
      controls.push({ stage: "rollback-invoked", label, mode, identity });
      socket.once("close", () => {
        closed = true;
      });
      const originalResult: unknown = Reflect.apply(forward, this, arguments_);
      if (mode === "cut-transport") {
        socket.destroy(new Error("OWNED_TEST_ROLLBACK_TRANSPORT_CUT"));
      }
      assert.ok(originalResult instanceof Promise);
      const tracked: Promise<unknown> = originalResult;
      originals.add(tracked);
      const forwarded = tracked.then(
        async (value: unknown) => {
          controls.push({ stage: "rollback-original-fulfilled", label });
          reached.release();
          if (mode === "hold-success") {
            await resume.wait();
          }
          return value;
        },
        (error: unknown) => {
          originalRejected = true;
          controls.push({ stage: "rollback-original-rejected", label });
          reached.release();
          throw error;
        },
      );
      originals.add(forwarded);
      void forwarded.catch(() => undefined);
      return forwarded;
    }
    assert.ok(Reflect.set(prototype, "query", replacement));
    restores.push(() => {
      assert.equal(
        Reflect.get(prototype, "query"),
        replacement,
        "Foreign query hook must not be overwritten",
      );
      if (descriptor) {
        Object.defineProperty(prototype, "query", descriptor);
      } else {
        assert.ok(Reflect.deleteProperty(prototype, "query"));
      }
      assert.equal(Reflect.get(prototype, "query"), original);
    });
    return {
      reached,
      resume,
      intercepted: () => intercepted,
      originalRejected: () => originalRejected,
      closed: () => closed,
    };
  }

  function hookBegin(label: string) {
    const prototype = BoundedPostgresClient.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "query");
    const original: unknown = Reflect.get(prototype, "query");
    assert.ok(queryFunction(original));
    const forward = original;
    const reached = ownGate();
    const resume = ownGate();
    let intercepted = false;
    let tenantScopes = 0;

    function replacement(this: unknown, ...arguments_: unknown[]): unknown {
      const identity = identities.get(label);
      const matches =
        identity &&
        this instanceof BoundedPostgresClient &&
        Reflect.get(this, "processID") === identity.pid;
      let text: unknown = arguments_[0];
      if (text && typeof text === "object") {
        text = Reflect.get(text, "text");
      }

      if (matches && typeof text === "string" && text.includes("set_config('pqe.tenant_id'")) {
        tenantScopes++;
      }

      if (
        !matches ||
        arguments_.length !== 1 ||
        arguments_[0] !== "BEGIN READ ONLY" ||
        intercepted
      ) {
        return Reflect.apply(forward, this, arguments_);
      }

      guardClient(this, identity);
      intercepted = true;
      const result: unknown = Reflect.apply(forward, this, arguments_);
      assert.ok(result instanceof Promise);
      originals.add(result);
      const forwarded = result.then(async (value: unknown) => {
        controls.push({ stage: "begin-original-fulfilled", label });
        reached.release();
        await resume.wait();
        return value;
      });
      originals.add(forwarded);
      void forwarded.catch(() => undefined);
      return forwarded;
    }

    assert.ok(Reflect.set(prototype, "query", replacement));
    restores.push(() => {
      assert.equal(Reflect.get(prototype, "query"), replacement);
      if (descriptor) {
        Object.defineProperty(prototype, "query", descriptor);
      } else {
        assert.ok(Reflect.deleteProperty(prototype, "query"));
      }
    });
    return { reached, resume, tenantScopes: () => tenantScopes };
  }

  async function finish(failure?: unknown) {
    const failures: unknown[] = failure === undefined ? [] : [failure];
    for (const release of releases) {
      release();
    }
    for (const controller of controllers) {
      controller.abort(new TaskFailure("CANCELLED"));
    }
    await Promise.allSettled([...originalPromises, ...originals]);
    for (const restore of restores.reverse()) {
      try {
        restore();
      } catch (error) {
        failures.push(error);
      }
    }
    const beforeClose = source.snapshot();
    try {
      assert.equal(beforeClose.active, 0);
      assert.equal(beforeClose.cancelActive, 0);
      assert.equal(beforeClose.debt, 0);
      assert.equal(beforeClose.physicalControls.active, 0);
      assert.equal(beforeClose.physicalControls.debt, 0);
    } catch (error) {
      failures.push(error);
    }
    try {
      await source.close();
    } catch (error) {
      failures.push(error);
    }
    let finalBackends: unknown;
    if (observerConnected) {
      try {
        finalBackends = await observeUntil(
          async () => {
            const rows: unknown = (
              await observer.query({
                text: "SELECT pid,backend_start::text AS start,xact_start IS NOT NULL AS transaction FROM pg_stat_activity WHERE application_name=ANY($1::text[]) AND datname=$2 AND usename=$3",
                values: [
                  [`pqe.pro.${generation}`, `pqe.probe.${generation}`],
                  owned.database,
                  "pqe_pro_reader",
                ],
              })
            ).rows;
            return z
              .array(
                z.object({ pid: z.number().int(), start: z.string(), transaction: z.boolean() }),
              )
              .parse(rows);
          },
          (rows) => rows.length === 0,
        );
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      await observer.end();
    } catch (error) {
      failures.push(error);
    }
    try {
      await writeFile(
        join(directory, `${profile}-postgres-race-${scenario}.json`),
        JSON.stringify(
          {
            profile,
            scenario,
            generation,
            serverId: owned.id,
            verified,
            passed: failures.length === 0,
            failureCount: failures.length,
            failures: failures.map(describeFailure),
            controls,
            identities: [...identities],
            snapshot: beforeClose,
            finalBackends,
            scope:
              "Native PostgresSource ordering/fault qualification; no distributed authority or final image certification",
          },
          null,
          2,
        ) + "\n",
        { flag: "wx", mode: 0o600 },
      );
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) {
      // The test reporter prints only the message, so it names every collected failure.
      throw new AggregateError(
        failures,
        `POSTGRES_RACE_QUALIFICATION_FAILED: ${failures.map(describeFailure).join(" | ")}`,
        { cause: failures[0] },
      );
    }
  }

  try {
    await observer.connect();
    observerConnected = true;
    verified = await source.verify();
  } catch (error) {
    await finish(error);
    throw error;
  }
  return {
    source,
    start,
    identities,
    ownGate,
    exactBackend,
    hookBegin,
    hookRollback,
    controls,
    finish,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function qualify(profile: Profile, scenario: string, work: (run: Fixture) => Promise<void>) {
  const run = await fixture(profile, scenario);
  let failure: unknown;
  try {
    await work(run);
  } catch (error) {
    failure = error;
  }
  await run.finish(failure);
}

function identityOf(run: Fixture, label: string): Identity {
  const identity = run.identities.get(label);
  assert.ok(identity);
  return identity;
}

for (const profile of ["pg17", "pg18"] as const) {
  for (const cutoff of ["deadline", "cancellation"] as const) {
    void test(`${profile}: ${cutoff} after real BEGIN owns rollback without tenant or business SQL`, async () => {
      await qualify(profile, `begin-${cutoff}`, async (run) => {
        const label = "begin-cutoff";
        let offset = 0;
        const clock = {
          now: () => systemClock.now() + offset,
          schedule(callback: () => void, ms: number) {
            return systemClock.schedule(callback, ms);
          },
        };
        const begin = run.hookBegin(label);
        const rollback = run.hookRollback(label, "hold-success");
        const first = run.start(label, "tenant-1", undefined, "authorization", clock);
        let settled = false;
        void first.operation.settled.then(() => {
          settled = true;
        });
        await begin.reached.wait();
        const identity = identityOf(run, label);
        const active = await run.exactBackend(identity);
        assert.equal(active.length, 1);
        assert.equal(active[0]?.state, "idle in transaction");
        assert.equal(active[0]?.noTransaction, false);

        if (cutoff === "deadline") {
          offset = first.deadlineAtMs - systemClock.now() + 1;
        } else {
          first.controller.abort(new TaskFailure("CANCELLED"));
        }

        begin.resume.release();
        await rollback.reached.wait();
        assert.equal(settled, false);
        assert.equal(run.source.snapshot().active, 1);
        assert.equal(run.source.snapshot().businessStatements, 0);
        assert.equal(begin.tenantScopes(), 0);
        assert.equal((await run.exactBackend(identity))[0]?.noTransaction, true);
        rollback.resume.release();

        await assert.rejects(
          first.operation.result,
          cutoff === "deadline" ? /DEADLINE_EXCEEDED/u : /CANCELLED/u,
        );
        assert.equal((await first.operation.settled).state, "settled");
        assert.equal(run.source.snapshot().businessStatements, 0);
        assert.equal(run.source.snapshot().cancelRequests, 0);
        assert.equal(run.source.snapshot().debt, 0);
        assert.deepEqual(await run.exactBackend(identity), []);
      });
    });
  }

  void test(`${profile}: cancelled local inventory wait receives no identity or business grant`, async () => {
    await qualify(profile, "late-acquisition", async (run) => {
      const held = run.ownGate();
      const acquired = run.ownGate();
      const first = run.start("first", "tenant-1", async () => {
        acquired.release();
        await held.wait();
      });
      await acquired.wait();
      const identity = identityOf(run, "first");
      assert.equal((await run.exactBackend(identity)).length, 1);
      const second = run.start("second", "tenant-2", undefined, "authorization");
      await observeUntil(
        async () => run.source.snapshot().pool.queued,
        (queued) => queued === 1,
      );
      second.controller.abort(new TaskFailure("CANCELLED"));
      assert.equal(run.source.snapshot().active, 2);
      assert.equal(run.source.snapshot().businessStatements, 0);
      assert.equal(run.identities.has("second"), false);
      const stoppedPreparation = postgresPreparationDiagnosticSchema.parse(
        run.source.snapshot().preparationDiagnostics[0],
      );
      assert.equal(stoppedPreparation.kind, "authorization");
      assert.equal(stoppedPreparation.stageAtStop, "pool_checkout");
      assert.equal(stoppedPreparation.retainedBecause, "cancelled");
      assert.equal(stoppedPreparation.poolCheckoutEndMs, null);
      assert.equal(stoppedPreparation.physicalState, "pending");
      assert.ok(stoppedPreparation.cpu);
      assert.equal(stoppedPreparation.cpu.scope, "process_all_threads");
      assert.equal(stoppedPreparation.cpu.unavailable, false);
      assert.ok(stoppedPreparation.cpu.poolCheckoutStartUs !== null);
      assert.ok(stoppedPreparation.cpu.logicalStopUs !== null);
      assert.equal(stoppedPreparation.cpu.poolCheckoutEndUs, null);
      assert.ok(Object.isFrozen(stoppedPreparation.cpu));
      await assert.rejects(second.operation.result, /CANCELLED/u);
      assert.equal((await second.operation.settled).state, "settled");
      assert.equal(run.identities.has("second"), false);
      assert.equal(run.source.snapshot().pool.total, 1);
      assert.equal(run.source.snapshot().pool.queued, 0);
      held.release();
      await first.operation.result;
      assert.equal((await first.operation.settled).state, "settled");
      assert.equal(run.source.snapshot().businessStatements, 1);
      assert.deepEqual(run.source.snapshot().pool, { total: 1, idle: 1, queued: 0 });
      const completedPreparation = postgresPreparationDiagnosticSchema.parse(
        run.source.snapshot().preparationDiagnostics[0],
      );
      assert.equal(completedPreparation.operationId, stoppedPreparation.operationId);
      assert.equal(completedPreparation.physicalState, "settled");
      assert.equal(completedPreparation.sessionCacheHit, null);
      assert.equal(completedPreparation.metadataEndMs, null);
      assert.equal(completedPreparation.beginEndMs, null);
      assert.equal(completedPreparation.tenantScopeEndMs, null);
      assert.equal(completedPreparation.businessDispatchMs, null);
      assert.equal(completedPreparation.businessEndMs, null);
      assert.ok(completedPreparation.logicalStopMs !== null);
      assert.ok(completedPreparation.poolCheckoutEndMs !== null);
      assert.equal(completedPreparation.acquiredAckEndMs, null);
      assert.ok(completedPreparation.physicalFinishedMs !== null);
      assert.ok(completedPreparation.logicalStopMs <= completedPreparation.poolCheckoutEndMs);
      assert.ok(completedPreparation.poolCheckoutEndMs <= completedPreparation.physicalFinishedMs);
      assert.ok(completedPreparation.cpu);
      assert.equal(completedPreparation.cpu.unavailable, false);
      assert.ok(completedPreparation.cpu.poolCheckoutEndUs !== null);
      assert.equal(completedPreparation.cpu.acquiredAckEndUs, null);
      assert.ok(completedPreparation.cpu.physicalFinishedUs !== null);
      assert.ok(
        completedPreparation.cpu.poolCheckoutEndUs <= completedPreparation.cpu.physicalFinishedUs,
      );
      assert.equal(stoppedPreparation.physicalState, "pending");
      assert.equal(stoppedPreparation.poolCheckoutEndMs, null);
      assert.equal(stoppedPreparation.cpu.poolCheckoutEndUs, null);
      assert.equal(run.source.snapshot().firstAcquisitionFailure, null);
      const retained = await run.exactBackend(identity);
      assert.equal(retained.length, 1);
      assert.equal(retained[0]?.state, "idle");
      assert.equal(retained[0]?.noTransaction, true);
      run.controls.push({
        stage: "cancelled-local-wait-without-acquisition",
        completedPreparation,
        retained,
      });
    });
  });

  void test(`${profile}: direct cancellation removes an inventory waiter before the held session returns`, async () => {
    await qualify(profile, "direct-local-cancel", async (run) => {
      const held = run.ownGate();
      const acquired = run.ownGate();
      const first = run.start("first", "tenant-1", async () => {
        acquired.release();
        await held.wait();
      });
      await acquired.wait();
      const second = run.start("second", "tenant-2", undefined, "authorization");
      await observeUntil(
        async () => run.source.snapshot().pool.queued,
        (queued) => queued === 1,
      );
      second.operation.cancel(new TaskFailure("CANCELLED"));
      await assert.rejects(second.operation.result, /CANCELLED/u);
      assert.equal((await second.operation.settled).state, "settled");
      assert.equal(run.source.snapshot().pool.queued, 0);
      assert.equal(run.identities.has("second"), false);
      assert.equal(run.source.snapshot().businessStatements, 0);
      held.release();
      await first.operation.result;
      assert.equal((await first.operation.settled).state, "settled");
      assert.deepEqual(run.source.snapshot().pool, { total: 1, idle: 1, queued: 0 });
    });
  });
  void test(`${profile}: cancellation after remote rollback never reaches the following tenant connection`, async () => {
    await qualify(profile, "cancel-completion", async (run) => {
      const hook = run.hookRollback("first", "hold-success");
      const first = run.start("first", "tenant-1");
      await hook.reached.wait();
      assert.equal(hook.intercepted(), true);
      assert.equal(hook.originalRejected(), false);
      const identity = identityOf(run, "first");
      const rows = await run.exactBackend(identity);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.state, "idle");
      assert.equal(rows[0]?.noTransaction, true);
      assert.equal(run.source.snapshot().active, 1);
      let logicallySettled = false;
      void first.operation.settled.then(() => {
        logicallySettled = true;
      });
      first.controller.abort(new TaskFailure("CANCELLED"));
      assert.equal(logicallySettled, false);
      assert.equal(
        run.source.snapshot().cancelRequests,
        0,
        "Completed business SQL must not send a TLS cancel into the held ROLLBACK response",
      );
      hook.resume.release();
      await assert.rejects(first.operation.result, /CANCELLED/u);
      assert.equal((await first.operation.settled).state, "settled");
      await connectionClosed(hook);
      await observeUntil(
        () => run.exactBackend(identity),
        (values) => values.length === 0,
      );
      const second = run.start("second", "tenant-2");
      const result: unknown = await second.operation.result;
      assert.deepEqual(result, [
        { pid: identityOf(run, "second").pid, tenant: "tenant-2", count: "25000" },
      ]);
      assert.equal((await second.operation.settled).state, "settled");
      assert.notEqual(identityOf(run, "second").pid, identity.pid);
      assert.equal(run.source.snapshot().businessStatements, 2);
      assert.equal(
        run.source.snapshot().cancelRequests,
        0,
        "Late cancellation must remain suppressed through the following tenant read",
      );
      run.controls.push({ stage: "independent-original-identity-absent", identity });
    });
  });

  void test(`${profile}: direct cancellation during a held rollback discards the completed result`, async () => {
    await qualify(profile, "direct-cancel-completion", async (run) => {
      const hook = run.hookRollback("first", "hold-success");
      const first = run.start("first", "tenant-1");
      await hook.reached.wait();
      const identity = identityOf(run, "first");
      const rows = await run.exactBackend(identity);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.noTransaction, true);
      first.operation.cancel(new TaskFailure("CANCELLED"));
      assert.equal(run.source.snapshot().active, 1);
      hook.resume.release();
      await assert.rejects(first.operation.result, /CANCELLED/u);
      assert.equal((await first.operation.settled).state, "settled");
      assert.equal(run.source.snapshot().cancelRequests, 0);
      await connectionClosed(hook);
      await observeUntil(
        () => run.exactBackend(identity),
        (values) => values.length === 0,
      );
      run.controls.push({ stage: "independent-original-identity-absent", identity });
    });
  });

  void test(`${profile}: broken rollback transport retains the original rejection until exact backend settlement`, async () => {
    await qualify(profile, "broken-rollback", async (run) => {
      const hook = run.hookRollback("first", "cut-transport");
      const first = run.start("first", "tenant-1", async (identity) => {
        assert.equal((await run.exactBackend(identity)).length, 1);
      });
      await assert.rejects(first.operation.result, /UPSTREAM_ERROR/u);
      assert.equal((await first.operation.settled).state, "settled");
      assert.equal(hook.intercepted(), true);
      assert.equal(hook.originalRejected(), true);
      assert.equal(hook.closed(), true);
      const identity = identityOf(run, "first");
      await observeUntil(
        () => run.exactBackend(identity),
        (rows) => rows.length === 0,
      );
      assert.equal(run.source.snapshot().pool.total, 0);
      assert.equal(run.source.snapshot().businessStatements, 1);
      assert.equal(run.source.snapshot().debt, 0);
      const second = run.start("second", "tenant-2");
      await second.operation.result;
      assert.equal((await second.operation.settled).state, "settled");
      assert.notEqual(identityOf(run, "second").pid, identity.pid);
      run.controls.push({ stage: "independent-original-identity-absent", identity });
    });
  });

  void test(`${profile}: aborted cleanup activity has no live transaction timestamp and never proves quiescence`, async () => {
    const directory = process.env.PQE_EVIDENCE_DIR;
    assert.ok(directory, "Use the guarded native suite runner");
    assert.ok((await realpath(directory)).startsWith(resolve("docs/evidence/pro") + "/"));
    const owned = await guardProfile(profile);
    const generation = randomUUID();
    // Two test-owner connections fit the fixed eight-unit operations reserve; no worker runs here.
    const reader = new BoundedPostgresClient({
      ...(await connectionConfig(profile, "pqe_pro_reader")),
      application_name: `pqe.pro.${generation}`,
      connectionTimeoutMillis: 250,
      statement_timeout: 200,
      query_timeout: 500,
      options:
        "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=1500 -c transaction_timeout=2500 -c timezone=UTC",
    });
    const observer = new Client({
      ...(await connectionConfig(profile, "pqe_pro_owner")),
      connectionTimeoutMillis: 250,
      statement_timeout: 200,
      query_timeout: 300,
      options: "-c default_transaction_read_only=on -c timezone=UTC",
    });
    const failures: unknown[] = [];
    let readerConnected = false;
    let observerConnected = false;
    try {
      await reader.connect();
      readerConnected = true;
      await observer.connect();
      observerConnected = true;
      const identity = z
        .strictObject({
          serverId: z.literal(owned.id),
          version: z.literal(profile === "pg17" ? 170011 : 180006),
          tls: z.literal(true),
        })
        .parse(
          (
            await reader.query<Record<string, unknown>>(
              "SELECT (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS \"serverId\",current_setting('server_version_num')::integer AS version,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls",
            )
          ).rows[0],
        );
      await reader.query("BEGIN READ ONLY");
      await reader.query({
        text: "SELECT set_config('statement_timeout',$1,true)",
        values: ["50ms"],
      });
      await assert.rejects(
        reader.query("SELECT pg_sleep(1)"),
        (error: unknown) => error instanceof Error && Reflect.get(error, "code") === "57014",
      );
      const raw: unknown = (
        await observer.query<Record<string, unknown>>({
          text: `SELECT application_name,pid,backend_start::text,state,xact_start IS NOT NULL AS in_transaction,
          (EXTRACT(EPOCH FROM (clock_timestamp()-xact_start))*1000)::double precision AS transaction_age_ms,
          (EXTRACT(EPOCH FROM (clock_timestamp()-state_change))*1000)::double precision AS state_age_ms
          FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader'
          AND application_name=$1 ORDER BY pid LIMIT 2`,
          values: [`pqe.pro.${generation}`],
        })
      ).rows;
      await writeFile(
        join(directory, `${profile}-aborted-activity.json`),
        JSON.stringify(
          {
            identity,
            generation,
            reason: "Owned read-only statement timeout, before explicit rollback",
            raw,
          },
          null,
          2,
        ) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      const activity = await sourceActivity(observer, [generation]);
      assert.equal(activity.length, 1);
      assert.equal(activity[0]?.state, "idle in transaction (aborted)");
      assert.equal(activity[0]?.in_transaction, false);
      assert.equal(activity[0]?.transaction_age_ms, null);
      assert.throws(
        () => validateSourceActivity(activity, [generation], "quiescent"),
        /INDEPENDENT_POSTGRES_CLEANUP_GATE/u,
      );
      await reader.query("ROLLBACK");
      validateSourceActivity(
        await sourceActivity(observer, [generation]),
        [generation],
        "quiescent",
      );
    } catch (error) {
      failures.push(error);
    } finally {
      if (readerConnected) {
        await reader.query("ROLLBACK").catch((error: unknown) => {
          failures.push(error);
        });
      }
      await reader.end().catch((error: unknown) => {
        failures.push(error);
      });
      if (observerConnected) {
        try {
          await observeUntil(
            async () =>
              (
                await observer.query({
                  text: "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader' AND application_name=$1 LIMIT 2",
                  values: [`pqe.pro.${generation}`],
                })
              ).rows.length,
            (count) => count === 0,
          );
          assert.deepEqual(await sourceActivity(observer, [generation], true), []);
          await writeFile(
            join(directory, `${profile}-aborted-activity-cleanup.json`),
            JSON.stringify({ generation, exactOwnedBackendAbsent: true, noDebtReleased: true }) +
              "\n",
            { flag: "wx", mode: 0o600 },
          );
        } catch (error) {
          failures.push(error);
        }
      }
      await observer.end().catch((error: unknown) => {
        failures.push(error);
      });
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "ABORTED_ACTIVITY_QUALIFICATION_FAILED", {
        cause: failures[0],
      });
    }
  });
}
