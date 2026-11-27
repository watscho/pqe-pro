import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type { AuthorityToken } from "../../src/execution/application/distributed-ports.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import { operationReceiptSchema } from "../../src/execution/domain/control-contracts.ts";
import { commandHash } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import type { GuardedControlV6NativeFixture } from "./control-v6-native-scenarios.ts";
import { closeRetiredFixtureAuthority } from "./control-v6-close.ts";

function rejected(code: AuthorityError["code"]) {
  return (error: unknown) => {
    assert.ok(error instanceof AuthorityError);
    assert.equal(error.disposition, "not_started");
    assert.equal(error.code, code);
    return true;
  };
}

/** Run BEFORE the main scenarios, with the same one generation and no physical source slot. */
export async function runBudgetAfterWaitProof(f: GuardedControlV6NativeFixture) {
  const generation = f.binding.generation;
  const sourceId = "v6.native.budget-after-wait";
  const serverId =
    f.proof.sourceProfile === "pg17" ? activeQualification.ids.pg17 : activeQualification.ids.pg18;
  const originals = new Set<Promise<unknown>>();
  function own<T>(promise: Promise<T>) {
    originals.add(promise);
    void promise.catch(() => undefined);
    return promise;
  }
  const created: OperationReceipt[] = [];
  let lockHeld = false;
  let reopened = false;
  let sixth: OperationReceipt | undefined;
  const snapshot = async () =>
    z.strictObject({ row_hash: z.string(), xmin: z.string() }).parse(
      (
        await f.observer.query<Record<string, unknown>>({
          text: "SELECT md5(row_to_json(b)::text) AS row_hash,xmin::text FROM pqe_control.budgets b WHERE server_id=$1",
          values: [serverId],
        })
      ).rows[0],
    );
  async function settle(receipt: OperationReceipt) {
    await own(
      f.store.settle(f.token, randomUUID(), receipt, {
        state: "settled",
        unknownRemoteOutcomes: 0,
      }),
    );
  }
  await f.renewAtBoundary();
  await f.assertOwnershipCheckpoint();
  const beforeBudget = await snapshot();
  try {
    for (let index = 0; index < 6; index++) {
      const receipt = operationReceiptSchema.parse(
        await own(
          f.store.begin(f.token, randomUUID(), {
            generation,
            operationId: randomUUID(),
            sourceId,
          }),
        ),
      );
      created.push(receipt);
    }
    sixth = created[5];
    assert.ok(sixth);
    await settle(sixth);
    const counts = async () =>
      z.strictObject({ count: z.number().int(), operation_count: z.number().int() }).parse(
        (
          await f.observer.query<Record<string, unknown>>({
            text: "SELECT (SELECT count(*)::integer FROM pqe_control.operations WHERE generation=$1 AND source_id=$2 AND phase<>'settled') AS count,operation_count FROM pqe_control.generations WHERE id=$1",
            values: [generation, sourceId],
          })
        ).rows[0],
      );
    const before = await counts();
    assert.equal(before.count, 5);
    await f.lockOwner.query("BEGIN");
    lockHeld = true;
    assert.equal(
      (
        await f.lockOwner.query<Record<string, unknown>>({
          text: "SELECT server_id FROM pqe_control.budgets WHERE server_id=$1 FOR UPDATE",
          values: [serverId],
        })
      ).rowCount,
      1,
    );
    const commandId = randomUUID();
    const body = { generation, operationId: randomUUID(), sourceId };
    const original = own(
      f.store.begin(f.token, commandId, body).then((receipt) => {
        created.push(receipt);
        return receipt;
      }),
    );
    const rejection = own(assert.rejects(original, rejected("OVERLOADED")));
    const end = performance.now() + 150;
    let waiter: Record<string, unknown> | undefined;
    while (performance.now() < end) {
      waiter = (
        await f.observer.query<Record<string, unknown>>({
          text: `SELECT a.pid,pg_blocking_pids(a.pid) AS blockers FROM pg_stat_activity a
          WHERE a.datname=$1 AND a.usename=$2 AND a.application_name='pqe.pro.control' AND a.state='active'
          AND a.wait_event_type='Lock' AND a.query LIKE '%pqe_control.operation_begin_v8%'
          AND $3=ANY(pg_blocking_pids(a.pid))`,
          values: [f.config.database, f.config.user, f.lockOwnerPid],
        })
      ).rows[0];
      if (waiter) {
        break;
      }
      await pause(1);
    }
    assert.ok(
      waiter,
      "Observe the original caller blocked by the owner holding ONLY the exact budget row",
    );
    // This test-created row has NEVER dispatched physical work. Occupancy increases conservatively.
    assert.equal(
      (
        await f.lockOwner.query<Record<string, unknown>>({
          text: "UPDATE pqe_control.operations SET phase='acquiring' WHERE generation=$1 AND operation_id=$2 AND source_id=$3 AND phase='settled' AND resource_identity IS NULL",
          values: [generation, sixth.operationId, sourceId],
        })
      ).rowCount,
      1,
    );
    reopened = true;
    await f.lockOwner.query("COMMIT");
    lockHeld = false;
    await rejection;
    const after = await counts();
    assert.equal(after.count, 6);
    assert.equal(after.operation_count, before.operation_count);
    assert.equal(await f.store.outcome(commandId, commandHash("begin", body)), null);
    assert.deepEqual(
      await snapshot(),
      beforeBudget,
      "Existing budget data and xmin remain unchanged",
    );
    return {
      phase: "metadata-only-budget-after-wait",
      beforeBudget,
      waiter,
      before,
      after,
      rejectedSeventh: true,
      physicalDispatches: 0,
    };
  } finally {
    if (lockHeld) {
      try {
        await f.lockOwner.query("ROLLBACK");
      } catch {
        f.noteCleanupFailure("barrier_owner_rollback");
      }
    }
    await Promise.allSettled([...originals]);
    try {
      if (reopened && sixth) {
        assert.equal(
          (
            await f.lockOwner.query<Record<string, unknown>>({
              text: "UPDATE pqe_control.operations SET phase='settled' WHERE generation=$1 AND operation_id=$2 AND source_id=$3 AND phase='acquiring' AND resource_identity IS NULL",
              values: [generation, sixth.operationId, sourceId],
            })
          ).rowCount,
          1,
        );
      }
      for (const receipt of created) {
        const phase = (
          await f.observer.query<Record<string, unknown>>({
            text: "SELECT phase,resource_identity FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2 AND source_id=$3",
            values: [generation, receipt.operationId, sourceId],
          })
        ).rows[0];
        assert.ok(phase?.resource_identity === null);
        if (phase.phase !== "settled") {
          await settle(receipt);
        }
      }
      assert.deepEqual(await snapshot(), beforeBudget);
      await f.assertOwnershipCheckpoint();
    } catch {
      f.noteCleanupFailure("barrier_fixture_restore");
    }
  }
}

export interface RetiredLegacyReplay {
  readonly commandId: string;
  readonly body: {
    readonly generation: string;
    readonly operationId: string;
    readonly sourceId: string;
  };
  readonly receipt: OperationReceipt;
}
/** Terminal-only, AFTER actual retirement. It closes renewal first and never rewinds authority. */
export async function runTerminalAuthorityLeaseProof(
  f: GuardedControlV6NativeFixture,
  legacy: RetiredLegacyReplay,
) {
  assert.equal(legacy.body.generation, f.binding.generation);
  assert.equal(
    (
      await f.observer.query<Record<string, unknown>>({
        text: "SELECT state FROM pqe_control.generations WHERE id=$1",
        values: [f.binding.generation],
      })
    ).rows[0]?.state,
    "retired",
  );
  const originalClosure = await closeRetiredFixtureAuthority(f.service, async () => {
    const result = await f.observer.query<Record<string, unknown>>(
      "SELECT epoch::text,owner::text,lease_until>clock_timestamp() AS active FROM pqe_control.authority WHERE singleton",
    );

    assert.equal(result.rows.length, 1);

    return result.rows[0];
  });
  const originals = new Set<Promise<unknown>>();
  function own<T>(promise: Promise<T>) {
    originals.add(promise);
    void promise.catch(() => undefined);
    return promise;
  }
  let lockHeld = false;
  let current: AuthorityToken | undefined;
  const evidence: unknown[] = [{ phase: "original-fixture-authority-closed", ...originalClosure }];
  const legacyRow = async () =>
    (
      await f.observer.query<Record<string, unknown>>({
        text: "SELECT md5(row_to_json(o)::text) AS row_hash,xmin::text FROM pqe_control.outcomes o WHERE command_id=$1",
        values: [legacy.commandId],
      })
    ).rows[0];
  const before = await legacyRow();
  const facts = async (token: AuthorityToken) =>
    z.strictObject({ remaining_ms: z.number(), valid: z.boolean() }).parse(
      (
        await f.observer.query<Record<string, unknown>>({
          text: "SELECT (extract(epoch FROM (lease_until-clock_timestamp()))*1000)::double precision AS remaining_ms,lease_until>clock_timestamp() AS valid FROM pqe_control.authority WHERE singleton AND owner=$1 AND epoch::text=$2",
          values: [token.owner, token.epoch],
        })
      ).rows[0],
    );
  try {
    const leaseToken = await own(f.store.elect(randomUUID()));
    assert.ok(leaseToken);
    current = leaseToken;
    const end = performance.now() + f.config.leaseMs + 200;
    let window = await facts(leaseToken);
    while (window.remaining_ms > 140 && performance.now() < end) {
      await pause(5);
      window = await facts(leaseToken);
    }
    assert.ok(window.valid && window.remaining_ms > 60 && window.remaining_ms <= 140);
    await f.lockOwner.query("BEGIN");
    lockHeld = true;
    await f.lockOwner.query(
      "SELECT singleton FROM pqe_control.authority WHERE singleton FOR NO KEY UPDATE",
    );
    await f.lockOwner.query(
      "UPDATE pqe_control.authority SET lease_until=clock_timestamp()+interval '5 seconds' WHERE singleton",
    );
    assert.equal(
      (
        await f.lockOwner.query<Record<string, unknown>>({
          text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
          values: [f.binding.generation],
        })
      ).rowCount,
      1,
    );
    const replay = own(f.store.begin(leaseToken, legacy.commandId, legacy.body));
    const rejection = own(assert.rejects(replay, rejected("STALE_AUTHORITY_EPOCH")));
    const renewal = own(f.store.renew(leaseToken));
    const renewalRejection = own(assert.rejects(renewal, rejected("STALE_AUTHORITY_EPOCH")));
    const blockEnd = performance.now() + 100;
    let blocked = false;
    while (performance.now() < blockEnd) {
      blocked =
        (
          await f.observer.query<Record<string, unknown>>({
            text: "SELECT count(*) FILTER(WHERE query LIKE '%pqe_control.operation_begin_v8%')=1 AND count(*) FILTER(WHERE query LIKE 'SELECT singleton FROM pqe_control.authority%FOR NO KEY UPDATE')=1 AS blocked FROM pg_stat_activity a WHERE datname=$1 AND usename=$2 AND application_name='pqe.pro.control' AND state='active' AND wait_event_type='Lock' AND $3=ANY(pg_blocking_pids(pid))",
            values: [f.config.database, f.config.user, f.lockOwnerPid],
          })
        ).rows[0]?.blocked === true;
      if (blocked) {
        break;
      }
      await pause(1);
    }
    assert.equal(blocked, true);
    let expiry = await facts(leaseToken);
    assert.equal(
      expiry.valid,
      true,
      "Original function reaches the generation wait BEFORE the real lease expires",
    );
    const expireEnd = performance.now() + 180;
    while (expiry.valid && performance.now() < expireEnd) {
      await pause(1);
      expiry = await facts(leaseToken);
    }
    assert.equal(expiry.valid, false);
    assert.equal(
      (
        await f.lockOwner.query<Record<string, unknown>>(
          "SELECT lease_until>clock_timestamp() AS extended FROM pqe_control.authority WHERE singleton",
        )
      ).rows[0]?.extended,
      true,
      "The holder's uncommitted extension cannot replace the caller's committed expired lease",
    );
    await f.lockOwner.query("ROLLBACK");
    lockHeld = false;
    await Promise.all([rejection, renewalRejection]);
    assert.equal(f.store.healthy, true);
    assert.deepEqual(await legacyRow(), before);
    evidence.push({
      phase: "actual-natural-lease-expiry-after-wait",
      originalRenewalRejectedAfterAuthorityWait: true,
      owner: leaseToken.owner,
      epoch: leaseToken.epoch,
      window,
      expiry,
      rejected: true,
    });

    await f.lockOwner.query("BEGIN");
    lockHeld = true;
    await f.lockOwner.query(
      "SELECT singleton FROM pqe_control.authority WHERE singleton FOR UPDATE",
    );
    const successor = { owner: randomUUID(), epoch: (BigInt(leaseToken.epoch) + 1n).toString() };
    const started = performance.now();
    const election = own(
      f.store.elect(successor.owner).then((value) => {
        if (value) {
          current = value;
        }
        return value;
      }),
    );
    const waiters = async (wantReplay: boolean) => {
      const end = Math.min(performance.now() + 150, started + 210);
      while (performance.now() < end) {
        const rows = z
          .array(
            z.strictObject({
              pid: z.number().int().positive(),
              blockers: z.array(z.number().int()),
              election: z.boolean(),
              replay: z.boolean(),
            }),
          )
          .max(2)
          .parse(
            (
              await f.observer.query<Record<string, unknown>>({
                text: `SELECT pid,pg_blocking_pids(pid) AS blockers,
            query='SELECT singleton FROM pqe_control.authority WHERE singleton FOR UPDATE' AS election,
            query LIKE '%pqe_control.operation_begin_v8%' AS replay
            FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND application_name='pqe.pro.control' AND state='active' AND wait_event_type='Lock'`,
                values: [f.config.database, f.config.user],
              })
            ).rows,
          );
        const electing = rows.find((row) => row.election);
        const replaying = rows.find((row) => row.replay);
        if (
          electing &&
          electing.blockers.includes(f.lockOwnerPid) &&
          (!wantReplay || replaying?.blockers.includes(electing.pid))
        ) {
          return rows;
        }
        await pause(1);
      }
      assert.fail(
        "Observe actual election first and original future-owner replay queued behind it",
      );
    };
    await waiters(false);
    const futureReplay = own(f.store.begin(successor, legacy.commandId, legacy.body));
    const joined = Promise.allSettled([election, futureReplay]);
    const ordered = await waiters(true);
    await f.lockOwner.query("ROLLBACK");
    lockHeld = false;
    const results = await joined;
    const elected = results[0];
    const replayed = results[1];
    assert.ok(elected?.status === "fulfilled" && elected.value);
    assert.deepEqual(elected.value, successor);
    assert.ok(replayed?.status === "fulfilled");
    assert.deepEqual(replayed.value, legacy.receipt);
    await assert.rejects(
      f.store.begin(leaseToken, legacy.commandId, legacy.body),
      rejected("STALE_AUTHORITY_EPOCH"),
    );
    assert.deepEqual(await legacyRow(), before);
    await f.store.resign(successor);
    current = undefined;
    await f.assertOwnershipCheckpoint();
    evidence.push({
      phase: "actual-authority-election-after-wait",
      successor,
      ordered,
      replayedOldOutcome: true,
      stalePreviousTokenRejected: true,
      successorResigned: true,
    });
    return evidence;
  } finally {
    if (lockHeld) {
      try {
        await f.lockOwner.query("ROLLBACK");
      } catch {
        f.noteCleanupFailure("barrier_owner_rollback");
      }
    }
    await Promise.allSettled([...originals]);
    try {
      if (current && f.store.healthy) {
        const row = (
          await f.observer.query<Record<string, unknown>>(
            "SELECT owner::text,epoch::text,lease_until>clock_timestamp() AS valid FROM pqe_control.authority WHERE singleton",
          )
        ).rows[0];
        if (row?.owner === current.owner && row.epoch === current.epoch && row.valid === true) {
          await f.store.resign(current);
        }
      }
    } catch {
      f.noteCleanupFailure("barrier_resign");
    }
  }
}
