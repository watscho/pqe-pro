import {
  executeQualificationFile as execute,
  qualificationFencerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { FileFencingJournal } from "../../src/execution/infrastructure/coordination/fencing-journal.ts";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import {
  PostgresCoordinationStore,
  commandHash,
  type GenerationAdmission,
} from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresSettlementProbe } from "../../src/execution/infrastructure/coordination/postgres-settlement.ts";
import { controlCommandLockQuery } from "../../src/execution/infrastructure/coordination/command-lock.ts";
import { BoundedPostgresClient } from "../../src/execution/infrastructure/postgres/bounded-client.ts";
import {
  compilePhysicalBudget,
  referenceSourceBudget,
} from "../../src/execution/domain/physical-budget.ts";
import type {
  AuthorityToken,
  RuntimeBinding,
  RuntimeReceipt,
} from "../../src/execution/application/distributed-ports.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import type { AuthenticatedOperationCommand } from "../../src/execution/application/coordination-service.ts";
import { controlConfig, sourceConfig } from "./config.ts";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { runCrossGenerationWritePairNative } from "./cross-generation-write-pair-native.ts";
import { referenceNodeImage } from "./artifact-fixture.ts";
const image = referenceNodeImage;
const artifactHash = createHash("sha256")
  .update("PQE guarded idle Docker fencing conformance v1")
  .digest("hex");
const snapshotSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number() })),
  generations: z.array(z.object({ id: z.string(), state: z.string() })),
  operations: z.array(z.object({ phase: z.string() })),
});

function sourceReservation(raw: unknown, serverId: string): number {
  const budget = snapshotSchema.parse(raw).budgets.find((entry) => entry.server_id === serverId);
  assert.ok(budget, "The exact physical source budget must exist");
  return budget.reserved;
}
function rejectedControlCommand(reason: string) {
  return (error: unknown): boolean =>
    error instanceof AuthorityError &&
    error.disposition === "not_started" &&
    error.code === "CONTROL_REJECTED" &&
    error.cause instanceof Error &&
    error.cause.message === reason;
}

async function assertFencedTransition(
  store: PostgresCoordinationStore,
  token: AuthorityToken,
  generation: string,
  expectedState: "fenced" | "retired" | undefined,
) {
  const commandId = randomUUID();
  const state = "draining";
  const observe = async () => {
    const snapshot = snapshotSchema.parse(await store.snapshot());
    return {
      state: snapshot.generations.find((entry) => entry.id === generation)?.state,
      reservations: new Map(snapshot.budgets.map((budget) => [budget.server_id, budget.reserved])),
    };
  };

  await store.renew(token);
  const before = await observe();
  assert.equal(before.state, expectedState);
  await assert.rejects(store.transition(token, commandId, generation, state), (error: unknown) => {
    assert.ok(error instanceof AuthorityError);
    assert.equal(error.disposition, "not_started");
    assert.equal(error.code, "GENERATION_FENCED");
    assert.ok(error.cause instanceof Error);
    assert.equal(error.cause.message, "GENERATION_FENCED");
    return true;
  });
  assert.equal(
    await store.outcome(commandId, commandHash("transition", { generation, state })),
    null,
  );
  assert.deepEqual(await observe(), before);
}

void test("native shared authority, epochs, idempotency, four-slot budget and trusted Docker receipts", async (t) => {
  const config = await controlConfig();
  const secondConfig = await controlConfig(2);
  const source = await sourceConfig("pg17");
  const probe = new PostgresSettlementProbe([source]);
  const controlProfile = await guardProfile("control");
  const keyFile = join(controlProfile.directory, "fencer-key");
  try {
    await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "EEXIST") {
      throw error;
    }
  }
  const fencer = new DockerRuntimeFencer(
    await readFile(keyFile),
    new Map([[artifactHash, image]]),
    new FileFencingJournal(join(controlProfile.directory, "fencing"), await readFile(keyFile)),
    qualificationFencerTarget(),
  );
  const stores = [
    new PostgresCoordinationStore(config, fencer, probe),
    new PostgresCoordinationStore(secondConfig, fencer, probe),
  ];
  const admin = new Client(await connectionConfig("control", "pqe_pro_owner"));
  const containers: RuntimeBinding[] = [];
  const receipts = new Map<string, RuntimeReceipt>();
  const sourceClients = new Set<BoundedPostgresClient>();
  const undispatchedReceipts: OperationReceipt[] = [];
  let sourceDispatchStarted = false;
  const failures: unknown[] = [];
  let token: AuthorityToken | undefined;
  const generations: GenerationAdmission[] = [];
  const workerCredentials = new Map<string, string>();
  try {
    await admin.connect();
    await Promise.all(stores.map((store) => store.verify()));
    const elections = await Promise.all(stores.map((store) => store.elect(randomUUID())));
    assert.equal(elections.filter(Boolean).length, 1);
    token = elections.find((value) => value !== null);
    assert.ok(token);
    const store = stores[0];
    const otherStore = stores[1];
    assert.ok(store);
    assert.ok(otherStore);
    const sourceBudget = {
      serverId: source.serverId,
      maxUnits: 64,
      operationsReserve: 8,
      controllerUnits: 3,
      generationUnits: 13,
    };
    await store.configureBudget(token, randomUUID(), sourceBudget);
    for (const change of [
      { maxUnits: 65 },
      { operationsReserve: 9 },
      { controllerUnits: 4 },
      { generationUnits: 12 },
    ]) {
      const revised = { ...sourceBudget, ...change };
      const commandId = randomUUID();
      await assert.rejects(
        store.configureBudget(token, commandId, revised),
        rejectedControlCommand("BUDGET_PROFILE_IMMUTABLE"),
      );
      assert.equal(await store.outcome(commandId, commandHash("configure_budget", revised)), null);
    }
    await store.configureBudget(token, randomUUID(), sourceBudget);
    assert.equal(compilePhysicalBudget(referenceSourceBudget).reserved, 63);
    const runtimeId = await fencer.runtimeId();
    async function createGeneration() {
      const generation = randomUUID();
      const credential = randomBytes(32).toString("hex");
      workerCredentials.set(generation, credential);
      const containerId = (
        await execute("docker", [
          "create",
          "--label",
          "org.pqe.project=progressive-query-engine",
          "--label",
          "org.pqe.role=pro-worker",
          "--label",
          `org.pqe.generation=${generation}`,
          "--label",
          `org.pqe.artifact=${artifactHash}`,
          "--restart",
          "no",
          "--network",
          "none",
          "--memory",
          "64m",
          "--cpus",
          "0.1",
          image,
          "node",
          "-e",
          "setInterval(()=>{},1000)",
        ])
      ).stdout.trim();
      const binding = { generation, runtimeId, containerId, artifactHash };
      containers.push(binding);
      const admission: GenerationAdmission = {
        id: generation,
        runtimeId,
        containerId,
        artifactHash,
        tokenHash: createHash("sha256").update(credential).digest("hex"),
        allocations: [{ serverId: source.serverId, units: 13 }],
      };
      return { binding, admission };
    }
    for (let index = 0; index < 3; index++) {
      const next = await createGeneration();
      const command = randomUUID();
      await store.admit(token, command, next.admission);
      generations.push(next.admission);
      // A committed-outcome lookup is read-only and does not repeat allocation or business work.
      assert.deepEqual(
        await store.outcome(command, commandHash("admit", next.admission)),
        next.admission,
      );
      await execute("docker", ["start", next.binding.containerId]);
    }
    const first = generations[0];
    const second = generations[1];
    const third = generations[2];
    assert.ok(first);
    assert.ok(second);
    assert.ok(third);
    await assertFencedTransition(store, token, randomUUID(), undefined);

    // Exercise command atomicity on an active generation before the orphan/fencing campaign.
    await store.renew(token);
    const thirdBinding = containers.find((binding) => binding.generation === third.id);
    assert.ok(thirdBinding);
    await store.bindBoot(token, randomUUID(), { ...thirdBinding, bootId: randomUUID() });
    const intentA = { generation: third.id, operationId: "cte-acquisition-a", sourceId: "data" };
    const intentB = { generation: third.id, operationId: "cte-acquisition-b", sourceId: "data" };
    const intentC = { generation: third.id, operationId: "cte-reused-resource", sourceId: "data" };
    const ledgerSchema = z.strictObject({
      operation_count: z.number().int().nonnegative(),
      operations: z.number().int().nonnegative(),
      resources: z.number().int().nonnegative(),
    });
    const readLedger = async () =>
      ledgerSchema.parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT operation_count,(SELECT count(*)::integer FROM pqe_control.operations WHERE generation=$1) AS operations,(SELECT count(*)::integer FROM pqe_control.resources WHERE generation=$1) AS resources FROM pqe_control.generations WHERE id=$1",
            values: [third.id],
          })
        ).rows[0],
      );
    const witnessControlLock = async (role: string, deadline: number) => {
      let blocked = false;
      while (performance.now() < deadline) {
        // The observer holds a transaction; refresh its cached activity snapshot, not counters.
        await admin.query("SELECT pg_stat_clear_snapshot()");
        blocked = z.boolean().parse(
          (
            await admin.query<Record<string, unknown>>({
              text: "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND state='active' AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid))>0) AS blocked",
              values: [role],
            })
          ).rows[0]?.blocked,
        );
        if (blocked) {
          break;
        }
        await pause(1);
      }
      assert.equal(
        blocked,
        true,
        "Both owned stores must reach the generation lock before release",
      );
    };
    const baseline = await readLedger();
    const beginCommandA = randomUUID();
    const receiptA = await store.begin(token, beginCommandA, intentA);
    undispatchedReceipts.push(receiptA);
    assert.deepEqual(await store.begin(token, beginCommandA, intentA), receiptA);
    const conflictingIntent = { ...intentA, operationId: "cte-conflicting-command-body" };
    await assert.rejects(
      store.begin(token, beginCommandA, conflictingIntent),
      rejectedControlCommand("IDEMPOTENCY_BODY_CONFLICT"),
    );
    const duplicateCommand = randomUUID();
    await assert.rejects(
      store.begin(token, duplicateCommand, intentA),
      rejectedControlCommand("OPERATION_INTENT_COUNTER_REJECTED"),
    );
    assert.deepEqual(
      await readLedger(),
      {
        operation_count: baseline.operation_count + 1,
        operations: baseline.operations + 1,
        resources: baseline.resources,
      },
      "A duplicate intent under a new command ID must roll back its counter and insert",
    );
    assert.equal(
      await store.outcome(duplicateCommand, commandHash("begin", intentA)),
      null,
      "A rejected duplicate intent must not publish a committed command outcome",
    );
    const receiptB = await store.begin(token, randomUUID(), intentB);
    undispatchedReceipts.push(receiptB);

    // Both durable intents precede two real, bounded, read-only source connections.
    const openSource = async () => {
      // Set before any checkout attempt: later failure can never claim no dispatch.
      sourceDispatchStarted = true;
      const client = new BoundedPostgresClient({
        ...(await connectionConfig("pg17", "pqe_pro_reader")),
        application_name: `pqe.pro.${third.id}`,
        connectionTimeoutMillis: 250,
        statement_timeout: 250,
        query_timeout: 500,
        options: "-c default_transaction_read_only=on",
      });
      sourceClients.add(client);
      await client.connect();
      const backend = z
        .strictObject({
          pid: z.number().int().positive(),
          backend_start: z.string().min(1).max(64),
        })
        .parse(
          (
            await client.query<Record<string, unknown>>(
              "SELECT pg_backend_pid() AS pid,backend_start::text AS backend_start FROM pg_stat_activity WHERE pid=pg_backend_pid()",
            )
          ).rows[0],
        );
      return {
        client,
        identity: {
          serverId: source.serverId,
          database: source.database,
          role: source.user,
          pid: backend.pid,
          backendStart: backend.backend_start,
          generation: third.id,
        },
      };
    };
    const sourceA = await openSource();
    const sourceB = await openSource();
    assert.notEqual(sourceA.identity.pid, sourceB.identity.pid);
    await store.renew(token);
    const acquiredCommandA = randomUUID();
    await store.acquired(token, acquiredCommandA, receiptA, sourceA.identity);
    const absentReceipt = { ...receiptB, operationId: "cte-operation-not-created" };
    const failedAcquisitionCommand = randomUUID();
    await assert.rejects(
      store.acquired(token, failedAcquisitionCommand, absentReceipt, sourceB.identity),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.cause instanceof Error &&
        error.cause.message === "OPERATION_ACQUISITION_FENCED",
    );
    assert.equal(
      await store.outcome(
        failedAcquisitionCommand,
        commandHash("acquired", { receipt: absentReceipt, identity: sourceB.identity }),
      ),
      null,
    );
    const count = z.number().int().nonnegative();
    assert.equal(
      count.parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.resources WHERE generation=$1 AND resource_hash=$2",
            values: [third.id, commandHash("resource", sourceB.identity)],
          })
        ).rows[0]?.count,
      ),
      0,
      "An acquisition updating no operation cannot register its distinct real backend",
    );
    for (const [identity, expected] of [
      [{ ...sourceB.identity, generation: first.id }, "FOREIGN_RESOURCE_GENERATION"],
      [{ ...sourceB.identity, serverId: randomUUID() }, "RESOURCE_OUTSIDE_GENERATION_BUDGET"],
    ] as const) {
      const command = randomUUID();
      await assert.rejects(
        store.acquired(token, command, receiptB, identity),
        (error: unknown) =>
          error instanceof AuthorityError &&
          error.disposition === "not_started" &&
          error.cause instanceof Error &&
          error.cause.message === expected,
      );
      assert.equal(
        await store.outcome(command, commandHash("acquired", { receipt: receiptB, identity })),
        null,
        "A foreign identity rejection must not leave a committed outcome",
      );
    }
    await assert.rejects(
      store.acquired(token, acquiredCommandA, receiptA, sourceB.identity),
      rejectedControlCommand("IDEMPOTENCY_BODY_CONFLICT"),
    );
    assert.equal((await readLedger()).resources, baseline.resources + 1);

    // Metadata reads have settled; A's idle connection can serve a later operation without new SQL.
    const settleCommandA = randomUUID();
    const settledReport = {
      state: "settled" as const,
      unknownRemoteOutcomes: 0,
    };
    await store.settle(token, settleCommandA, receiptA, {
      state: "settled",
      unknownRemoteOutcomes: 0,
    });
    await assert.rejects(
      store.settle(token, settleCommandA, receiptA, { state: "debt", unknownRemoteOutcomes: 0 }),
      rejectedControlCommand("IDEMPOTENCY_BODY_CONFLICT"),
    );
    await store.renew(token);
    const receiptC = await store.begin(token, randomUUID(), intentC);
    await store.acquired(token, randomUUID(), receiptC, sourceA.identity);
    const reused = z
      .strictObject({
        running: z.number().int().nonnegative(),
        matching_resources: z.number().int().nonnegative(),
      })
      .parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT (SELECT count(*)::integer FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2 AND phase='running' AND resource_identity=$3::jsonb) AS running,(SELECT count(*)::integer FROM pqe_control.resources WHERE generation=$1 AND resource_hash=$4) AS matching_resources",
            values: [
              third.id,
              receiptC.operationId,
              JSON.stringify(sourceA.identity),
              commandHash("resource", sourceA.identity),
            ],
          })
        ).rows[0],
      );
    assert.deepEqual(
      reused,
      { running: 1, matching_resources: 1 },
      "A resource conflict must preserve the existing row while advancing exactly one new operation",
    );
    await store.acquired(token, randomUUID(), receiptB, sourceB.identity);
    for (const receipt of [receiptB, receiptC]) {
      await store.settle(token, randomUUID(), receipt, {
        state: "settled",
        unknownRemoteOutcomes: 0,
      });
    }
    assert.deepEqual(await readLedger(), {
      operation_count: baseline.operation_count + 3,
      operations: baseline.operations + 3,
      resources: baseline.resources + 2,
    });
    const workerCredential = workerCredentials.get(third.id);
    const foreignCredential = workerCredentials.get(first.id);
    assert.ok(workerCredential);
    assert.ok(foreignCredential);
    const authenticatedReceipt = { ...intentA, operationId: "authenticated-owned-idle-reuse" };
    const authenticatedCommands: readonly AuthenticatedOperationCommand[] = [
      { kind: "begin", commandId: randomUUID(), body: authenticatedReceipt },
      {
        kind: "acquired",
        commandId: randomUUID(),
        body: { receipt: authenticatedReceipt, identity: sourceA.identity },
      },
      {
        kind: "settle",
        commandId: randomUUID(),
        body: { receipt: authenticatedReceipt, report: settledReport },
      },
    ];
    const generationFenced = (error: unknown) =>
      error instanceof AuthorityError &&
      error.disposition === "not_started" &&
      error.code === "GENERATION_FENCED";
    for (const command of authenticatedCommands) {
      for (const presented of ["invalid", foreignCredential]) {
        await assert.rejects(
          store.dispatchAuthenticatedOperation({ ...token, epoch: "0" }, command, presented),
          generationFenced,
        );
        assert.equal(
          await store.outcome(command.commandId, commandHash(command.kind, command.body)),
          null,
        );
      }
      await assert.rejects(
        store.dispatchAuthenticatedOperation({ ...token, epoch: "0" }, command, workerCredential),
        /STALE_AUTHORITY_EPOCH/u,
      );
      assert.deepEqual(
        await store.dispatchAuthenticatedOperation(token, command, workerCredential),
        command.kind === "begin" ? authenticatedReceipt : { committed: true },
      );
    }
    assert.deepEqual(await readLedger(), {
      operation_count: baseline.operation_count + 4,
      operations: baseline.operations + 4,
      resources: baseline.resources + 2,
    });
    const authenticatedBegin = authenticatedCommands[0];
    assert.ok(authenticatedBegin);
    await admin.query("BEGIN");
    try {
      const authorityLock = await admin.query({
        text: "SELECT epoch FROM pqe_control.authority WHERE singleton AND owner=$1 AND epoch=$2 FOR UPDATE",
        values: [token.owner, token.epoch],
      });
      assert.equal(authorityLock.rowCount, 1);
      await assert.rejects(
        store.dispatchAuthenticatedOperation(
          { ...token, epoch: "0" },
          authenticatedBegin,
          foreignCredential,
        ),
        generationFenced,
        "Invalid credentials must reject without waiting for the locked authority row",
      );
    } finally {
      await admin.query("ROLLBACK");
    }
    const originalCredentialHash = createHash("sha256").update(workerCredential).digest("hex");
    const revokedCredentialHash = createHash("sha256").update(foreignCredential).digest("hex");
    let revocationLock = false;
    let revocationCommitted = false;
    let pendingReplay: Promise<unknown> | undefined;
    try {
      await admin.query("BEGIN");
      revocationLock = true;
      const changed = await admin.query({
        text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
        values: [third.id, revokedCredentialHash, originalCredentialHash],
      });
      assert.equal(changed.rowCount, 1, "Only the exact owned credential fixture may change");
      pendingReplay = store.dispatchAuthenticatedOperation(
        token,
        authenticatedBegin,
        workerCredential,
      );
      void pendingReplay.catch(() => undefined);
      await witnessControlLock(config.user, performance.now() + 150);
      await admin.query("COMMIT");
      revocationLock = false;
      revocationCommitted = true;
      await assert.rejects(pendingReplay, generationFenced);
    } finally {
      if (revocationLock) {
        await admin.query("ROLLBACK");
      }
      await Promise.allSettled(pendingReplay ? [pendingReplay] : []);
      if (revocationCommitted) {
        const restored = await admin.query({
          text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
          values: [third.id, originalCredentialHash, revokedCredentialHash],
        });
        assert.equal(restored.rowCount, 1, "Restore only the exact owned credential fixture value");
      }
    }
    assert.deepEqual(await readLedger(), {
      operation_count: baseline.operation_count + 4,
      operations: baseline.operations + 4,
      resources: baseline.resources + 2,
    });
    for (const client of [sourceA.client, sourceB.client]) {
      await client.end();
      sourceClients.delete(client);
    }
    await store.renew(token);

    const capacityBaseline = await readLedger();
    const capacityBudgets = snapshotSchema.parse(await store.snapshot()).budgets;
    const capacityReceipts: OperationReceipt[] = [];
    const contenders: {
      command: string;
      intent: typeof intentA;
      promise: Promise<OperationReceipt>;
    }[] = [];
    let locked = false;
    try {
      // These metadata-only intents never dispatch source I/O; the test owns their settlement.
      for (let index = 0; index < 5; index++) {
        capacityReceipts.push(
          await store.begin(token, randomUUID(), {
            ...intentA,
            operationId: `snapshot-capacity-${index}`,
          }),
        );
      }
      await admin.query("BEGIN");
      locked = true;
      await admin.query({
        text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
        values: [third.id],
      });
      const witnessDeadline = performance.now() + 150;
      for (const [index, contenderStore] of [store, otherStore].entries()) {
        const command = randomUUID();
        const intent = { ...intentA, operationId: `snapshot-capacity-contender-${index}` };
        const promise = contenderStore.begin(token, command, intent);
        // Observe rejection immediately, while retaining the original promise for settlement checks.
        void promise.catch(() => undefined);
        contenders.push({ command, intent, promise });
        await witnessControlLock(index === 0 ? config.user : secondConfig.user, witnessDeadline);
      }
      await admin.query("COMMIT");
      locked = false;
      const outcomes = await Promise.allSettled(contenders.map((contender) => contender.promise));
      assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
      assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
      for (const [index, outcome] of outcomes.entries()) {
        const contender = contenders[index];
        assert.ok(contender);
        const recorded: unknown = await store.outcome(
          contender.command,
          commandHash("begin", contender.intent),
        );
        if (outcome.status === "fulfilled") {
          assert.deepEqual(recorded, outcome.value);
        } else {
          const error: unknown = outcome.reason;
          assert.ok(error instanceof AuthorityError);
          assert.equal(error.disposition, "not_started");
          assert.equal(error.code, "OVERLOADED");
          assert.equal(recorded, null, "The seventh intent must leave no partial outcome");
        }
      }
      assert.deepEqual(await readLedger(), {
        operation_count: capacityBaseline.operation_count + 6,
        operations: capacityBaseline.operations + 6,
        resources: capacityBaseline.resources,
      });
      assert.equal(
        count.parse(
          (
            await admin.query<Record<string, unknown>>({
              text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1 AND source_id='data' AND phase<>'settled'",
              values: [third.id],
            })
          ).rows[0]?.count,
        ),
        6,
        "The independent ledger must contain exactly six unsettled intents after the lock race",
      );
      assert.deepEqual(snapshotSchema.parse(await store.snapshot()).budgets, capacityBudgets);
    } finally {
      if (locked) {
        await admin.query("ROLLBACK");
      }
      const outcomes = await Promise.allSettled(contenders.map((contender) => contender.promise));
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          capacityReceipts.push(outcome.value);
        }
      }
      for (const receipt of capacityReceipts) {
        // Positive test ownership proves these metadata-only intents never acquired a resource.
        await store.settle(token, randomUUID(), receipt, settledReport);
      }
    }
    assert.equal(
      count.parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1 AND phase<>'settled'",
            values: [third.id],
          })
        ).rows[0]?.count,
      ),
      0,
      "Every positively owned metadata-only intent must settle before the orphan campaign",
    );
    await store.renew(token);

    for (const conflict of [false, true]) {
      const beforeRace = await readLedger();
      const command = randomUUID();
      const left = {
        ...intentA,
        operationId: `snapshot-replay-${conflict ? "conflict" : "matching"}`,
      };
      const right = conflict ? { ...left, operationId: `${left.operationId}-other` } : left;
      const race: Promise<OperationReceipt>[] = [];
      let replayLock = false;
      try {
        await admin.query("BEGIN");
        replayLock = true;
        await admin.query({
          text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
          values: [third.id],
        });
        const witnessDeadline = performance.now() + 150;
        const firstCall = store.begin(token, command, left);
        void firstCall.catch(() => undefined);
        race.push(firstCall);
        await witnessControlLock(config.user, witnessDeadline);
        const secondCall = otherStore.begin(token, command, right);
        void secondCall.catch(() => undefined);
        race.push(secondCall);
        await witnessControlLock(secondConfig.user, witnessDeadline);
        await admin.query("COMMIT");
        replayLock = false;
        const results = await Promise.allSettled(race);
        assert.equal(
          results.filter((result) => result.status === "fulfilled").length,
          conflict ? 1 : 2,
        );
        const successful = results.filter((result) => result.status === "fulfilled");
        const winner = successful[0];
        assert.ok(winner);
        for (const result of successful) {
          assert.deepEqual(result.value, winner.value);
        }
        for (const result of results) {
          if (result.status === "rejected") {
            const error: unknown = result.reason;
            assert.ok(error instanceof AuthorityError);
            assert.equal(error.disposition, "not_started");
            assert.ok(error.cause instanceof Error);
            assert.equal(error.cause.message, "IDEMPOTENCY_BODY_CONFLICT");
          }
        }
        assert.deepEqual(await readLedger(), {
          operation_count: beforeRace.operation_count + 1,
          operations: beforeRace.operations + 1,
          resources: beforeRace.resources,
        });
        assert.equal(
          count.parse(
            (
              await admin.query<Record<string, unknown>>({
                text: "SELECT count(*)::integer AS count FROM pqe_control.outcomes WHERE command_id=$1",
                values: [command],
              })
            ).rows[0]?.count,
          ),
          1,
          "Concurrent command bodies must commit exactly one mutation outcome",
        );
        assert.deepEqual(snapshotSchema.parse(await store.snapshot()).budgets, capacityBudgets);
      } finally {
        if (replayLock) {
          await admin.query("ROLLBACK");
        }
        const results = await Promise.allSettled(race);
        // A matching replay returns the same receipt twice; settlement itself is not replayed.
        const successful = results.find((result) => result.status === "fulfilled");
        if (successful?.status === "fulfilled") {
          await store.settle(token, randomUUID(), successful.value, settledReport);
        }
      }
      await store.renew(token);
    }

    // One command UUID is global even when both generation scopes are valid and active.
    {
      for (const admission of [first, second]) {
        const binding = containers.find((entry) => entry.generation === admission.id);
        assert.ok(binding);
        await store.bindBoot(token, randomUUID(), { ...binding, bootId: randomUUID() });
      }

      const command = randomUUID();
      const left = {
        generation: first.id,
        operationId: "cross-generation-command-left",
        sourceId: "data",
      };
      const right = {
        generation: second.id,
        operationId: "cross-generation-command-right",
        sourceId: "data",
      };
      const readCounts = async () =>
        z
          .array(z.strictObject({ id: z.uuid(), operation_count: z.number().int() }))
          .length(2)
          .parse(
            (
              await admin.query<Record<string, unknown>>({
                text: "SELECT id::text,operation_count FROM pqe_control.generations WHERE id=ANY($1::uuid[]) ORDER BY id",
                values: [[first.id, second.id]],
              })
            ).rows,
          );
      const before = await readCounts();
      const race: Promise<OperationReceipt>[] = [];
      let commandHeld = false;

      try {
        await admin.query("BEGIN");
        commandHeld = true;
        await admin.query({ ...controlCommandLockQuery, values: [command] });
        const witnessDeadline = performance.now() + 150;
        const leftCall = store.begin(token, command, left);
        void leftCall.catch(() => undefined);
        race.push(leftCall);
        await witnessControlLock(config.user, witnessDeadline);
        const rightCall = otherStore.begin(token, command, right);
        void rightCall.catch(() => undefined);
        race.push(rightCall);
        await witnessControlLock(secondConfig.user, witnessDeadline);
        await admin.query("COMMIT");
        commandHeld = false;

        const results = await Promise.allSettled(race);
        const winners = results.filter((result) => result.status === "fulfilled");
        assert.equal(winners.length, 1);
        const winner = winners[0];
        assert.ok(winner);
        assert.equal(results.filter((result) => result.status === "rejected").length, 1);
        for (const result of results) {
          if (result.status === "rejected") {
            assert.equal(rejectedControlCommand("IDEMPOTENCY_BODY_CONFLICT")(result.reason), true);
          }
        }

        const after = await readCounts();
        assert.deepEqual(
          after,
          before.map((row) => ({
            ...row,
            operation_count: row.operation_count + (row.id === winner.value.generation ? 1 : 0),
          })),
        );
        const outcome = (
          await admin.query<Record<string, unknown>>({
            text: "SELECT scope_generation::text FROM pqe_control.outcomes WHERE command_id=$1",
            values: [command],
          })
        ).rows;
        assert.deepEqual(outcome, [{ scope_generation: winner.value.generation }]);
        assert.deepEqual(snapshotSchema.parse(await store.snapshot()).budgets, capacityBudgets);
      } finally {
        if (commandHeld) {
          await admin.query("ROLLBACK");
        }
        const results = await Promise.allSettled(race);
        const settled = new Set<string>();
        for (const result of results) {
          if (result.status === "fulfilled") {
            const identity = JSON.stringify(result.value);
            if (settled.has(identity)) {
              continue;
            }

            settled.add(identity);
            await store.settle(token, randomUUID(), result.value, settledReport);
          }
        }
      }
      await store.renew(token);
    }

    const firstCredential = workerCredentials.get(first.id);
    const secondCredential = workerCredentials.get(second.id);
    assert.ok(firstCredential && secondCredential);
    assert.ok(store && otherStore);
    await runCrossGenerationWritePairNative({
      context: t,
      stores: [store, otherStore],
      roles: [config.user, secondConfig.user],
      token,
      scopes: [
        { id: first.id, credential: firstCredential },
        { id: second.id, credential: secondCredential },
      ],
      observer: admin,
    });

    // Known source metadata must survive a rejected acquisition acknowledgement.
    const recoveryReceipt = await store.begin(token, randomUUID(), {
      generation: third.id,
      operationId: "settlement-recovers-known-postgres-identity",
      sourceId: "data",
    });
    const recoveredSource = await openSource();
    const recoveryAcquisitionCommand = randomUUID();
    let acquisitionLock = false;
    let rejectedAcquisition: Promise<void> | undefined;
    try {
      await admin.query("BEGIN");
      acquisitionLock = true;
      await admin.query({
        text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
        values: [third.id],
      });
      rejectedAcquisition = store.acquired(
        token,
        recoveryAcquisitionCommand,
        recoveryReceipt,
        recoveredSource.identity,
      );
      void rejectedAcquisition.catch(() => undefined);
      await witnessControlLock(config.user, performance.now() + 150);
      await assert.rejects(
        rejectedAcquisition,
        (error: unknown) =>
          error instanceof AuthorityError &&
          error.disposition === "not_started" &&
          error.cause instanceof Error &&
          Reflect.get(error.cause, "code") === "57014",
        "The unchanged control statement timeout must reject the blocked acquisition before commit",
      );
    } finally {
      if (acquisitionLock) {
        await admin.query("ROLLBACK");
      }
      await Promise.allSettled(rejectedAcquisition ? [rejectedAcquisition] : []);
    }
    const recoveredOperationSchema = z.strictObject({
      phase: z.string(),
      resource_identity: z.record(z.string(), z.union([z.string(), z.number()])).nullable(),
      unknown_remote_outcomes: z.number().int().nonnegative(),
    });
    const readRecoveredOperation = async () =>
      recoveredOperationSchema.parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT phase,resource_identity,unknown_remote_outcomes FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
            values: [third.id, recoveryReceipt.operationId],
          })
        ).rows[0],
      );
    assert.deepEqual(await readRecoveredOperation(), {
      phase: "acquiring",
      resource_identity: null,
      unknown_remote_outcomes: 0,
    });
    assert.equal(
      await store.outcome(
        recoveryAcquisitionCommand,
        commandHash("acquired", { receipt: recoveryReceipt, identity: recoveredSource.identity }),
      ),
      null,
    );
    const identityRecoveryBaseline = await readLedger();
    for (const [identity, expected] of [
      [{ ...recoveredSource.identity, generation: first.id }, "FOREIGN_RESOURCE_GENERATION"],
      [
        { ...recoveredSource.identity, serverId: randomUUID() },
        "RESOURCE_OUTSIDE_GENERATION_BUDGET",
      ],
      [{ generation: third.id, providerId: randomUUID() }, "RESOURCE_OUTSIDE_GENERATION_BUDGET"],
    ] as const) {
      const commandId = randomUUID();
      const report = {
        state: "debt" as const,
        unknownRemoteOutcomes: 0,
        resourceIdentity: identity,
      };
      await assert.rejects(
        store.settle(token, commandId, recoveryReceipt, report),
        (error: unknown) =>
          error instanceof AuthorityError &&
          error.disposition === "not_started" &&
          error.cause instanceof Error &&
          error.cause.message === expected,
      );
      assert.equal(
        await store.outcome(commandId, commandHash("settle", { receipt: recoveryReceipt, report })),
        null,
      );
      assert.deepEqual(await readLedger(), identityRecoveryBaseline);
    }
    const oversizedIdentity = {
      ...recoveredSource.identity,
      ...Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [`detail${index}`, "x".repeat(240)]),
      ),
    };
    await assert.rejects(
      store.settle(token, randomUUID(), recoveryReceipt, {
        state: "debt",
        unknownRemoteOutcomes: 0,
        resourceIdentity: oversizedIdentity,
      }),
      /RESOURCE_IDENTITY_LIMIT/u,
    );
    const identityRecoveryCommand: AuthenticatedOperationCommand = {
      kind: "settle",
      commandId: randomUUID(),
      body: {
        receipt: recoveryReceipt,
        report: {
          state: "debt",
          unknownRemoteOutcomes: 0,
          resourceIdentity: recoveredSource.identity,
        },
      },
    };
    for (const presented of ["invalid", foreignCredential]) {
      await assert.rejects(
        store.dispatchAuthenticatedOperation(
          { ...token, epoch: "0" },
          identityRecoveryCommand,
          presented,
        ),
        generationFenced,
      );
    }
    await assert.rejects(
      store.dispatchAuthenticatedOperation(
        { ...token, epoch: "0" },
        identityRecoveryCommand,
        workerCredential,
      ),
      /STALE_AUTHORITY_EPOCH/u,
    );
    assert.deepEqual(await readLedger(), identityRecoveryBaseline);
    await store.renew(token);
    await store.dispatchAuthenticatedOperation(token, identityRecoveryCommand, workerCredential);
    assert.deepEqual(await readRecoveredOperation(), {
      phase: "debt",
      resource_identity: recoveredSource.identity,
      unknown_remote_outcomes: 0,
    });
    const recoveredLedger = await readLedger();
    assert.deepEqual(recoveredLedger, {
      ...identityRecoveryBaseline,
      resources: identityRecoveryBaseline.resources + 1,
    });
    assert.equal(
      count.parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.resources WHERE generation=$1 AND resource_hash=$2 AND identity=$3::jsonb",
            values: [
              third.id,
              commandHash("resource", recoveredSource.identity),
              JSON.stringify(recoveredSource.identity),
            ],
          })
        ).rows[0]?.count,
      ),
      1,
    );
    await store.dispatchAuthenticatedOperation(token, identityRecoveryCommand, workerCredential);
    assert.deepEqual(
      await readLedger(),
      recoveredLedger,
      "A settlement replay must not insert another resource",
    );
    await assert.rejects(
      store.dispatchAuthenticatedOperation(
        token,
        {
          ...identityRecoveryCommand,
          body: {
            receipt: recoveryReceipt,
            report: {
              state: "debt",
              unknownRemoteOutcomes: 0,
              resourceIdentity: {
                ...recoveredSource.identity,
                pid: recoveredSource.identity.pid + 100000,
              },
            },
          },
        },
        workerCredential,
      ),
      rejectedControlCommand("IDEMPOTENCY_BODY_CONFLICT"),
    );
    await assert.rejects(
      store.settle(token, randomUUID(), recoveryReceipt, {
        state: "settled",
        unknownRemoteOutcomes: 0,
        resourceIdentity: {
          ...recoveredSource.identity,
          pid: recoveredSource.identity.pid + 100000,
        },
      }),
      rejectedControlCommand("RESOURCE_IDENTITY_CONFLICT"),
    );
    assert.deepEqual(await readRecoveredOperation(), {
      phase: "debt",
      resource_identity: recoveredSource.identity,
      unknown_remote_outcomes: 0,
    });
    assert.equal(
      await probe.verify(recoveredSource.identity),
      false,
      "Known debt cannot retire while its exact original backend remains alive",
    );
    await recoveredSource.client.end();
    sourceClients.delete(recoveredSource.client);
    assert.equal(await probe.verify(recoveredSource.identity), true);

    // A terminal operation also retains its known backend for whole-generation retirement.
    const terminalReceipt = await store.begin(token, randomUUID(), {
      generation: third.id,
      operationId: "settled-known-postgres-without-acquired-ack",
      sourceId: "data",
    });
    const terminalSource = await openSource();
    const terminalBaseline = await readLedger();
    await store.settle(token, randomUUID(), terminalReceipt, {
      state: "settled",
      unknownRemoteOutcomes: 0,
      resourceIdentity: terminalSource.identity,
    });
    assert.equal((await readLedger()).resources, terminalBaseline.resources + 1);
    assert.equal(await probe.verify(terminalSource.identity), false);
    const compatibleIdentities: readonly Readonly<Record<string, string | number>>[] = [
      { generation: third.id, operationId: "owned-local-io-metadata", capacityScope: "local_io" },
      { opaqueOperation: "owned-metadata-only-no-source-dispatch" },
    ];
    for (const identity of compatibleIdentities) {
      const receipt = await store.begin(token, randomUUID(), {
        generation: third.id,
        operationId: randomUUID(),
        sourceId: "owned-metadata-only",
      });
      // Test ownership proves no physical dispatch; generic identities remain compatible.
      await store.settle(token, randomUUID(), receipt, {
        state: "settled",
        unknownRemoteOutcomes: 0,
        resourceIdentity: identity,
      });
    }
    await store.renew(token);

    const replacement = await createGeneration();
    await assert.rejects(
      store.admit(token, randomUUID(), replacement.admission),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "OVERLOADED" &&
        error.cause instanceof Error &&
        error.cause.message === "GENERATION_SLOTS_EXHAUSTED",
    );
    await store.transition(token, randomUUID(), first.id, "orphan");
    await store.admit(token, randomUUID(), replacement.admission);
    generations.push(replacement.admission);
    await execute("docker", ["start", replacement.binding.containerId]);
    assert.equal(sourceReservation(await store.snapshot(), source.serverId), 52);
    const extra = { ...replacement.admission, id: randomUUID(), containerId: "a".repeat(64) };
    await store.transition(token, randomUUID(), second.id, "orphan");
    await assert.rejects(
      store.admit(token, randomUUID(), extra),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "OVERLOADED" &&
        error.cause instanceof Error &&
        error.cause.message === "GENERATION_SLOTS_EXHAUSTED",
    );
    await store.renew(token);
    await store.transition(token, randomUUID(), third.id, "draining");
    // A verified container exit cannot retire a generation with an independently live backend.
    const thirdReceipt = await fencer.fence(thirdBinding);
    receipts.set(third.id, thirdReceipt);
    assert.equal(await probe.verify(terminalSource.identity), false);
    await assert.rejects(store.retire(token, randomUUID(), thirdReceipt), {
      message: "SOURCE_SETTLEMENT_UNCONFIRMED",
    });
    assert.equal(sourceReservation(await store.snapshot(), source.serverId), 52);
    await terminalSource.client.end();
    sourceClients.delete(terminalSource.client);
    await store.renew(token);
    const replayBaseline = await readLedger();
    assert.deepEqual(await store.begin(token, beginCommandA, intentA), receiptA);
    await store.acquired(token, acquiredCommandA, receiptA, sourceA.identity);
    await store.settle(token, settleCommandA, receiptA, settledReport);
    for (const command of authenticatedCommands) {
      assert.deepEqual(
        await store.dispatchAuthenticatedOperation(token, command, workerCredential),
        command.kind === "begin" ? authenticatedReceipt : { committed: true },
      );
    }
    assert.deepEqual(await readLedger(), replayBaseline);
    const drainingCommand = randomUUID();
    const drainingIntent = { ...intentA, operationId: "must-not-begin-while-draining" };
    await assert.rejects(store.begin(token, drainingCommand, drainingIntent), /GENERATION_FENCED/u);
    assert.equal(await store.outcome(drainingCommand, commandHash("begin", drainingIntent)), null);
    const repeatedSettlement = randomUUID();
    await assert.rejects(
      store.settle(token, repeatedSettlement, receiptA, settledReport),
      rejectedControlCommand("OPERATION_SETTLEMENT_REJECTED"),
    );
    assert.equal(
      await store.outcome(
        repeatedSettlement,
        commandHash("settle", { receipt: receiptA, report: settledReport }),
      ),
      null,
    );
    assert.deepEqual(await readLedger(), replayBaseline);
    const before = snapshotSchema.parse(await store.snapshot());
    await guardProfile("control");
    await admin.query(
      "UPDATE pqe_control.authority SET lease_until=clock_timestamp()-interval '1 second' WHERE singleton",
    );
    const successor = await stores[1]?.elect(randomUUID());
    assert.ok(successor);
    await assert.rejects(
      store.transition(token, randomUUID(), second.id, "draining"),
      /STALE_AUTHORITY_EPOCH/u,
    );
    await assert.rejects(store.begin(token, beginCommandA, intentA), /STALE_AUTHORITY_EPOCH/u);
    await assert.rejects(
      store.acquired(token, acquiredCommandA, receiptA, sourceA.identity),
      /STALE_AUTHORITY_EPOCH/u,
    );
    await assert.rejects(
      store.settle(token, settleCommandA, receiptA, settledReport),
      /STALE_AUTHORITY_EPOCH/u,
    );
    assert.deepEqual(await readLedger(), replayBaseline);
    token = successor;
    assert.deepEqual(snapshotSchema.parse(await store.snapshot()).budgets, before.budgets);
    await store.resign(token);
    assert.deepEqual(snapshotSchema.parse(await store.snapshot()).budgets, before.budgets);
    const afterDrain = await store.elect(randomUUID());
    assert.ok(
      afterDrain,
      "A drained coordinator relinquishes authority without a timer or budget release",
    );
    await assert.rejects(store.renew(token), /STALE_AUTHORITY_EPOCH/u);
    token = afterDrain;
    const operation = {
      generation: first.id,
      operationId: "unidentified-fixture-intent",
      sourceId: "data",
    };
    // This operation is a metadata-only latch: no source acquisition or dispatch is performed.
    await store.bindBoot(token, randomUUID(), { ...replacement.binding, bootId: randomUUID() });
    await store.begin(token, randomUUID(), { ...operation, generation: replacement.admission.id });
    const replacementReceipt = await fencer.fence(replacement.binding);
    receipts.set(replacement.admission.id, replacementReceipt);
    await assert.rejects(
      store.retire(token, randomUUID(), replacementReceipt),
      /UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED/u,
    );
    await assert.rejects(
      store.retire(token, randomUUID(), { ...replacementReceipt, containerId: "b".repeat(64) }),
      /UNTRUSTED_RUNTIME_RECEIPT/u,
    );
    await assert.rejects(
      store.retire(token, randomUUID(), {
        ...replacementReceipt,
        proof: replacementReceipt.proof.slice(0, -8) + "abcdefgh",
      }),
      /UNTRUSTED_RUNTIME_RECEIPT/u,
    );
    assert.equal(sourceReservation(await store.snapshot(), source.serverId), 52);
    // Fixture ownership proves dispatch never happened; this is not time-based debt clearing.
    await store.settle(
      token,
      randomUUID(),
      { ...operation, generation: replacement.admission.id },
      { state: "settled", unknownRemoteOutcomes: 0 },
    );
    const settledVersion = (
      await admin.query<Record<string, unknown>>({
        text: "SELECT xmin::text AS version FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
        values: [replacement.admission.id, operation.operationId],
      })
    ).rows[0]?.version;
    assert.equal(typeof settledVersion, "string");
    // G4-03: a generation left in the fenced state still retires with its verified receipt.
    const fencedGeneration = containers[0]?.generation;
    assert.ok(fencedGeneration);
    assert.equal(
      (
        await admin.query({
          text: "UPDATE pqe_control.generations SET state='fenced' WHERE id=$1 AND state<>'retired'",
          values: [fencedGeneration],
        })
      ).rowCount,
      1,
    );
    await assertFencedTransition(store, token, fencedGeneration, "fenced");
    for (const binding of containers) {
      await store.renew(token);
      const receipt = receipts.get(binding.generation) ?? (await fencer.fence(binding));
      receipts.set(binding.generation, receipt);
      await store.retire(token, randomUUID(), receipt);
    }
    const final = snapshotSchema.parse(await store.snapshot());
    await assertFencedTransition(store, token, fencedGeneration, "retired");
    assert.equal(sourceReservation(await store.snapshot(), source.serverId), 0);
    assert.ok(final.generations.every((generation) => generation.state === "retired"));
    assert.ok(final.operations.every((operation) => operation.phase === "settled"));
    assert.deepEqual(
      await readRecoveredOperation(),
      {
        phase: "settled",
        resource_identity: recoveredSource.identity,
        unknown_remote_outcomes: 0,
      },
      "Trusted runtime fencing plus exact backend absence must make the recovered debt retireable",
    );
    const retiredVersion = (
      await admin.query<Record<string, unknown>>({
        text: "SELECT xmin::text AS version FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
        values: [replacement.admission.id, operation.operationId],
      })
    ).rows[0]?.version;
    assert.equal(
      retiredVersion,
      settledVersion,
      "Retirement must not rewrite already settled history",
    );
    assert.deepEqual(await store.begin(token, beginCommandA, intentA), receiptA);
    await store.acquired(token, acquiredCommandA, receiptA, sourceA.identity);
    await store.settle(token, settleCommandA, receiptA, settledReport);
    for (const command of authenticatedCommands) {
      await assert.rejects(
        store.dispatchAuthenticatedOperation({ ...token, epoch: "0" }, command, workerCredential),
        generationFenced,
      );
    }
    assert.deepEqual(await readLedger(), replayBaseline);
    await store.resign(token);
  } catch (error) {
    failures.push(error);
  } finally {
    const cleanupStore = stores[0];
    let undispatchedCleanupConfirmed = false;
    const settledWithoutDispatch: string[] = [];
    const retiredWithoutDispatch: string[] = [];

    if (!sourceDispatchStarted && token && cleanupStore) {
      try {
        assert.equal(sourceClients.size, 0);
        await cleanupStore.renew(token);

        for (const receipt of undispatchedReceipts) {
          await cleanupStore.settle(token, randomUUID(), receipt, {
            state: "settled",
            unknownRemoteOutcomes: 0,
          });
          settledWithoutDispatch.push(receipt.operationId);
        }

        undispatchedCleanupConfirmed = true;
      } catch (error) {
        failures.push(error);
      }
    }

    const sourceClosure = await Promise.allSettled(
      [...sourceClients].map((client) => client.end()),
    );
    for (const result of sourceClosure) {
      if (result.status === "rejected") {
        const reason: unknown = result.reason;
        failures.push(reason);
      }
    }
    for (const binding of containers) {
      if (!receipts.has(binding.generation)) {
        try {
          receipts.set(binding.generation, await fencer.fence(binding));
        } catch (error) {
          failures.push(error);
        }
      }

      if (
        undispatchedCleanupConfirmed &&
        token &&
        cleanupStore &&
        generations.some((generation) => generation.id === binding.generation)
      ) {
        try {
          const receipt = receipts.get(binding.generation);
          assert.ok(receipt);
          await cleanupStore.retire(token, randomUUID(), receipt);
          retiredWithoutDispatch.push(binding.generation);
        } catch (error) {
          failures.push(error);
        }
      }
    }

    if (!sourceDispatchStarted) {
      t.diagnostic(
        JSON.stringify({
          scope: "Fixture-owned cleanup before the first physical source attempt only",
          sourceDispatchStarted,
          settledWithoutDispatch,
          retiredWithoutDispatch,
          originalFailurePreserved: failures.length > 0,
        }),
      );
    }

    const releases = await Promise.allSettled([
      ...stores.map((store) => store.close()),
      probe.close(),
      admin.end(),
    ]);
    for (const result of releases) {
      if (result.status === "rejected") {
        const reason: unknown = result.reason;
        failures.push(reason);
      }
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, "COORDINATION_QUALIFICATION_FAILED", { cause: failures[0] });
  }
});
