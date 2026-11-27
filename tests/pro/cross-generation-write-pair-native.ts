import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Client } from "pg";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type { AuthorityToken } from "../../src/execution/application/distributed-ports.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import { operationReceiptSchema } from "../../src/execution/domain/control-contracts.ts";
import type { PostgresCoordinationStore } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";

interface GenerationScope {
  readonly id: string;
  readonly credential: string;
}

/** Reuses two already-admitted idle runtimes and the existing operational observer. */
export async function runCrossGenerationWritePairNative(input: {
  readonly context: TestContext;
  readonly stores: readonly [PostgresCoordinationStore, PostgresCoordinationStore];
  readonly roles: readonly [string, string];
  readonly token: AuthorityToken;
  readonly scopes: readonly [GenerationScope, GenerationScope];
  readonly observer: Client;
}): Promise<void> {
  const { stores, observer, token, scopes } = input;
  const originals: Promise<OperationReceipt>[] = [];
  const receipts: OperationReceipt[] = [];
  const settled = new Set<string>();
  let lockHeld = false;
  let completed = false;

  function start(store: PostgresCoordinationStore, scope: GenerationScope) {
    const commandId = randomUUID();
    const body = {
      generation: scope.id,
      operationId: "cross-generation-pair:" + randomUUID(),
      sourceId: "data",
    };
    const budget = {
      clock: systemClock,
      deadlineAtMs: systemClock.now() + 150,
      signal: new AbortController().signal,
    };
    const result = store
      .dispatchAuthenticatedOperation(
        token,
        { kind: "begin", commandId, body },
        scope.credential,
        budget,
      )
      .then((value) => {
        const receipt = operationReceiptSchema.parse(value);
        assert.deepEqual(receipt, body);
        receipts.push(receipt);

        return receipt;
      });
    originals.push(result);
    void result.catch(() => undefined);

    return { commandId, result, body };
  }

  async function settleKnown(): Promise<void> {
    await Promise.allSettled(originals);
    for (const receipt of receipts) {
      const key = JSON.stringify(receipt);
      if (settled.has(key)) {
        continue;
      }

      // This helper never acquires or dispatches a source operation.
      await stores[0].settle(token, randomUUID(), receipt, {
        state: "settled",
        unknownRemoteOutcomes: 0,
      });
      settled.add(key);
    }
  }

  async function sharedCommit(ids: readonly string[]): Promise<string> {
    const rows = z
      .array(
        z.strictObject({
          command_id: z.uuid(),
          scope_generation: z.uuid(),
          transaction: z.string().regex(/^[0-9]+$/u),
        }),
      )
      .length(2)
      .parse(
        (
          await observer.query<Record<string, unknown>>({
            text: "SELECT command_id::text,scope_generation::text,xmin::text AS transaction FROM pqe_control.outcomes WHERE command_id=ANY($1::uuid[])",
            values: [ids],
          })
        ).rows,
      );
    assert.deepEqual(new Set(rows.map((row) => row.command_id)), new Set(ids));
    assert.deepEqual(
      new Set(rows.map((row) => row.scope_generation)),
      new Set(scopes.map((s) => s.id)),
    );
    const transactions = new Set(rows.map((row) => row.transaction));
    assert.equal(transactions.size, 1);
    const transaction = rows[0]?.transaction;
    assert.ok(transaction);

    return transaction;
  }

  async function waiting(role: string, blockingPid: number): Promise<number> {
    const deadline = performance.now() + 100;
    while (performance.now() < deadline) {
      await observer.query("SELECT pg_stat_clear_snapshot()");
      const rows = await observer.query<{ pid: number }>({
        text: "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND state='active' AND wait_event_type='Lock' AND $2::integer=ANY(pg_blocking_pids(pid)) AND query LIKE 'WITH write_credentials AS MATERIALIZED (%'",
        values: [role, blockingPid],
      });
      const pid = rows.rows[0]?.pid;
      if (pid) {
        return pid;
      }

      await pause(1);
    }

    throw new Error("CROSS_GENERATION_PAIR_WAIT_NOT_OBSERVED");
  }

  try {
    await input.context.test(
      "independently authenticated generations share a commit and opposing pairs lock generations in one order",
      async () => {
        await stores[0].renew(token);
        const before = stores[0].diagnostics().writes.paired;
        const a = start(stores[0], scopes[0]);
        const b = start(stores[0], scopes[1]);
        await Promise.all([a.result, b.result]);
        await sharedCommit([a.commandId, b.commandId]);
        assert.equal(stores[0].diagnostics().writes.paired, before + 1);
        await settleKnown();

        const generationFingerprint = async () =>
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT encode(sha256(convert_to(row_to_json(g)::text,'UTF8')),'hex') AS row_hash,xmin::text AS version FROM pqe_control.generations g WHERE id=$1",
              values: [scopes[1].id],
            })
          ).rows;
        const protectedSibling = await generationFingerprint();
        const pairsBeforeRejection = stores[0].diagnostics().writes.paired;
        const allowed = start(stores[0], scopes[0]);
        const wrongCredential = start(stores[0], {
          ...scopes[1],
          credential: scopes[0].credential,
        });
        const refusal = assert.rejects(
          wrongCredential.result,
          (error: unknown) =>
            error instanceof AuthorityError &&
            error.disposition === "not_started" &&
            error.code === "GENERATION_FENCED",
        );
        await Promise.all([allowed.result, refusal]);
        assert.equal(stores[0].diagnostics().writes.paired, pairsBeforeRejection + 1);
        assert.deepEqual(await generationFingerprint(), protectedSibling);
        const independentlyCommitted = await observer.query<{ command_id: string }>({
          text: "SELECT command_id::text FROM pqe_control.outcomes WHERE command_id=ANY($1::uuid[])",
          values: [[allowed.commandId, wrongCredential.commandId]],
        });
        assert.deepEqual(independentlyCommitted.rows, [{ command_id: allowed.commandId }]);
        await settleKnown();

        await stores[0].renew(token);
        const lower = scopes[0].id < scopes[1].id ? scopes[0] : scopes[1];
        const higher = lower === scopes[0] ? scopes[1] : scopes[0];
        await observer.query("BEGIN");
        lockHeld = true;
        const ownerPid = z
          .number()
          .int()
          .positive()
          .parse(
            (await observer.query<Record<string, unknown>>("SELECT pg_backend_pid() AS pid"))
              .rows[0]?.pid,
          );
        await observer.query({
          text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
          values: [higher.id],
        });

        const x = [start(stores[0], higher), start(stores[0], lower)];
        const firstPid = await waiting(input.roles[0], ownerPid);
        await observer.query("SAVEPOINT lower_generation_probe");
        await assert.rejects(
          observer.query({
            text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE NOWAIT",
            values: [lower.id],
          }),
          (error: unknown) => error instanceof Error && Reflect.get(error, "code") === "55P03",
        );
        await observer.query("ROLLBACK TO SAVEPOINT lower_generation_probe");

        const y = [start(stores[1], lower), start(stores[1], higher)];
        await waiting(input.roles[1], firstPid);
        const commandIds = [...x, ...y].map((command) => command.commandId);
        const pending = await observer.query<{ count: number }>({
          text: "SELECT count(*)::integer AS count FROM pqe_control.outcomes WHERE command_id=ANY($1::uuid[])",
          values: [commandIds],
        });
        assert.equal(
          pending.rows[0]?.count,
          0,
          "Neither pair publishes before both generation fences",
        );
        await observer.query("COMMIT");
        lockHeld = false;
        await Promise.all([...x, ...y].map((command) => command.result));
        const firstTransaction = await sharedCommit(x.map((command) => command.commandId));
        const secondTransaction = await sharedCommit(y.map((command) => command.commandId));
        assert.notEqual(firstTransaction, secondTransaction);
        await settleKnown();
        completed = true;
      },
    );
  } finally {
    try {
      if (lockHeld) {
        await observer.query("ROLLBACK");
      }
    } finally {
      await settleKnown();
    }
  }

  assert.equal(completed, true, "CROSS_GENERATION_PAIR_NATIVE_FAILED");
}
