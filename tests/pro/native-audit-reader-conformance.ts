import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setImmediate as checkpoint } from "node:timers/promises";
import { Client, DatabaseError } from "pg";
import { z } from "zod";
import { connectionConfig } from "./profiles.mjs";
import {
  nativeAuditReaderObservation,
  withNativeAuditReaders,
  type NativeAuditReaders,
} from "./native-audit-readers.ts";
import { nativeAuditQuiescence } from "./native-audit-quiescence.ts";
import { fingerprintQuiescenceFactsSql } from "./control-v6-bootstrap-state.mjs";

function latch() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  assert.ok(resolve);

  return { promise, resolve };
}

/** Metadata-only faults run before any actor or fingerprint grant, within the original parent. */
export async function assertNativeAuditReaderConformance(input: {
  readonly owner: Client;
  readonly expected: { readonly database: string; readonly id: string };
  readonly verifyBoundary: () => Promise<void>;
  readonly test: TestContext;
}) {
  async function expectStatementFailure(
    client: Client,
    statement: string,
    code: string,
    transactionStatus: "I" | "E",
  ): Promise<void> {
    assert.equal(Reflect.get(client, "readyForQuery"), true);
    assert.equal(Reflect.get(client, "_activeQuery"), null);
    const ready = latch();
    let confirmed = false;
    const onReady = () => {
      confirmed = true;
      ready.resolve();
    };
    const onAbort = () => ready.resolve();
    input.test.signal.throwIfAborted();
    client.connection.once("readyForQuery", onReady);
    input.test.signal.addEventListener("abort", onAbort, { once: true });

    try {
      // ErrorResponse rejects pg's query before ReadyForQuery; both original responses belong here.
      await assert.rejects(
        client.query(statement),
        (error: unknown) => error instanceof DatabaseError && error.code === code,
      );
      await ready.promise;
      input.test.signal.throwIfAborted();
      assert.equal(confirmed, true, "NATIVE_AUDIT_ERROR_SETTLEMENT_UNCONFIRMED");
      assert.equal(client.getTransactionStatus(), transactionStatus);
    } finally {
      client.connection.off("readyForQuery", onReady);
      input.test.signal.removeEventListener("abort", onAbort);
      ready.resolve();
    }
  }

  const proofs: string[] = [];
  let completedScope: NativeAuditReaders | undefined;

  await withNativeAuditReaders({
    ...input,
    work: async (readers) => {
      completedScope = readers;
      const guard = (client: Client) =>
        nativeAuditQuiescence(readers, client, input.verifyBoundary);
      await guard(readers.owner);
      const observation = nativeAuditReaderObservation(readers, readers.outcomes);

      // Warm the connection-local plans before injecting every live-context/ownership fault.
      for (const member of [readers.owner, readers.operations, readers.outcomes]) {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await guard(member);
        }
        const prepared = await member.query({
          text: `SELECT count(*)::integer AS plans,
            coalesce(bool_and(name=$1::text AND statement=$2::text),false) AS exact_sql,
            coalesce(sum(generic_plans+custom_plans),0)::text AS executions
            FROM pg_prepared_statements`,
          values: ["pqe_native_audit_census_v1", fingerprintQuiescenceFactsSql(true)],
        });
        const rows = z
          .array(
            z.strictObject({
              plans: z.literal(1),
              exact_sql: z.literal(true),
              executions: z
                .string()
                .regex(/^[0-9]{1,8}$/u)
                .refine((value) => BigInt(value) >= 8n),
            }),
          )
          .length(1)
          .parse(prepared.rows);
        assert.equal(rows.length, 1);
        await guard(member);
      }
      proofs.push("one_bounded_named_plan_rechecks_every_live_fault");

      try {
        await readers.outcomes.query("BEGIN READ ONLY");
        await assert.rejects(guard(readers.outcomes), /NATIVE_AUDIT_TRANSACTION_NOT_IDLE/u);
        await expectStatementFailure(readers.outcomes, "SELECT 1/0", "22012", "E");
        await assert.rejects(guard(readers.outcomes), /NATIVE_AUDIT_TRANSACTION_NOT_IDLE/u);
      } finally {
        await readers.outcomes.query("ROLLBACK");
      }
      await guard(readers.outcomes);
      proofs.push("open_and_failed_transactions_cannot_reuse_statistics");

      await readers.owner.query("SELECT pg_advisory_lock(1347503414,7)");
      const blocked = readers.outcomes.query("SELECT pg_advisory_lock(1347503414,7)");
      const blockedSettlement = Promise.allSettled([blocked]);
      try {
        await assert.rejects(guard(readers.outcomes), /NATIVE_AUDIT_CLIENT_NOT_READY/u);
      } finally {
        await readers.owner.query("SELECT pg_advisory_unlock(1347503414,7)");
        await blockedSettlement;
        await readers.outcomes.query("SELECT pg_advisory_unlock(1347503414,7)");
      }
      const [blockedResult] = await blockedSettlement;
      assert.ok(blockedResult);
      if (blockedResult.status === "rejected") {
        throw blockedResult.reason;
      }
      await guard(readers.outcomes);
      proofs.push("pending_original_cannot_claim_idle_statistics");

      assert.ok(Object.isFrozen(readers));
      assert.ok(Object.isFrozen(observation.identities));
      await assert.rejects(
        withNativeAuditReaders({ ...input, work: async () => undefined }),
        /NATIVE_AUDIT_OWNER_ALREADY_ACTIVE/u,
      );
      proofs.push("bounded_non_reentrant_owner");

      await expectStatementFailure(
        readers.operations,
        "UPDATE pqe_control.operations SET phase=phase WHERE false",
        "25006",
        "I",
      );
      await guard(readers.operations);
      proofs.push("read_only_mutation_refused");

      try {
        await readers.outcomes.query("SET default_transaction_read_only=off");
        await assert.rejects(guard(readers.outcomes), z.ZodError);
      } finally {
        await readers.outcomes.query("SET default_transaction_read_only=on");
      }
      await guard(readers.outcomes);
      proofs.push("read_write_context_refused");

      try {
        await readers.outcomes.query("SET max_parallel_workers_per_gather=2");
        await assert.rejects(guard(readers.outcomes), z.ZodError);
      } finally {
        await readers.outcomes.query("SET max_parallel_workers_per_gather=0");
      }
      await guard(readers.outcomes);
      for (const [client, relation] of [
        [readers.operations, "operations"],
        [readers.outcomes, "outcomes"],
      ] as const) {
        const rows = z
          .array(
            z.strictObject({
              "QUERY PLAN": z.array(z.record(z.string(), z.unknown())).length(1),
            }),
          )
          .length(1)
          .parse(
            (
              await client.query(
                `EXPLAIN (FORMAT JSON) SELECT count(*) FROM pqe_control.${relation}`,
              )
            ).rows,
          );
        const root = rows[0]?.["QUERY PLAN"][0];
        assert.ok(root);
        const pending = [{ value: root.Plan, depth: 0 }];
        let visited = 0;
        while (pending.length > 0) {
          const next = pending.pop();
          assert.ok(next);
          visited += 1;
          assert.ok(next.depth <= 8 && visited <= 64, "NATIVE_AUDIT_PLAN_BOUND");
          const node = z.record(z.string(), z.unknown()).parse(next.value);
          const kind = z.string().min(1).max(64).parse(node["Node Type"]);
          assert.notEqual(kind, "Gather", "NATIVE_AUDIT_PARALLEL_COUNT_PLAN");
          assert.notEqual(kind, "Gather Merge", "NATIVE_AUDIT_PARALLEL_COUNT_PLAN");
          z.literal(false).parse(node["Parallel Aware"]);
          const children = z
            .array(z.unknown())
            .max(16)
            .parse(node.Plans ?? []);
          for (const child of children) {
            pending.push({ value: child, depth: next.depth + 1 });
          }
        }
      }
      proofs.push("initial_and_final_counts_cannot_launch_parallel_workers");

      try {
        await readers.outcomes.query("SET application_name='pqe.audit.foreign.identity'");
        await assert.rejects(guard(readers.owner), /NATIVE_AUDIT_READER_IDENTITY_LOST/u);
      } finally {
        await readers.outcomes.query({
          text: "SELECT set_config('application_name',$1,false)",
          values: [observation.current.application_name],
        });
      }
      await guard(readers.owner);
      proofs.push("exact_peer_identity_required");

      try {
        assert.deepEqual(
          (await input.owner.query("SELECT pg_advisory_unlock(1347503414,6) AS unlocked")).rows,
          [{ unlocked: true }],
        );
        await assert.rejects(guard(readers.operations), /CONTROL_V6_QUIESCENCE_MUTEX_LOST/u);
      } finally {
        await input.owner.query("SELECT pg_advisory_lock(1347503414,6)");
      }
      await guard(readers.owner);
      proofs.push("original_mutex_required");

      // One deliberately foreign probe plus three registered sessions fits the eight operator units.
      const foreign = new Client({
        ...(await connectionConfig("control", "pqe_pro_owner")),
        application_name: "pqe.audit.foreign.probe",
        connectionTimeoutMillis: 1000,
        statement_timeout: 2000,
        query_timeout: 3000,
        options:
          "-c default_transaction_read_only=on -c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000",
      });
      let foreignTransportFailed = false;
      foreign.on("error", () => {
        foreignTransportFailed = true;
      });
      try {
        await input.verifyBoundary();
        await foreign.connect();
        await assert.rejects(guard(readers.owner), /CONTROL_V6_QUIESCENCE_OTHER_CLIENTS/u);
      } finally {
        await foreign.end();
      }
      assert.equal(foreignTransportFailed, false);
      await guard(readers.owner);
      proofs.push("foreign_read_only_peer_refused");

      const custodyFailure = new Error("NATIVE_AUDIT_INJECTED_CUSTODY_LOSS");
      let calls = 0;
      await assert.rejects(
        nativeAuditQuiescence(readers, readers.owner, async () => {
          calls += 1;
          if (calls === 2) {
            throw custodyFailure;
          }
          await input.verifyBoundary();
        }),
        (error: unknown) => error === custodyFailure,
      );
      assert.equal(calls, 2);
      proofs.push("post_read_custody_required");

      await readers.outcomes.end();
      await assert.rejects(
        guard(readers.owner),
        /NATIVE_AUDIT_(?:TLS_CLOSED|READER_IDENTITY_LOST|READER_TRANSPORT)/u,
      );
      proofs.push("closed_reader_refused");
    },
  });
  assert.ok(completedScope);
  assert.throws(
    () => nativeAuditReaderObservation(completedScope, input.owner),
    /NATIVE_AUDIT_READERS_NOT_LIVE/u,
  );
  proofs.push("completed_scope_cannot_be_reused");

  const releaseClose = latch();
  const closeStarted = latch();
  const failure = new Error("NATIVE_AUDIT_INJECTED_WORK_FAILURE");
  let settled = false;
  const pending = withNativeAuditReaders({
    ...input,
    work: async (readers) => {
      const originalEnd = readers.operations.end.bind(readers.operations);
      input.test.mock.method(readers.operations, "end", async () => {
        closeStarted.resolve();
        await releaseClose.promise;
        await originalEnd();
      });
      throw failure;
    },
  }).finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(pending, (error: unknown) => error === failure);
  try {
    const closing = await Promise.race([
      closeStarted.promise.then(() => true),
      pending.then(
        () => false,
        () => false,
      ),
    ]);
    assert.equal(closing, true);
    await checkpoint();
    assert.equal(settled, false, "NATIVE_AUDIT_RELEASED_PENDING_CLOSE");
  } finally {
    releaseClose.resolve();
    await rejected;
  }
  proofs.push("original_failure_waits_for_all_closes");

  return Object.freeze({
    proofs: Object.freeze(proofs),
    maximumFaultSessions: 4,
    maximumAuditSessions: 3,
  });
}
