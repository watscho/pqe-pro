import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type { AuthenticatedOperationCommand } from "../../src/execution/application/coordination-service.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import { operationReceiptSchema } from "../../src/execution/domain/control-contracts.ts";
import { controlCommandLockQuery } from "../../src/execution/infrastructure/coordination/command-lock.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { commandHash } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import type { GuardedControlV6NativeFixture } from "./control-v6-native-scenarios.ts";

type RegisteredCommand = Extract<AuthenticatedOperationCommand, { kind: "begin_registered" }>;
interface PairNativeOwner {
  readonly fixture: GuardedControlV6NativeFixture;
  readonly identity: Readonly<Record<string, string | number>>;
  registeredCommand(sourceId: string): RegisteredCommand;
  remember(receipt: OperationReceipt): OperationReceipt;
  settle(receipt: OperationReceipt): Promise<void>;
  track(promise: Promise<unknown>): void;
  scenario(id: string, title: string, work: () => Promise<void>): Promise<void>;
}

function rejected(code: AuthorityError["code"]) {
  return (error: unknown) =>
    error instanceof AuthorityError && error.disposition === "not_started" && error.code === code;
}

/** Uses the parent's existing identified metadata backend and original ownership/cleanup registry. */
export async function runControlWritePairNative(owner: PairNativeOwner): Promise<void> {
  const { fixture, identity } = owner;
  const { store, observer, lockOwner, binding, token, credential } = fixture;
  const generation = binding.generation;
  let transactionOpen = false;
  let failed = false;
  let primaryFailure: unknown;
  const cleanupFailures: unknown[] = [];

  try {
    await owner.scenario(
      "RSN9",
      "a missing sibling generation cannot borrow the valid generation's credential or outcome",
      async () => {
        const valid = owner.registeredCommand("v7.native.cross-generation.valid");
        const missing = {
          kind: "begin" as const,
          commandId: randomUUID(),
          body: {
            generation: randomUUID(),
            operationId: "v7.native.cross-generation.missing:" + randomUUID(),
            sourceId: "v7.native.cross-generation.missing",
          },
        };
        const budget = {
          clock: systemClock,
          deadlineAtMs: systemClock.now() + 150,
          signal: new AbortController().signal,
        };
        const pairedBefore = store.diagnostics().writes.paired;
        const allowed = store.dispatchAuthenticatedOperation(token, valid, credential, budget);
        const refused = store.dispatchAuthenticatedOperation(token, missing, credential, budget);
        const refusal = assert.rejects(refused, rejected("GENERATION_FENCED"));
        owner.track(Promise.allSettled([allowed, refused, refusal]));
        const receipt = operationReceiptSchema.parse(await allowed);
        await refusal;
        assert.equal(receipt.generation, generation);
        assert.equal(store.diagnostics().writes.paired, pairedBefore + 1);
        const rows = await observer.query<{ command_id: string; scope_generation: string }>({
          text: "SELECT command_id::text,scope_generation::text FROM pqe_control.outcomes WHERE command_id=ANY($1::uuid[])",
          values: [[valid.commandId, missing.commandId]],
        });
        assert.deepEqual(rows.rows, [
          { command_id: valid.commandId, scope_generation: generation },
        ]);
        const foreign = await observer.query<{ count: number }>({
          text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1",
          values: [missing.body.generation],
        });
        assert.equal(foreign.rows[0]?.count, 0);
        await owner.settle(receipt);
      },
    );

    await owner.scenario(
      "RSN7",
      "two identified debt outcomes share one durable commit and remain independently addressable",
      async () => {
        const value = owner.registeredCommand("v7.native.registered.writepair");
        const receipt = operationReceiptSchema.parse(
          await store.dispatchAuthenticatedOperation(token, value, credential),
        );
        const firstId = randomUUID();
        const secondId = randomUUID();
        const report = {
          state: "debt" as const,
          unknownRemoteOutcomes: 0,
          resourceIdentity: identity,
        };
        const pairedBefore = store.diagnostics().writes.paired;
        await lockOwner.query("BEGIN");
        transactionOpen = true;
        await lockOwner.query({ ...controlCommandLockQuery, values: [secondId] });
        const budget = {
          clock: systemClock,
          deadlineAtMs: systemClock.now() + 150,
          signal: new AbortController().signal,
        };
        const first = store.dispatchAuthenticatedOperation(
          token,
          {
            kind: "settle",
            commandId: firstId,
            body: { receipt, report },
          },
          credential,
          budget,
        );
        const second = store.dispatchAuthenticatedOperation(
          token,
          {
            kind: "settle",
            commandId: secondId,
            body: { receipt, report },
          },
          credential,
          budget,
        );
        owner.track(Promise.allSettled([first, second]));
        const waitUntil = performance.now() + 100;
        let commandWaitObserved = false;

        while (performance.now() < waitUntil) {
          const waiting = await observer.query<{ blocked: boolean }>({
            text: `SELECT EXISTS(SELECT 1 FROM pg_stat_activity AS a WHERE a.datname=current_database()
              AND a.usename=$1 AND a.application_name='pqe.pro.control' AND a.state='active'
              AND a.wait_event_type='Lock' AND a.wait_event='advisory'
              AND $2::integer=ANY(pg_blocking_pids(a.pid))
              AND a.query LIKE 'WITH write_credentials AS MATERIALIZED (%') AS blocked`,
            values: [fixture.config.user, fixture.lockOwnerPid],
          });

          if (waiting.rows[0]?.blocked === true) {
            commandWaitObserved = true;
            break;
          }

          await pause(1);
        }

        assert.equal(
          commandWaitObserved,
          true,
          "Observe the original pair waiting on the owned command mutex",
        );
        const available = await lockOwner.query({
          text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE NOWAIT",
          values: [generation],
        });
        assert.equal(
          available.rowCount,
          1,
          "All pair command mutexes precede every generation lock",
        );
        await lockOwner.query("COMMIT");
        transactionOpen = false;
        await Promise.all([first, second]);
        assert.equal(store.diagnostics().writes.paired, pairedBefore + 1);

        const outcomes = z
          .array(
            z.strictObject({
              command_id: z.uuid(),
              transaction: z.string().regex(/^[0-9]+$/u),
              command_hash: z.string().regex(/^[a-f0-9]{64}$/u),
              outcome: z.strictObject({ committed: z.literal(true) }),
            }),
          )
          .length(2)
          .parse(
            (
              await observer.query<Record<string, unknown>>({
                text: "SELECT command_id::text,xmin::text AS transaction,command_hash,outcome FROM pqe_control.outcomes WHERE scope_generation=$1 AND command_id=ANY($2::uuid[]) ORDER BY command_id",
                values: [generation, [firstId, secondId]],
              })
            ).rows,
          );
        assert.equal(outcomes[0]?.transaction, outcomes[1]?.transaction);
        assert.deepEqual(
          new Set(outcomes.map((row) => row.command_id)),
          new Set([firstId, secondId]),
        );
        const hash = commandHash("settle", { receipt, report });
        assert.ok(outcomes.every((row) => row.command_hash === hash));
        const operation = (
          await observer.query<Record<string, unknown>>({
            text: "SELECT phase,resource_identity FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
            values: [generation, receipt.operationId],
          })
        ).rows[0];
        assert.deepEqual(operation, { phase: "debt", resource_identity: identity });

        const invalidId = randomUUID();
        const validId = randomUUID();
        const freshBudget = {
          ...budget,
          deadlineAtMs: systemClock.now() + 150,
        };
        const invalid = store.dispatchAuthenticatedOperation(
          token,
          {
            kind: "settle",
            commandId: invalidId,
            body: { receipt, report },
          },
          "e".repeat(64),
          freshBudget,
        );
        const invalidRejected = assert.rejects(invalid, rejected("GENERATION_FENCED"));
        const valid = store.dispatchAuthenticatedOperation(
          token,
          {
            kind: "settle",
            commandId: validId,
            body: { receipt, report },
          },
          credential,
          freshBudget,
        );
        owner.track(Promise.allSettled([invalid, invalidRejected, valid]));
        await invalidRejected;
        assert.deepEqual(await valid, { committed: true });
        const credentialOutcomes = await observer.query<{ command_id: string }>({
          text: "SELECT command_id::text FROM pqe_control.outcomes WHERE scope_generation=$1 AND command_id=ANY($2::uuid[])",
          values: [generation, [invalidId, validId]],
        });
        assert.deepEqual(credentialOutcomes.rows, [{ command_id: validId }]);
        await owner.settle(receipt);
      },
    );

    await owner.scenario(
      "RSN8",
      "opposite operation-row pairs serialize before either member locks its first operation",
      async () => {
        async function metadataReceipt(): Promise<OperationReceipt> {
          const receipt = owner.remember({
            generation,
            operationId: "v7.native.rowpair:" + randomUUID(),
            sourceId: "v7.native.registered.operation_order",
          });
          await store.begin(token, randomUUID(), receipt);
          await store.acquired(token, randomUUID(), receipt, identity);

          return receipt;
        }

        // Two metadata rows reference the already owned tuple; no business SQL or new source connection.
        const a = await metadataReceipt();
        const b = await metadataReceipt();
        const report = {
          state: "debt" as const,
          unknownRemoteOutcomes: 0,
          resourceIdentity: identity,
        };
        const xIds = [randomUUID(), randomUUID()] as const;
        const yIds = [randomUUID(), randomUUID()] as const;
        const pairedBefore = store.diagnostics().writes.paired;
        await lockOwner.query("BEGIN");
        transactionOpen = true;
        assert.equal(
          (
            await lockOwner.query({
              text: "SELECT operation_id FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2 FOR UPDATE",
              values: [generation, b.operationId],
            })
          ).rowCount,
          1,
        );
        const proofDeadline = performance.now() + 100;
        const waitsSchema = z
          .array(
            z.strictObject({
              pid: z.number().int().positive(),
              blockers: z.array(z.number().int().nonnegative()).max(8),
            }),
          )
          .max(2);

        async function pairWaits() {
          return waitsSchema.parse(
            (
              await observer.query<Record<string, unknown>>({
                text: `SELECT a.pid,pg_blocking_pids(a.pid) AS blockers FROM pg_stat_activity AS a
              WHERE a.datname=current_database() AND a.usename=$1 AND a.application_name='pqe.pro.control'
                AND a.state='active' AND a.wait_event_type='Lock'
                AND a.query LIKE 'WITH write_credentials AS MATERIALIZED (%' ORDER BY a.pid`,
                values: [fixture.config.user],
              })
            ).rows,
          );
        }

        function dispatch(id: string, receipt: OperationReceipt) {
          return store.dispatchAuthenticatedOperation(
            token,
            {
              kind: "settle",
              commandId: id,
              body: { receipt, report },
            },
            credential,
            {
              clock: systemClock,
              deadlineAtMs: systemClock.now() + 150,
              signal: new AbortController().signal,
            },
          );
        }

        const y = [dispatch(yIds[0], b), dispatch(yIds[1], a)];
        owner.track(Promise.allSettled(y));
        let yPid: number | undefined;

        while (performance.now() < proofDeadline) {
          const waiting = await pairWaits();
          const blocked = waiting.find((row) => row.blockers.includes(fixture.lockOwnerPid));

          if (blocked) {
            yPid = blocked.pid;
            break;
          }

          await pause(1);
        }

        assert.ok(yPid, "Observe the first original pair waiting on the owned operation B");
        const x = [dispatch(xIds[0], a), dispatch(xIds[1], b)];
        owner.track(Promise.allSettled(x));
        let serialized = false;

        while (performance.now() < proofDeadline) {
          const waiting = await pairWaits();
          serialized =
            waiting.some(
              (row) => row.pid === yPid && row.blockers.includes(fixture.lockOwnerPid),
            ) && waiting.some((row) => row.pid !== yPid && row.blockers.includes(yPid));

          if (serialized) {
            break;
          }

          await pause(1);
        }

        assert.equal(
          serialized,
          true,
          "Observe both original backends and the generation serialization dependency",
        );
        assert.equal(
          (
            await lockOwner.query({
              text: "SELECT operation_id FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2 FOR UPDATE NOWAIT",
              values: [generation, a.operationId],
            })
          ).rowCount,
          1,
          "The second pair cannot hold operation A while waiting for operation B",
        );
        await lockOwner.query("COMMIT");
        transactionOpen = false;
        const results = await Promise.all([...y, ...x]);
        assert.deepEqual(
          results,
          Array.from({ length: 4 }, () => ({ committed: true })),
        );
        assert.equal(store.diagnostics().writes.paired, pairedBefore + 2);
        const outcomes = z
          .array(
            z.strictObject({ command_id: z.uuid(), transaction: z.string().regex(/^[0-9]+$/u) }),
          )
          .length(4)
          .parse(
            (
              await observer.query<Record<string, unknown>>({
                text: "SELECT command_id::text,xmin::text AS transaction FROM pqe_control.outcomes WHERE scope_generation=$1 AND command_id=ANY($2::uuid[])",
                values: [generation, [...xIds, ...yIds]],
              })
            ).rows,
          );
        assert.deepEqual(
          new Set(outcomes.map((row) => row.command_id)),
          new Set([...xIds, ...yIds]),
        );
        const xTransactions = new Set(
          outcomes
            .filter((row) => xIds.some((id) => id === row.command_id))
            .map((row) => row.transaction),
        );
        const yTransactions = new Set(
          outcomes
            .filter((row) => yIds.some((id) => id === row.command_id))
            .map((row) => row.transaction),
        );
        assert.equal(xTransactions.size, 1);
        assert.equal(yTransactions.size, 1);
        assert.equal(new Set([...xTransactions, ...yTransactions]).size, 2);
        const states = (
          await observer.query<{ phase: string; resource_identity: unknown }>({
            text: "SELECT phase,resource_identity FROM pqe_control.operations WHERE generation=$1 AND operation_id=ANY($2::text[])",
            values: [generation, [a.operationId, b.operationId]],
          })
        ).rows;
        assert.equal(states.length, 2);
        assert.ok(states.every((row) => row.phase === "debt"));

        for (const row of states) {
          assert.deepEqual(row.resource_identity, identity);
        }

        await owner.settle(a);
        await owner.settle(b);
      },
    );
  } catch (error) {
    failed = true;
    primaryFailure = error;
  } finally {
    if (transactionOpen) {
      try {
        await lockOwner.query("ROLLBACK");
      } catch (error) {
        fixture.noteCleanupFailure("core_owner_rollback");
        cleanupFailures.push(error);
      }
    }
  }

  if (failed || cleanupFailures.length > 0) {
    throw new AggregateError(
      failed ? [primaryFailure, ...cleanupFailures] : cleanupFailures,
      "CONTROL_WRITE_PAIR_NATIVE_FAILED",
    );
  }
}
