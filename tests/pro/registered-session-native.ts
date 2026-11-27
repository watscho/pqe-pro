import { runControlWritePairNative } from "./control-write-pair-native.ts";
import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type { AuthenticatedOperationCommand } from "../../src/execution/application/coordination-service.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import { callContext } from "../../src/execution/application/task-boundary.ts";
import { operationReceiptSchema } from "../../src/execution/domain/control-contracts.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { AuthorityClient } from "../../src/execution/infrastructure/coordination/client.ts";
import { commandHash } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { ControlServer } from "../../src/execution/presentation/node/control-server.ts";
import type {
  GuardedControlV6NativeFixture,
  OwnedMetadataBackend,
} from "./control-v6-native-scenarios.ts";
import { controlV6NativeRelay } from "./control-v6-native-relay.ts";

type RegisteredCommand = Extract<
  AuthenticatedOperationCommand,
  { readonly kind: "begin_registered" }
>;
const tupleHashes = z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(128);
const factsSchema = z.strictObject({
  operation_count: z.number().int().nonnegative(),
  operations: tupleHashes,
  outcomes: tupleHashes,
  resources: tupleHashes,
});

function rejected(code: AuthorityError["code"]) {
  return (error: unknown) => {
    assert.ok(error instanceof AuthorityError);
    assert.equal(error.disposition, "not_started");
    assert.equal(error.code, code);
    return true;
  };
}

/** Called only by the existing guarded PG17/PG18 orchestrator; never a fixture substitute. */
export async function runRegisteredSessionNative(
  t: TestContext,
  fixture: GuardedControlV6NativeFixture,
) {
  const { store, observer, lockOwner, binding, token, credential } = fixture;
  assert.equal(fixture.proof.qualificationSet, activeQualification.qualificationSet);
  assert.equal(fixture.proof.exclusiveOwnershipVerified, true);
  assert.equal(fixture.proof.maximumUnits, 8);
  assert.equal(fixture.proof.metadataBackendUnits, 1);
  assert.equal(fixture.proof.applicationWorkers + fixture.proof.applicationLoad, 0);
  assert.equal(fixture.config.host, "127.0.0.1");
  assert.equal(
    fixture.config.port,
    fixture.proof.target === "control-pg17"
      ? activeQualification.ports.control
      : activeQualification.ports.pg18,
  );
  assert.equal(
    fixture.config.serverId,
    fixture.proof.target === "control-pg17"
      ? activeQualification.ids.control
      : activeQualification.ids.pg18,
  );
  const generation = binding.generation;
  const candidates: OperationReceipt[] = [];
  const originals: Promise<unknown>[] = [];
  const assertionIds: string[] = [];
  let source: OwnedMetadataBackend | undefined;
  let transactionOpen = false;
  let injected: "credential" | "draining" | undefined;
  let primaryFailure: unknown;
  let failed = false;
  const cleanupFailures: unknown[] = [];
  const credentialHash = createHash("sha256").update(credential).digest("hex");
  const revokedHash = createHash("sha256")
    .update(`native-fixture-revoked:${randomUUID()}`)
    .digest("hex");

  function remember(receipt: OperationReceipt) {
    assert.equal(receipt.generation, generation);
    assert.equal(
      candidates.some((candidate) => candidate.operationId === receipt.operationId),
      false,
    );
    candidates.push(receipt);
    return receipt;
  }
  function command(
    sourceId: string,
    identity: Readonly<Record<string, string | number>>,
  ): RegisteredCommand {
    const receipt = remember({
      generation,
      operationId: `v7.native.registered:${randomUUID()}`,
      sourceId,
    });
    return { kind: "begin_registered", commandId: randomUUID(), body: { ...receipt, identity } };
  }
  async function facts() {
    const result = await observer.query<Record<string, unknown>>({
      text: `SELECT g.operation_count,
        (SELECT coalesce(jsonb_agg(encode(sha256(record_send(ROW(o.xmin,o.ctid,o))),'hex') ORDER BY o.operation_id),'[]'::jsonb)
          FROM pqe_control.operations AS o WHERE o.generation=g.id) AS operations,
        (SELECT coalesce(jsonb_agg(encode(sha256(record_send(ROW(o.xmin,o.ctid,o))),'hex') ORDER BY o.command_id),'[]'::jsonb)
          FROM pqe_control.outcomes AS o WHERE o.scope_generation=g.id) AS outcomes,
        (SELECT coalesce(jsonb_agg(encode(sha256(record_send(ROW(r.xmin,r.ctid,r))),'hex') ORDER BY r.resource_hash),'[]'::jsonb)
          FROM pqe_control.resources AS r WHERE r.generation=g.id) AS resources
        FROM pqe_control.generations AS g WHERE g.id=$1`,
      values: [generation],
    });
    assert.equal(result.rows.length, 1);
    return factsSchema.parse(result.rows[0]);
  }
  async function settle(receipt: OperationReceipt) {
    assert.ok(source);
    await store.settle(token, randomUUID(), receipt, {
      state: "settled",
      unknownRemoteOutcomes: 0,
      resourceIdentity: source.identity,
    });
  }
  async function scenario(id: string, title: string, body: () => Promise<void>) {
    await fixture.renewAtBoundary();
    let passed = false;
    await t.test(`${fixture.proof.sourceProfile}: ${id} ${title}`, async () => {
      await body();
      passed = true;
    });
    assert.equal(passed, true, `${id}_FAILED`);
    assertionIds.push(id);
    await fixture.renewAtBoundary();
  }
  async function restoreInjection() {
    if (injected === undefined) {
      return;
    }
    const query =
      injected === "credential"
        ? {
            text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
            values: [generation, credentialHash, revokedHash],
          }
        : {
            text: "UPDATE pqe_control.generations SET state='active' WHERE id=$1 AND state='draining' AND token_hash=$2",
            values: [generation, credentialHash],
          };
    const restored = await lockOwner.query(query);
    assert.equal(restored.rowCount, 1, "Restore only the exact injected own-generation fact");
    injected = undefined;
  }
  async function waitForGenerationLock() {
    const started = performance.now();
    do {
      const result = await observer.query<Record<string, unknown>>({
        text: `SELECT pid,(extract(epoch FROM (clock_timestamp()-query_start))*1000)::double precision AS "queryAgeMs" FROM pg_stat_activity WHERE datname=current_database()
          AND application_name='pqe.pro.control' AND usename=$1 AND state='active' AND wait_event_type='Lock'
          AND query LIKE '%pqe_control.operation_begin_registered_v2%'
          AND $2::integer=ANY(pg_blocking_pids(pid))`,
        values: [fixture.config.user, fixture.lockOwnerPid],
      });
      assert.ok(result.rows.length <= 1);
      const waiting = z
        .array(
          z.strictObject({
            pid: z.number().int().positive(),
            queryAgeMs: z.number().nonnegative(),
          }),
        )
        .max(1)
        .parse(result.rows);
      const observed = waiting[0];

      if (observed && observed.queryAgeMs >= 50) {
        assert.ok(
          performance.now() - started < 150,
          "Observe the positive lock before the unchanged 250ms statement bound",
        );
        return observed;
      }

      if (!observed) {
        assert.equal(result.rows.length, 0);
      }

      await pause(1);
    } while (performance.now() - started < 150);
    throw new Error("REGISTERED_SESSION_GENERATION_WAIT_NOT_OBSERVED");
  }

  try {
    await fixture.renewAtBoundary();
    const registration = remember(
      await store.begin(token, randomUUID(), {
        generation,
        operationId: `v7.native.registered:${randomUUID()}`,
        sourceId: "v7.native.registered.startup",
      }),
    );
    source = await fixture.acquireMetadataAfterIntent(registration);
    const stream: unknown = Reflect.get(source.client.connection, "stream");
    assert.ok(stream instanceof TLSSocket && stream.authorized);
    const identity = source.identity;
    assert.equal(identity.generation, generation);
    assert.equal(
      identity.serverId,
      fixture.proof.sourceProfile === "pg17"
        ? activeQualification.ids.pg17
        : activeQualification.ids.pg18,
    );
    await store.acquired(token, randomUUID(), registration, identity);
    await settle(registration);

    await scenario(
      "RSN1",
      "one atomic running row, counter and receipt without another acquisition",
      async () => {
        const value = command("v7.native.registered.atomic", identity);
        const before = await facts();
        const receipt = operationReceiptSchema.parse(
          await store.dispatchAuthenticatedOperation(token, value, credential),
        );
        assert.deepEqual(receipt, {
          generation,
          operationId: value.body.operationId,
          sourceId: value.body.sourceId,
        });
        const after = await facts();
        assert.equal(after.operation_count, before.operation_count + 1);
        assert.equal(after.operations.length, before.operations.length + 1);
        assert.equal(after.outcomes.length, before.outcomes.length + 1);
        assert.deepEqual(after.resources, before.resources);
        const row = (
          await observer.query<Record<string, unknown>>({
            text: "SELECT phase,resource_identity,created_epoch::text AS epoch FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
            values: [generation, receipt.operationId],
          })
        ).rows[0];
        assert.deepEqual(row, {
          phase: "running",
          resource_identity: identity,
          epoch: token.epoch,
        });
        const outcome = (
          await observer.query<Record<string, unknown>>({
            text: "SELECT command_hash,outcome,scope_generation::text AS generation FROM pqe_control.outcomes WHERE command_id=$1",
            values: [value.commandId],
          })
        ).rows[0];
        assert.deepEqual(outcome, {
          command_hash: commandHash(value.kind, value.body),
          outcome: receipt,
          generation,
        });
        assert.ok(source);
        assert.equal(
          (await source.client.query<{ value: number }>("SELECT 1 AS value")).rows[0]?.value,
          1,
        );
        await settle(receipt);
      },
    );

    await runControlWritePairNative({
      fixture,
      identity,
      registeredCommand: (sourceId) => command(sourceId, identity),
      remember,
      settle,
      track: (promise) => {
        originals.push(promise);
      },
      scenario,
    });

    await scenario(
      "RSN2",
      "scoped replay preserves every own tuple and rejects changed command content",
      async () => {
        const value = command("v7.native.registered.replay", identity);
        await lockOwner.query("BEGIN");
        transactionOpen = true;
        await lockOwner.query(
          "SELECT singleton FROM pqe_control.authority WHERE singleton FOR NO KEY UPDATE",
        );
        const receipt = operationReceiptSchema.parse(
          await store.dispatchAuthenticatedOperation(token, value, credential),
        );
        await lockOwner.query("ROLLBACK");
        transactionOpen = false;
        const before = await facts();
        assert.deepEqual(
          await store.dispatchAuthenticatedOperation(token, value, credential),
          receipt,
        );
        assert.deepEqual(await facts(), before);
        await assert.rejects(
          store.dispatchAuthenticatedOperation(
            token,
            {
              ...value,
              body: { ...value.body, sourceId: "v7.native.registered.other" },
            },
            credential,
          ),
          rejected("CONTROL_REJECTED"),
        );
        assert.deepEqual(await facts(), before);
        await assert.rejects(
          store.dispatchAuthenticatedOperation(token, value, "b".repeat(64)),
          rejected("GENERATION_FENCED"),
        );
        assert.deepEqual(await facts(), before);
        await settle(receipt);
      },
    );

    await scenario(
      "RSN3",
      "foreign, unregistered and unsupported resource shapes make no writes",
      async () => {
        const missingRole: Record<string, string | number> = { ...identity };
        delete missingRole.role;
        const invalid: readonly {
          readonly resource: Readonly<Record<string, string | number>>;
          readonly code: AuthorityError["code"];
        }[] = [
          { resource: { ...identity, pid: identity.pid + 1000000 }, code: "CONTROL_REJECTED" },
          { resource: { ...identity, generation: randomUUID() }, code: "GENERATION_FENCED" },
          { resource: { ...identity, serverId: randomUUID() }, code: "GENERATION_FENCED" },
          { resource: { ...identity, extra: "unsupported" }, code: "CONTROL_REJECTED" },
          { resource: missingRole, code: "CONTROL_REJECTED" },
          {
            resource: { generation, providerId: randomUUID(), requestId: randomUUID() },
            code: "CONTROL_REJECTED",
          },
        ];
        for (const { resource, code } of invalid) {
          const before = await facts();
          await assert.rejects(
            store.dispatchAuthenticatedOperation(
              token,
              command("v7.native.registered.invalid", resource),
              credential,
            ),
            rejected(code),
          );
          assert.deepEqual(await facts(), before);
          assert.equal(store.healthy, true);
        }
        const before = await facts();
        assert.ok(BigInt(token.epoch) > 0n);
        const stale = { ...token, epoch: (BigInt(token.epoch) - 1n).toString() };
        await assert.rejects(
          store.dispatchAuthenticatedOperation(
            stale,
            command("v7.native.registered.stale", identity),
            credential,
          ),
          rejected("STALE_AUTHORITY_EPOCH"),
        );
        assert.deepEqual(await facts(), before);
      },
    );

    await scenario(
      "RSN4",
      "seven concurrent logical intents admit exactly the existing six-operation cap",
      async () => {
        assert.equal(fixture.config.maxOperationsPerSource, 6);
        const before = await facts();
        const pending = Array.from({ length: 7 }, () =>
          store.dispatchAuthenticatedOperation(
            token,
            command("v7.native.registered.cap", identity),
            credential,
          ),
        );
        originals.push(...pending);
        const results = await Promise.allSettled(pending);
        const receipts: OperationReceipt[] = [];
        let refused = 0;
        for (const result of results) {
          if (result.status === "fulfilled") {
            receipts.push(operationReceiptSchema.parse(result.value));
          } else {
            rejected("OVERLOADED")(result.reason);
            refused++;
          }
        }
        assert.equal(receipts.length, 6);
        assert.equal(refused, 1);
        const after = await facts();
        assert.equal(after.operation_count, before.operation_count + 6);
        assert.equal(after.operations.length, before.operations.length + 6);
        assert.equal(after.outcomes.length, before.outcomes.length + 6);
        assert.deepEqual(after.resources, before.resources);
        for (const receipt of receipts) {
          await settle(receipt);
        }
      },
    );

    for (const mutation of ["credential", "draining"] as const) {
      await scenario(
        mutation === "credential" ? "RSN5a" : "RSN5b",
        `fresh ${mutation} fencing after an observed generation lock`,
        async () => {
          const value = command("v7.native.registered.postwait", identity);
          const before = await facts();
          await lockOwner.query("BEGIN");
          transactionOpen = true;
          const query =
            mutation === "credential"
              ? {
                  text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND state='active' AND token_hash=$3",
                  values: [generation, revokedHash, credentialHash],
                }
              : {
                  text: "UPDATE pqe_control.generations SET state='draining' WHERE id=$1 AND state='active' AND token_hash=$2",
                  values: [generation, credentialHash],
                };
          assert.equal((await lockOwner.query(query)).rowCount, 1);
          const pending = store.dispatchAuthenticatedOperation(token, value, credential);
          const rejection = assert.rejects(pending, rejected("GENERATION_FENCED"));
          originals.push(Promise.allSettled([pending, rejection]));
          const waiting = await waitForGenerationLock();
          await lockOwner.query("COMMIT");
          transactionOpen = false;
          injected = mutation;
          await rejection;
          await restoreInjection();
          assert.deepEqual(await facts(), before);
          assert.equal(store.healthy, true);
          const timing = store
            .diagnostics()
            .pool.timings.recentSlow.find(
              (span) => span.correlation?.commandId === value.commandId,
            );
          assert.ok(timing);
          assert.ok(timing.correlation);
          assert.equal(timing.statement, "pqe_control_operation_begin_registered_v2");
          assert.equal(timing.correlation.serverId, fixture.config.serverId);
          assert.equal(timing.correlation.backendPid, waiting.pid);
          assert.equal(
            timing.failed,
            false,
            "A logical fencing rejection is a successful SQL result",
          );
          t.diagnostic(
            JSON.stringify({ phase: "command-backend-correlation", ...timing.correlation }),
          );
        },
      );
    }

    await scenario(
      "RSN6",
      "real HTTPS lost combined ACK resolves one receipt without a second acquired RPC",
      async () => {
        const server = new ControlServer(fixture.service, systemClock, fixture.tls);
        let relay: Awaited<ReturnType<typeof controlV6NativeRelay>> | undefined;
        let authority: AuthorityClient | undefined;
        try {
          await server.listen("127.0.0.1", 0);
          const address = server.server.address();
          assert.ok(address && typeof address === "object");
          relay = await controlV6NativeRelay({
            origin: `https://127.0.0.1:${address.port}`,
            ca: fixture.tls.ca,
            tls: fixture.tls,
          });
          assert.equal(relay.address, "127.0.0.1");
          authority = new AuthorityClient({
            endpoint: `https://127.0.0.1:${relay.port}`,
            ca: fixture.tls.ca,
            servername: "localhost",
            credential,
            binding,
            clock: systemClock,
            registeredBorrow: true,
          });
          await authority.verify();
          assert.ok(authority.beginRegistered);
          const expected = remember({
            generation,
            operationId: `v7.native.registered:${randomUUID()}`,
            sourceId: "v7.native.registered.wire",
          });
          const before = await facts();
          const wireBefore = relay.snapshot();
          relay.dropNext("begin_registered");
          const context = callContext({
            requestId: randomUUID(),
            operationId: expected.operationId,
            tenantId: "native-control-proof",
            kind: "authorization",
            clock: systemClock,
            signal: new AbortController().signal,
            deadlineAtMs: systemClock.now() + 200,
          });
          const receipt = await authority.beginRegistered(context, expected.sourceId, identity);
          assert.deepEqual(receipt, expected);
          const timing = authority
            .intentTimings()
            .records.find((record) => record.operationId === expected.operationId);
          assert.ok(timing);
          assert.equal(timing.outcome, "recovered");
          assert.equal(timing.command, "begin_registered");
          assert.equal(timing.requestId, context.requestId);
          assert.equal(timing.timingUnavailable, false);
          assert.ok(
            timing.queueMs !== null &&
              timing.rpcMs !== null &&
              timing.lookupMs !== null &&
              timing.totalMs !== null,
          );
          assert.ok(timing.queueMs + timing.rpcMs + timing.lookupMs <= timing.totalMs + 0.000001);
          context.throwIfExpired();
          const wireAfter = relay.snapshot();
          assert.equal(
            wireAfter.forwarded.begin_registered - wireBefore.forwarded.begin_registered,
            1,
          );
          assert.equal(wireAfter.lost.begin_registered - wireBefore.lost.begin_registered, 1);
          assert.equal(wireAfter.forwarded.lookup - wireBefore.forwarded.lookup, 1);
          assert.equal(wireAfter.forwarded.acquired - wireBefore.forwarded.acquired, 0);
          assert.deepEqual(wireAfter.armed, []);
          const after = await facts();
          assert.equal(after.operations.length, before.operations.length + 1);
          assert.equal(after.outcomes.length, before.outcomes.length + 1);
          assert.equal(after.operation_count, before.operation_count + 1);
          assert.deepEqual(after.resources, before.resources);
          assert.equal(authority.healthy(), true);
          await authority.settle(receipt, {
            state: "settled",
            unknownRemoteOutcomes: 0,
            resourceIdentity: identity,
          });
        } finally {
          try {
            authority?.close();
          } catch (error) {
            fixture.noteCleanupFailure("core_https_cleanup");
            cleanupFailures.push(error);
          }
          for (const close of [
            async () => await relay?.close(),
            async () => await server.close(),
          ]) {
            try {
              await close();
            } catch (error) {
              fixture.noteCleanupFailure("core_https_cleanup");
              cleanupFailures.push(error);
            }
          }
        }
      },
    );
  } catch (error) {
    failed = true;
    primaryFailure = error;
  } finally {
    if (transactionOpen) {
      try {
        await lockOwner.query("ROLLBACK");
        transactionOpen = false;
      } catch (error) {
        fixture.noteCleanupFailure("barrier_owner_rollback");
        cleanupFailures.push(error);
      }
    }
    await Promise.allSettled(originals);
    try {
      await restoreInjection();
    } catch (error) {
      fixture.noteCleanupFailure("barrier_fixture_restore");
      cleanupFailures.push(error);
    }
    if (source !== undefined) {
      try {
        await source.close();
        assert.equal(
          await fixture.probe.verify(source.identity),
          true,
          "Actual positive backend absence precedes final settlement",
        );
        assert.equal(
          store.healthy,
          true,
          "Uncertain commands remain owned by the outer guarded retirement",
        );
        await fixture.renewAtBoundary();
        for (const receipt of candidates) {
          const rows = (
            await observer.query<Record<string, unknown>>({
              text: "SELECT source_id,phase,resource_identity FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
              values: [generation, receipt.operationId],
            })
          ).rows;
          assert.ok(rows.length <= 1);
          const row = rows[0];
          if (row === undefined || row.phase === "settled") {
            continue;
          }
          assert.equal(row.source_id, receipt.sourceId);
          assert.deepEqual(row.resource_identity, source.identity);
          await settle(receipt);
        }
        assert.equal(
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT count(*)::integer AS pending FROM pqe_control.operations WHERE generation=$1 AND phase<>'settled'",
              values: [generation],
            })
          ).rows[0]?.pending,
          0,
        );
      } catch (error) {
        fixture.noteCleanupFailure("core_source_close");
        cleanupFailures.push(error);
      }
    }
  }
  if (failed || cleanupFailures.length > 0) {
    throw new AggregateError(
      failed ? [primaryFailure, ...cleanupFailures] : cleanupFailures,
      "REGISTERED_SESSION_NATIVE_FAILED",
    );
  }
  assert.ok(source);
  await fixture.assertOwnershipCheckpoint();
  return Object.freeze({
    assertionIds,
    target: fixture.proof.target,
    sourceProfile: fixture.proof.sourceProfile,
    scope:
      "actual-TLS-metadata-backend-and-control-contract; application-inventory-is-a-separate-gate",
    metadataIdentity: source.identity,
    positiveBackendAbsence: true,
    maximumUnits: 8,
    unchangedStatementTimeoutMs: 250,
  });
}
