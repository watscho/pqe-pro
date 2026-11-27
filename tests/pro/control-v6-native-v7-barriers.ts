import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type { AuthorityToken } from "../../src/execution/application/distributed-ports.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import { commandHash } from "../../src/execution/infrastructure/coordination/command-hash.ts";
import { controlCommandLockQuery } from "../../src/execution/infrastructure/coordination/command-lock.ts";
import { controlOperationV8Queries } from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import type { GuardedControlV6NativeFixture } from "./control-v6-native-scenarios.ts";
import type { RetiredLegacyReplay } from "./control-v6-native-barriers.ts";

const waitersSchema = z
  .array(
    z.strictObject({
      pid: z.number().int().positive(),
      blockers: z.array(z.number().int().positive()),
      advisory: z.boolean(),
      kind: z.enum(["begin", "acquired", "settle", "lookup", "command", "generation", "other"]),
    }),
  )
  .max(2);
type Waiter = z.infer<typeof waitersSchema>[number];
type MetadataIdentity = Readonly<Record<string, string | number>>;

interface MetadataCase {
  own<T>(promise: Promise<T>): Promise<T>;
  track(receipt: OperationReceipt): OperationReceipt;
  begin(source: string): Promise<OperationReceipt>;
  transaction(): Promise<void>;
  release(command?: "COMMIT" | "ROLLBACK"): Promise<void>;
}

type OwnedResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

function completeOwnedResult<T>(
  result: OwnedResult<T>,
  cleanupFailures: readonly unknown[],
  message: string,
): T {
  if (!result.ok) {
    if (cleanupFailures.length > 0) {
      throw new AggregateError([result.error, ...cleanupFailures], message, {
        cause: result.error,
      });
    }
    throw result.error;
  }

  if (cleanupFailures.length === 1) {
    throw cleanupFailures[0];
  }
  if (cleanupFailures.length > 1) {
    throw new AggregateError(cleanupFailures, message, { cause: cleanupFailures[0] });
  }

  return result.value;
}

function rejected(code: AuthorityError["code"], reason?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof AuthorityError);
    assert.equal(error.disposition, "not_started");
    assert.equal(error.code, code);
    if (reason !== undefined) {
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, reason);
    }
    return true;
  };
}

async function waitFor(
  f: GuardedControlV6NativeFixture,
  accepts: (rows: readonly Waiter[]) => boolean,
) {
  const deadline = performance.now() + 150;
  while (performance.now() < deadline) {
    const rows = waitersSchema.parse(
      (
        await f.observer.query<Record<string, unknown>>({
          text: `SELECT a.pid,pg_blocking_pids(a.pid) AS blockers,
        EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='advisory' AND NOT l.granted) AS advisory,
        CASE
          WHEN a.query LIKE 'SELECT * FROM pqe_control.operation_begin_v8%' THEN 'begin'
          WHEN a.query LIKE 'SELECT * FROM pqe_control.operation_acquired_v8%' THEN 'acquired'
          WHEN a.query LIKE 'SELECT * FROM pqe_control.operation_settle_v8%' THEN 'settle'
          WHEN a.query LIKE 'SELECT * FROM pqe_control.outcome_lookup_v2%' THEN 'lookup'
          WHEN a.query LIKE 'SELECT locked FROM pqe_control.command_lock_v1%' THEN 'command'
          WHEN a.query LIKE 'SELECT state,runtime_id,container_id,artifact_hash,operation_count,boot_id FROM pqe_control.generations%' THEN 'generation'
          ELSE 'other' END AS kind
        FROM pg_stat_activity a WHERE a.datname=$1 AND a.usename=$2
          AND a.application_name='pqe.pro.control' AND a.state='active' AND a.wait_event_type='Lock'
        ORDER BY a.pid`,
          values: [f.config.database, f.config.user],
        })
      ).rows,
    );
    if (accepts(rows)) {
      return rows;
    }
    await pause(1);
  }
  assert.fail(
    "Observe the original callers and positive PostgreSQL blocking identities before release",
  );
}

function blockedByOwner(
  rows: readonly Waiter[],
  f: GuardedControlV6NativeFixture,
  kind: Waiter["kind"],
) {
  return rows.some((row) => row.kind === kind && row.blockers.includes(f.lockOwnerPid));
}

async function counts(f: GuardedControlV6NativeFixture) {
  return z
    .strictObject({
      operations: z.number().int(),
      outcomes: z.number().int(),
      operation_count: z.number().int(),
    })
    .parse(
      (
        await f.observer.query<Record<string, unknown>>({
          text: `SELECT operation_count,
        (SELECT count(*)::integer FROM pqe_control.operations WHERE generation=$1) AS operations,
        (SELECT count(*)::integer FROM pqe_control.outcomes WHERE scope_generation=$1) AS outcomes
        FROM pqe_control.generations WHERE id=$1`,
          values: [f.binding.generation],
        })
      ).rows[0],
    );
}

async function operation(f: GuardedControlV6NativeFixture, receipt: OperationReceipt) {
  return z
    .strictObject({
      phase: z.enum(["acquiring", "running", "debt", "settled"]),
      resource_identity: z.unknown(),
      row_hash: z.string(),
      xmin: z.string(),
    })
    .parse(
      (
        await f.observer.query<Record<string, unknown>>({
          text: "SELECT phase,resource_identity,md5(row_to_json(o)::text) AS row_hash,xmin::text FROM pqe_control.operations o WHERE generation=$1 AND operation_id=$2",
          values: [receipt.generation, receipt.operationId],
        })
      ).rows[0],
    );
}

async function outcome(f: GuardedControlV6NativeFixture, commandId: string) {
  return (
    await f.observer.query<Record<string, unknown>>({
      text: "SELECT md5(row_to_json(o)::text) AS row_hash,xmin::text FROM pqe_control.outcomes o WHERE command_id=$1",
      values: [commandId],
    })
  ).rows[0];
}

async function metadataCase<T>(
  f: GuardedControlV6NativeFixture,
  run: (owner: MetadataCase) => Promise<T>,
) {
  await f.renewAtBoundary();
  const originals = new Set<Promise<unknown>>();
  const receipts = new Map<string, OperationReceipt>();
  let held = false;
  const owner: MetadataCase = {
    own<TValue>(promise: Promise<TValue>) {
      originals.add(promise);
      void promise.catch(() => undefined);
      return promise;
    },
    track(receipt) {
      assert.equal(receipt.generation, f.binding.generation);
      assert.match(receipt.sourceId, /^v7\.native\./u);
      receipts.set(receipt.operationId, receipt);
      return receipt;
    },
    async begin(sourceId) {
      return await owner.own(
        f.store
          .begin(f.token, randomUUID(), {
            generation: f.binding.generation,
            operationId: randomUUID(),
            sourceId,
          })
          .then((receipt) => owner.track(receipt)),
      );
    },
    async transaction() {
      assert.equal(held, false);
      await f.lockOwner.query<Record<string, unknown>>("BEGIN");
      held = true;
    },
    async release(command = "ROLLBACK") {
      if (held) {
        await f.lockOwner.query<Record<string, unknown>>(command);
        held = false;
      }
    },
  };

  let result: OwnedResult<T>;
  try {
    result = { ok: true, value: await run(owner) };
  } catch (error) {
    result = { ok: false, error };
  }

  const cleanupFailures: unknown[] = [];
  try {
    await owner.release();
  } catch (error) {
    cleanupFailures.push(error);
    f.noteCleanupFailure("barrier_owner_rollback");
  }
  await Promise.allSettled([...originals]);

  try {
    if (f.store.healthy) {
      await f.renewAtBoundary();
      for (const receipt of receipts.values()) {
        if ((await operation(f, receipt)).phase !== "settled") {
          // These owned metadata intents have never dispatched a physical source operation.
          await f.store.settle(f.token, randomUUID(), receipt, {
            state: "settled",
            unknownRemoteOutcomes: 0,
          });
        }
      }
    }
  } catch (error) {
    cleanupFailures.push(error);
    f.noteCleanupFailure("barrier_fixture_restore");
  }

  return completeOwnedResult(result, cleanupFailures, "CONTROL_V7_METADATA_CASE_CLEANUP_FAILED");
}

export { metadataCase as runOwnedControlV7MetadataCase };

async function lockOperation(f: GuardedControlV6NativeFixture, receipt: OperationReceipt) {
  assert.equal(
    (
      await f.lockOwner.query<Record<string, unknown>>({
        text: "SELECT operation_id FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2 FOR UPDATE",
        values: [receipt.generation, receipt.operationId],
      })
    ).rowCount,
    1,
  );
}

async function lockCommand(f: GuardedControlV6NativeFixture, commandId: string) {
  assert.deepEqual(
    (
      await f.lockOwner.query<Record<string, unknown>>({
        ...controlCommandLockQuery,
        values: [commandId],
      })
    ).rows,
    [{ locked: true }],
  );
}

function directResult(rows: unknown) {
  assert.deepEqual(rows, [
    {
      error: null,
      replayed: false,
      outcome: { committed: true },
      changed_count: 1,
      outcome_count: 1,
    },
  ]);
}

async function directAcquired(
  f: GuardedControlV6NativeFixture,
  commandId: string,
  receipt: OperationReceipt,
  identity: MetadataIdentity,
) {
  const body = { receipt, identity };
  const result = await f.lockOwner.query<Record<string, unknown>>({
    ...controlOperationV8Queries.acquired,
    values: [
      f.token.owner,
      f.token.epoch,
      receipt.generation,
      commandId,
      commandHash("acquired", body),
      null,
      receipt.operationId,
      receipt.sourceId,
      JSON.stringify({ committed: true }),
      JSON.stringify(identity),
      commandHash("resource", identity),
    ],
  });
  directResult(result.rows);
}

async function directSettle(
  f: GuardedControlV6NativeFixture,
  commandId: string,
  receipt: OperationReceipt,
) {
  const report = { state: "settled", unknownRemoteOutcomes: 0 };
  const result = await f.lockOwner.query<Record<string, unknown>>({
    ...controlOperationV8Queries.settle,
    values: [
      f.token.owner,
      f.token.epoch,
      receipt.generation,
      commandId,
      commandHash("settle", { receipt, report }),
      null,
      receipt.operationId,
      receipt.sourceId,
      JSON.stringify({ committed: true }),
      "settled",
      0,
      null,
      null,
    ],
  });
  directResult(result.rows);
}

async function directBegin(
  f: GuardedControlV6NativeFixture,
  commandId: string,
  receipt: OperationReceipt,
) {
  const result = await f.lockOwner.query<Record<string, unknown>>({
    ...controlOperationV8Queries.begin,
    values: [
      f.token.owner,
      f.token.epoch,
      receipt.generation,
      commandId,
      commandHash("begin", receipt),
      null,
      receipt.operationId,
      receipt.sourceId,
      JSON.stringify(receipt),
      null,
      6,
    ],
  });
  assert.deepEqual(result.rows, [
    { error: null, replayed: false, outcome: receipt, changed_count: 1, outcome_count: 1 },
  ]);
}

async function scopedControlV7Scenarios(f: GuardedControlV6NativeFixture) {
  const evidence: unknown[] = [];

  evidence.push(
    await metadataCase(f, async (c) => {
      const receipt = await c.begin("v7.native.unrelated");
      const identity = { generation: receipt.generation, metadata: "unrelated-acquisition" };
      await c.transaction();
      await lockOperation(f, receipt);
      const acquiring = c.own(f.store.acquired(f.token, randomUUID(), receipt, identity));
      const blocked = await waitFor(f, (rows) => blockedByOwner(rows, f, "acquired"));
      const before = await counts(f);
      const unrelated = await c.begin("v7.native.unrelated-other-source");
      const stillBlocked = await waitFor(f, (rows) => blockedByOwner(rows, f, "acquired"));
      assert.equal((await operation(f, receipt)).phase, "acquiring");
      assert.equal((await operation(f, unrelated)).phase, "acquiring");
      const after = await counts(f);
      assert.equal(after.operation_count - before.operation_count, 1);
      await c.release();
      await acquiring;
      assert.equal((await operation(f, receipt)).phase, "running");
      return {
        phase: "unrelated-begin-progresses-during-exact-operation-wait",
        blocked,
        stillBlocked,
        independentBeginCommitted: true,
      };
    }),
  );

  evidence.push(
    await metadataCase(f, async (c) => {
      const receipt = await c.begin("v7.native.identity-after-wait");
      const identity = { generation: receipt.generation, metadata: "first-identity" };
      const conflicting = { generation: receipt.generation, metadata: "conflicting-identity" };
      const acquiredId = randomUUID();
      const settleId = randomUUID();
      await c.transaction();
      await directAcquired(f, acquiredId, receipt, identity);
      const settling = c.own(
        f.store.settle(f.token, settleId, receipt, {
          state: "settled",
          unknownRemoteOutcomes: 0,
          resourceIdentity: conflicting,
        }),
      );
      const rejection = c.own(
        assert.rejects(settling, rejected("CONTROL_REJECTED", "RESOURCE_IDENTITY_CONFLICT")),
      );
      const blocked = await waitFor(f, (rows) => blockedByOwner(rows, f, "settle"));
      await c.release("COMMIT");
      await rejection;
      const committed = await operation(f, receipt);
      assert.equal(committed.phase, "running");
      assert.deepEqual(committed.resource_identity, identity);
      assert.equal(await outcome(f, settleId), undefined);
      const acquiredOutcome = await outcome(f, acquiredId);
      await f.store.acquired(f.token, acquiredId, receipt, identity);
      assert.deepEqual(await operation(f, receipt), committed);
      assert.deepEqual(await outcome(f, acquiredId), acquiredOutcome);
      return {
        phase: "same-operation-identity-reread-and-command-replay",
        blocked,
        conflictingSettlementDidNotMutate: true,
        replayDidNotMutate: true,
      };
    }),
  );

  evidence.push(
    await metadataCase(f, async (c) => {
      const receipt = await c.begin("v7.native.phase-after-wait");
      const acquiredId = randomUUID();
      await c.transaction();
      await directSettle(f, randomUUID(), receipt);
      const acquiring = c.own(
        f.store.acquired(f.token, acquiredId, receipt, {
          generation: receipt.generation,
          metadata: "late-acquisition",
        }),
      );
      const rejection = c.own(
        assert.rejects(acquiring, rejected("CONTROL_REJECTED", "OPERATION_ACQUISITION_FENCED")),
      );
      const blocked = await waitFor(f, (rows) => blockedByOwner(rows, f, "acquired"));
      await c.release("COMMIT");
      await rejection;
      assert.equal((await operation(f, receipt)).phase, "settled");
      assert.equal(await outcome(f, acquiredId), undefined);
      return { phase: "same-operation-phase-reread", blocked, settledOperationNotReopened: true };
    }),
  );

  for (const kind of ["acquired", "settle"] as const) {
    evidence.push(
      await metadataCase(f, async (c) => {
        const receipt = await c.begin(`v7.native.lookup-${kind}`);
        const commandId = randomUUID();
        const identity = { generation: receipt.generation, metadata: "lookup-acquisition" };
        const report = { state: "settled" as const, unknownRemoteOutcomes: 0 };
        const body = kind === "acquired" ? { receipt, identity } : { receipt, report };
        await c.transaction();
        await lockOperation(f, receipt);
        const mutation = c.own(
          kind === "acquired"
            ? f.store.acquired(f.token, commandId, receipt, identity)
            : f.store.settle(f.token, commandId, receipt, report),
        );
        await waitFor(f, (rows) => blockedByOwner(rows, f, kind));
        let lookupReturned = false;
        const lookup = c.own(
          f.store
            .scopedAuthenticatedOutcome(
              {
                generation: receipt.generation,
                commandId,
                hash: commandHash(kind, body),
                requiresActive: kind !== "settle",
              },
              f.credential,
            )
            .then((value) => {
              lookupReturned = true;
              return value;
            }),
        );
        const chain = await waitFor(f, (rows) => {
          const original = rows.find(
            (row) => row.kind === kind && row.blockers.includes(f.lockOwnerPid),
          );
          return (
            original !== undefined &&
            rows.some(
              (row) => row.kind === "lookup" && row.advisory && row.blockers.includes(original.pid),
            )
          );
        });
        assert.equal(lookupReturned, false);
        assert.equal(await outcome(f, commandId), undefined);
        await c.release();
        await mutation;
        assert.deepEqual(await lookup, { committed: true });
        assert.ok(await outcome(f, commandId));
        return { phase: `lookup-v2-waits-for-${kind}-commit`, chain, earlyMissingPrevented: true };
      }),
    );
  }

  for (const gate of ["command", "budget", "operation"] as const) {
    evidence.push(
      await metadataCase(f, async (c) => {
        const receipt = await c.begin(`v7.native.credential-${gate}`);
        const commandId = randomUUID();
        const originalHash = createHash("sha256").update(f.credential).digest("hex");
        const replacementHash = createHash("sha256").update(randomUUID()).digest("hex");
        let credentialChanged = false;
        let acquiring: Promise<unknown> | undefined;
        try {
          await c.transaction();
          if (gate === "command") {
            await lockCommand(f, commandId);
          } else if (gate === "budget") {
            const serverId =
              f.proof.sourceProfile === "pg17"
                ? activeQualification.ids.pg17
                : activeQualification.ids.pg18;
            assert.equal(
              (
                await f.lockOwner.query<Record<string, unknown>>({
                  text: "SELECT server_id FROM pqe_control.budgets WHERE server_id=$1 FOR UPDATE",
                  values: [serverId],
                })
              ).rowCount,
              1,
            );
          } else {
            await lockOperation(f, receipt);
          }
          acquiring = c.own(
            f.store.dispatchAuthenticatedOperation(
              f.token,
              {
                kind: "acquired",
                commandId,
                body: {
                  receipt,
                  identity: { generation: receipt.generation, metadata: `credential-${gate}` },
                },
              },
              f.credential,
            ),
          );
          const rejection = c.own(assert.rejects(acquiring, rejected("GENERATION_FENCED")));
          const blocked = await waitFor(
            f,
            (rows) =>
              blockedByOwner(rows, f, "acquired") &&
              (gate !== "command" || rows.some((row) => row.kind === "acquired" && row.advisory)),
          );
          assert.equal(
            (
              await f.lockOwner.query<Record<string, unknown>>({
                text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
                values: [receipt.generation, replacementHash, originalHash],
              })
            ).rowCount,
            1,
          );
          await c.release("COMMIT");
          credentialChanged = true;
          await rejection;
          assert.equal((await operation(f, receipt)).phase, "acquiring");
          assert.equal((await operation(f, receipt)).resource_identity, null);
          assert.equal(await outcome(f, commandId), undefined);
          return {
            phase: `credential-reread-after-${gate}-wait`,
            blocked,
            noAcquisitionPublished: true,
          };
        } finally {
          await c.release();
          await acquiring?.catch(() => undefined);
          if (credentialChanged) {
            assert.equal(
              (
                await f.lockOwner.query<Record<string, unknown>>({
                  text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
                  values: [receipt.generation, originalHash, replacementHash],
                })
              ).rowCount,
              1,
            );
          }
        }
      }),
    );
  }

  evidence.push(
    await metadataCase(f, async (c) => {
      const commandId = randomUUID();
      const first = {
        generation: f.binding.generation,
        operationId: randomUUID(),
        sourceId: "v7.native.command-first",
      };
      const second = {
        ...first,
        operationId: randomUUID(),
        sourceId: "v7.native.command-conflict",
      };
      const before = await counts(f);
      await c.transaction();
      await lockCommand(f, commandId);
      const winning = c.own(
        f.store.begin(f.token, commandId, first).then((receipt) => c.track(receipt)),
      );
      const firstWait = await waitFor(
        f,
        (rows) =>
          rows.length === 1 &&
          blockedByOwner(rows, f, "begin") &&
          rows.every((row) => row.advisory),
      );
      const firstWaiter = firstWait[0];
      assert.ok(firstWaiter);
      const losing = c.own(f.store.begin(f.token, commandId, second));
      const rejection = c.own(
        assert.rejects(losing, rejected("CONTROL_REJECTED", "IDEMPOTENCY_BODY_CONFLICT")),
      );
      const chain = await waitFor(
        f,
        (rows) =>
          rows.length === 2 &&
          rows.every((row) => row.kind === "begin" && row.advisory) &&
          rows.some((row) => row.pid !== firstWaiter.pid && row.blockers.includes(firstWaiter.pid)),
      );
      await c.release();
      assert.deepEqual(await winning, first);
      await rejection;
      assert.equal(
        (
          await f.observer.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
            values: [second.generation, second.operationId],
          })
        ).rows[0]?.count,
        0,
      );
      const after = await counts(f);
      assert.equal(after.operations - before.operations, 1);
      assert.equal(after.operation_count - before.operation_count, 1);
      assert.equal(after.outcomes - before.outcomes, 1);
      return { phase: "same-command-different-operation-conflict", chain, oneMutation: true };
    }),
  );

  evidence.push(
    await metadataCase(f, async (c) => {
      const commandId = randomUUID();
      const receipt = {
        generation: f.binding.generation,
        operationId: randomUUID(),
        sourceId: "v7.native.cross-generation-command",
      };
      const foreign = { ...receipt, generation: randomUUID(), operationId: randomUUID() };
      assert.equal(
        (
          await f.observer.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.generations WHERE id=$1",
            values: [foreign.generation],
          })
        ).rows[0]?.count,
        0,
      );
      const before = await counts(f);
      await c.transaction();
      await directBegin(f, commandId, receipt);
      const replay = c.own(
        f.store.begin(f.token, commandId, receipt).then((value) => c.track(value)),
      );
      const foreignCall = c.own(f.store.begin(f.token, commandId, foreign));
      const rejectedForeign = c.own(assert.rejects(foreignCall, rejected("GENERATION_FENCED")));
      const chain = await waitFor(
        f,
        (rows) =>
          rows.length === 2 &&
          rows.every((row) => row.kind === "begin" && row.advisory) &&
          rows.some((row) => row.blockers.includes(f.lockOwnerPid)),
      );
      await c.release("COMMIT");
      c.track(receipt);
      assert.deepEqual(await replay, receipt);
      await rejectedForeign;
      const after = await counts(f);
      assert.equal(after.operations - before.operations, 1);
      assert.equal(after.operation_count - before.operation_count, 1);
      assert.equal(after.outcomes - before.outcomes, 1);
      assert.equal(
        (
          await f.observer.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.generations WHERE id=$1",
            values: [foreign.generation],
          })
        ).rows[0]?.count,
        0,
      );
      return {
        phase: "global-command-key-across-own-and-absent-foreign-generation",
        chain,
        foreignGenerationAdmitted: false,
        scope: "One admitted generation; this is not two-valid-generation qualification",
      };
    }),
  );

  evidence.push(
    await metadataCase(f, async (c) => {
      const commandId = randomUUID();
      const receipt = {
        generation: f.binding.generation,
        operationId: randomUUID(),
        sourceId: "v7.native.sql-before-ts",
      };
      await c.transaction();
      await directBegin(f, commandId, receipt);
      const boot = c.own(f.store.bindBoot(f.token, commandId, f.binding));
      const rejection = c.own(
        assert.rejects(boot, rejected("CONTROL_REJECTED", "IDEMPOTENCY_BODY_CONFLICT")),
      );
      const blocked = await waitFor(f, (rows) =>
        rows.some(
          (row) => row.kind === "command" && row.advisory && row.blockers.includes(f.lockOwnerPid),
        ),
      );
      await c.release("COMMIT");
      c.track(receipt);
      await rejection;
      const saved = await outcome(f, commandId);
      assert.deepEqual(await f.store.begin(f.token, commandId, receipt), receipt);
      assert.deepEqual(await outcome(f, commandId), saved);
      await assert.rejects(
        f.store.transition(f.token, commandId, randomUUID(), "orphan"),
        rejected("CONTROL_REJECTED", "IDEMPOTENCY_BODY_CONFLICT"),
      );
      return {
        phase: "sql-command-before-ts-boot-and-foreign-transition",
        blocked,
        exactReplayUnchanged: true,
      };
    }),
  );

  evidence.push(
    await metadataCase(f, async (c) => {
      const commandId = randomUUID();
      const receipt = {
        generation: f.binding.generation,
        operationId: randomUUID(),
        sourceId: "v7.native.ts-before-sql",
      };
      const before = await counts(f);
      await c.transaction();
      await lockCommand(f, commandId);
      const boot = c.own(f.store.bindBoot(f.token, commandId, f.binding));
      const first = await waitFor(
        f,
        (rows) =>
          rows.length === 1 &&
          rows.some(
            (row) =>
              row.kind === "command" && row.advisory && row.blockers.includes(f.lockOwnerPid),
          ),
      );
      const waiter = first[0];
      assert.ok(waiter);
      const beginning = c.own(f.store.begin(f.token, commandId, receipt));
      const rejection = c.own(
        assert.rejects(beginning, rejected("CONTROL_REJECTED", "IDEMPOTENCY_BODY_CONFLICT")),
      );
      const chain = await waitFor(
        f,
        (rows) =>
          rows.length === 2 &&
          rows.every((row) => row.advisory) &&
          rows.some((row) => row.kind === "begin" && row.blockers.includes(waiter.pid)),
      );
      await c.release();
      assert.equal((await boot).bootId, f.binding.bootId);
      await rejection;
      const after = await counts(f);
      assert.equal(after.operations, before.operations);
      assert.equal(after.operation_count, before.operation_count);
      assert.equal(after.outcomes - before.outcomes, 1);
      return { phase: "ts-boot-command-before-sql-mutation", chain, noPartialOperation: true };
    }),
  );

  return { executed: true, actorsAdded: 0, physicalDispatches: 0, scenarios: evidence };
}

/** Live ownership checkpoints bracket this module; fixture inventory owns full historical proof. */
export async function runScopedControlV7Native(f: GuardedControlV6NativeFixture) {
  await f.renewAtBoundary();
  await f.assertOwnershipCheckpoint();

  let result: OwnedResult<Awaited<ReturnType<typeof scopedControlV7Scenarios>>>;
  try {
    result = { ok: true, value: await scopedControlV7Scenarios(f) };
  } catch (error) {
    result = { ok: false, error };
  }

  const cleanupFailures: unknown[] = [];
  try {
    await f.renewAtBoundary();
    await f.assertOwnershipCheckpoint();
  } catch (error) {
    cleanupFailures.push(error);
    f.noteCleanupFailure("barrier_fixture_restore");
  }

  return completeOwnedResult(result, cleanupFailures, "CONTROL_V7_MODULE_OWNERSHIP_CHECK_FAILED");
}

/** Called at the existing permanent drain boundary; no state is rewound to active. */
export async function runScopedControlV7Transition(f: GuardedControlV6NativeFixture) {
  return await metadataCase(f, async (c) => {
    const receipt = await c.begin("v7.native.transition-exclusion");
    await c.transaction();
    await directAcquired(f, randomUUID(), receipt, {
      generation: receipt.generation,
      metadata: "transition-key-share",
    });
    const transition = c.own(
      f.store.transition(f.token, randomUUID(), receipt.generation, "draining"),
    );
    const blocked = await waitFor(f, (rows) => blockedByOwner(rows, f, "generation"));
    assert.equal(
      (
        await f.observer.query<Record<string, unknown>>({
          text: "SELECT state FROM pqe_control.generations WHERE id=$1",
          values: [receipt.generation],
        })
      ).rows[0]?.state,
      "active",
    );
    await c.release();
    await transition;
    assert.equal(
      (
        await f.observer.query<Record<string, unknown>>({
          text: "SELECT state FROM pqe_control.generations WHERE id=$1",
          values: [receipt.generation],
        })
      ).rows[0]?.state,
      "draining",
    );
    return {
      phase: "explicit-transition-excludes-v7-key-share",
      blocked,
      drainCommitted: true,
      heldAcquisitionRolledBack: true,
    };
  });
}

/** The caller has already verified the actual owned runtime fence and physical source absence. */
export async function runScopedControlV7Retirement(
  f: GuardedControlV6NativeFixture,
  retire: () => Promise<void>,
) {
  let held = false;
  let original: Promise<void> | undefined;
  try {
    await f.lockOwner.query<Record<string, unknown>>("BEGIN");
    held = true;
    assert.equal(
      (
        await f.lockOwner.query<Record<string, unknown>>({
          text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR KEY SHARE",
          values: [f.binding.generation],
        })
      ).rowCount,
      1,
    );
    original = retire();
    void original.catch(() => undefined);
    const blocked = await waitFor(f, (rows) => blockedByOwner(rows, f, "generation"));
    await f.lockOwner.query<Record<string, unknown>>("ROLLBACK");
    held = false;
    await original;
    return {
      phase: "positive-retirement-excludes-v7-key-share",
      blocked,
      retiredThroughOriginalOwner: true,
    };
  } finally {
    if (held) {
      try {
        await f.lockOwner.query<Record<string, unknown>>("ROLLBACK");
      } catch {
        f.noteCleanupFailure("barrier_owner_rollback");
      }
    }
    await original?.catch(() => undefined);
  }
}

/** Terminal only: the original service is closed and its generation is positively retired. */
export async function runScopedControlV7Terminal(
  f: GuardedControlV6NativeFixture,
  legacy: RetiredLegacyReplay,
) {
  assert.equal(f.service.ready, false);
  const before = await outcome(f, legacy.commandId);
  const originals = new Set<Promise<unknown>>();
  let held = false;
  let current: AuthorityToken | null = null;
  const own = <T>(promise: Promise<T>) => {
    originals.add(promise);
    void promise.catch(() => undefined);
    return promise;
  };
  const lease = async (token: AuthorityToken) =>
    z.strictObject({ remaining_ms: z.number(), valid: z.boolean() }).parse(
      (
        await f.observer.query<Record<string, unknown>>({
          text: "SELECT (extract(epoch FROM (lease_until-clock_timestamp()))*1000)::double precision AS remaining_ms,lease_until>clock_timestamp() AS valid FROM pqe_control.authority WHERE owner=$1 AND epoch::text=$2",
          values: [token.owner, token.epoch],
        })
      ).rows[0],
    );
  try {
    current = await own(f.store.elect(randomUUID()));
    assert.ok(current);
    const token = current;
    const deadline = performance.now() + f.config.leaseMs + 200;
    let window = await lease(token);
    while (window.remaining_ms > 140 && performance.now() < deadline) {
      await pause(5);
      window = await lease(token);
    }
    assert.ok(window.valid && window.remaining_ms > 60 && window.remaining_ms <= 140);
    await f.lockOwner.query<Record<string, unknown>>("BEGIN");
    held = true;
    await lockCommand(f, legacy.commandId);
    const replay = own(f.store.begin(token, legacy.commandId, legacy.body));
    const rejectedReplay = own(assert.rejects(replay, rejected("STALE_AUTHORITY_EPOCH")));
    const leaseWait = await waitFor(f, (rows) =>
      rows.some(
        (row) => row.kind === "begin" && row.advisory && row.blockers.includes(f.lockOwnerPid),
      ),
    );
    let expiry = await lease(token);
    assert.equal(expiry.valid, true);
    const expireDeadline = performance.now() + 180;
    while (expiry.valid && performance.now() < expireDeadline) {
      await pause(1);
      expiry = await lease(token);
    }
    assert.equal(expiry.valid, false);
    await f.lockOwner.query<Record<string, unknown>>("ROLLBACK");
    held = false;
    await rejectedReplay;
    assert.deepEqual(await outcome(f, legacy.commandId), before);

    current = await own(f.store.elect(randomUUID()));
    assert.ok(current);
    const previous = current;
    await f.lockOwner.query<Record<string, unknown>>("BEGIN");
    held = true;
    await lockCommand(f, legacy.commandId);
    const oldReplay = own(f.store.begin(previous, legacy.commandId, legacy.body));
    const rejectedOld = own(assert.rejects(oldReplay, rejected("STALE_AUTHORITY_EPOCH")));
    const epochWait = await waitFor(f, (rows) =>
      rows.some(
        (row) => row.kind === "begin" && row.advisory && row.blockers.includes(f.lockOwnerPid),
      ),
    );
    await own(f.store.resign(previous));
    current = null;
    current = await own(f.store.elect(randomUUID()));
    assert.ok(current);
    assert.notEqual(current.owner, previous.owner);
    assert.equal(BigInt(current.epoch), BigInt(previous.epoch) + 1n);
    await f.lockOwner.query<Record<string, unknown>>("ROLLBACK");
    held = false;
    await rejectedOld;
    assert.deepEqual(await f.store.begin(current, legacy.commandId, legacy.body), legacy.receipt);
    assert.deepEqual(await outcome(f, legacy.commandId), before);
    await f.store.resign(current);
    current = null;
    await f.assertOwnershipCheckpoint();
    return {
      phase: "terminal-command-wait-fresh-lease-and-epoch",
      leaseWait,
      epochWait,
      actualLeaseExpiredAfterWait: true,
      actualSuccessorElectedDuringWait: true,
      legacyRowUnchanged: true,
    };
  } finally {
    if (held) {
      try {
        await f.lockOwner.query<Record<string, unknown>>("ROLLBACK");
      } catch {
        f.noteCleanupFailure("barrier_owner_rollback");
      }
    }
    await Promise.allSettled([...originals]);
    if (current && f.store.healthy) {
      try {
        const actual = await f.observer.query<Record<string, unknown>>({
          text: "SELECT owner::text,epoch::text,lease_until>clock_timestamp() AS valid FROM pqe_control.authority WHERE singleton",
        });
        const row = actual.rows[0];
        if (row?.owner === current.owner && row.epoch === current.epoch && row.valid === true) {
          await f.store.resign(current);
        }
      } catch {
        f.noteCleanupFailure("barrier_resign");
      }
    }
  }
}
