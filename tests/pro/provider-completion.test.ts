import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import {
  providerCompletionQuery,
  readProviderCompletion,
} from "../../src/reference-provider/infrastructure/provider-completion.ts";
import {
  providerAdmissionQuery,
  readProviderAdmission,
} from "../../src/reference-provider/infrastructure/provider-admission.ts";
import type {
  RuntimeBinding,
  RuntimeReceipt,
} from "../../src/execution/application/distributed-ports.ts";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { providerFixture } from "./provider-fixture.ts";
import { attemptFixtureReleases } from "./fixture-startup.ts";

void test("provider admission and completion preserve fencing, cancellation and rollback across actual PostgreSQL waits", async (context) => {
  const created: RuntimeBinding[] = [];
  const connectionReleases: {
    readonly stage: "postgres_probe_close";
    readonly release: () => Promise<void>;
  }[] = [];
  const fixture = await providerFixture({
    blockProductId: "completion-unused-business-barrier",
    destinations: [
      ["completion-destination", { version: "v1", days: 2, feeMinor: "450", currency: "GEL" }],
    ],
    onCreated(binding) {
      created.push(binding);
    },
  });
  context.after(async () => {
    try {
      const failures = await attemptFixtureReleases(connectionReleases);
      if (failures.length) {
        throw new AggregateError(
          failures.map((failure) => failure.error),
          "PROVIDER_COMPLETION_CLIENT_CLEANUP_UNCONFIRMED",
        );
      }
    } finally {
      await fixture.close();
    }
  });
  const profile = await guardProfile("control");
  const role = z
    .strictObject({
      serverId: z.literal(profile.id),
      role: z.literal("pqe_provider_writer_1"),
      password: z.string(),
    })
    .parse(
      JSON.parse(await readFile(join(profile.directory, "pqe_provider_writer_1.json"), "utf8")),
    );
  const adminConfig = await connectionConfig("control", "pqe_pro_owner");
  const lockOwner = new Client({ ...adminConfig, application_name: "pqe.pro.completion-lock" });
  const completionApplication = `pqe.pro.completion.${randomUUID()}`;
  const completion = new Client({
    ...adminConfig,
    user: role.role,
    password: role.password,
    statement_timeout: 250,
    query_timeout: 500,
    application_name: completionApplication,
    options:
      "-c synchronous_commit=on -c idle_in_transaction_session_timeout=500 -c transaction_timeout=1000",
  });
  const proofs = new Map<string, RuntimeReceipt>();
  const operationIds: string[] = [];
  const pending: Promise<unknown>[] = [];
  let completionConnected = false;
  let lockConnected = false;
  let completed = false;
  let completionClosing: Promise<void> | undefined;
  let lockClosing: Promise<void> | undefined;
  const closeCompletion = () => (completionClosing ??= completion.end());
  const closeLock = () => (lockClosing ??= lockOwner.end());
  connectionReleases.push(
    { stage: "postgres_probe_close", release: closeCompletion },
    { stage: "postgres_probe_close", release: closeLock },
  );

  function observe<T>(promise: Promise<T>): Promise<T> {
    pending.push(promise);
    void promise.catch(() => undefined);

    return promise;
  }

  async function fence(binding: RuntimeBinding) {
    const proof = proofs.get(binding.generation) ?? (await fixture.fence(binding));
    proofs.set(binding.generation, proof);

    return proof;
  }

  async function unsettled() {
    return z
      .number()
      .int()
      .nonnegative()
      .parse(
        (
          await fixture.admin.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.provider_operations WHERE provider_id=$1 AND state<>'settled'",
            values: [fixture.providerId],
          })
        ).rows[0]?.count,
      );
  }

  async function ownerEpoch(binding: RuntimeBinding) {
    const row = z
      .strictObject({
        epoch: z.string(),
        generation: z.literal(binding.generation),
        runtime: z.literal(binding.runtimeId),
        container: z.literal(binding.containerId),
      })
      .parse(
        (
          await fixture.admin.query<Record<string, unknown>>(
            "SELECT owner_epoch::text AS epoch,owner_generation::text AS generation,owner_runtime AS runtime,owner_container AS container FROM pqe_control.provider_identity WHERE singleton",
          )
        ).rows[0],
      );

    return row.epoch;
  }

  async function insertOwnedOperation(binding: RuntimeBinding, label: string) {
    const operationId = createHash("sha256").update(`${binding.generation}:${label}`).digest("hex");
    const generation = randomUUID();
    operationIds.push(operationId);

    // These rows represent only owned metadata; no business computation is dispatched.
    await fixture.admin.query("BEGIN");
    try {
      await fixture.admin.query(
        "SELECT singleton FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
      );
      await ownerEpoch(binding);
      await fixture.admin.query({
        text: `INSERT INTO pqe_control.provider_operations
          (provider_id,operation_id,generation,owner_runtime,owner_container,owner_generation,state,value,input_hash)
          VALUES($1,$2,$3,$4,$5,$6,'running','null'::jsonb,$7)`,
        values: [
          fixture.providerId,
          operationId,
          generation,
          binding.runtimeId,
          binding.containerId,
          binding.generation,
          "d".repeat(64),
        ],
      });
      await fixture.admin.query(
        "UPDATE pqe_control.provider_identity SET stored_operations=stored_operations+1 WHERE singleton",
      );
      await fixture.admin.query("COMMIT");
    } catch (error) {
      await fixture.admin.query("ROLLBACK");
      throw error;
    }

    return { operationId, generation };
  }

  async function readOperation(operationId: string) {
    return z
      .strictObject({
        state: z.enum(["running", "unknown", "settled"]),
        outcome: z.enum(["ready", "cancelled", "rejected"]).nullable(),
        value: z.unknown(),
        revision: z.number().int().positive(),
      })
      .parse(
        (
          await fixture.admin.query<Record<string, unknown>>({
            text: "SELECT state,outcome,value,revision::integer FROM pqe_control.provider_operations WHERE provider_id=$1 AND operation_id=$2",
            values: [fixture.providerId, operationId],
          })
        ).rows[0],
      );
  }

  async function finish(
    binding: RuntimeBinding,
    epoch: string,
    operationId: string,
    change?: {
      readonly epoch?: string;
      readonly generation?: string;
      readonly runtime?: string;
      readonly container?: string;
      readonly corruptResult?: boolean;
    },
  ) {
    await completion.query("BEGIN");
    try {
      const result = await completion.query<Record<string, unknown>>({
        ...providerCompletionQuery,
        values: [
          fixture.providerId,
          operationId,
          "ready",
          JSON.stringify({ public: "completed" }),
          change?.generation ?? binding.generation,
          change?.epoch ?? epoch,
          change?.runtime ?? binding.runtimeId,
          change?.container ?? binding.containerId,
        ],
      });
      const raw = change?.corruptResult
        ? result.rows.map((row) => ({ ...row, extra: true }))
        : result.rows;
      const row = readProviderCompletion(raw, {
        providerId: fixture.providerId,
        operationId,
        epoch,
        owner: binding,
      });
      await completion.query("COMMIT");

      return row;
    } catch (error) {
      await completion.query("ROLLBACK");
      throw error;
    }
  }

  async function stored() {
    return z
      .number()
      .int()
      .nonnegative()
      .parse(
        (
          await fixture.admin.query<Record<string, unknown>>(
            "SELECT stored_operations FROM pqe_control.provider_identity WHERE singleton",
          )
        ).rows[0]?.stored_operations,
      );
  }

  function newOperation(label: string) {
    const operationId = createHash("sha256")
      .update(`${fixture.providerId}:${randomUUID()}:${label}`)
      .digest("hex");
    operationIds.push(operationId);

    return { operationId, generation: randomUUID() };
  }

  async function admit(
    binding: RuntimeBinding,
    epoch: string,
    operation: { readonly operationId: string; readonly generation: string },
    options: {
      readonly expired?: boolean;
      readonly hash?: string;
      readonly corruptResult?: boolean;
      readonly quotaFull?: boolean;
      readonly activeLimit?: number;
    } = {},
  ) {
    await completion.query("BEGIN");
    try {
      // The admission statement needs a fresh snapshot after this lock wait.
      const locked = (
        await completion.query<Record<string, unknown>>(
          "SELECT owner_epoch::text AS epoch FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
        )
      ).rows[0];
      assert.equal(locked?.epoch, epoch, "PROVIDER_EPOCH_FENCED");
      const temporaryLimits = options.quotaFull === true || options.activeLimit !== undefined;
      if (temporaryLimits) {
        await completion.query({
          text: "UPDATE pqe_control.provider_identity SET maximum_operations=CASE WHEN $1 THEN stored_operations ELSE maximum_operations END,active_limit=coalesce($2,active_limit) WHERE singleton",
          values: [options.quotaFull ?? false, options.activeLimit ?? null],
        });
      }

      const inputHash = options.hash ?? "d".repeat(64);
      const result = await completion.query<Record<string, unknown>>({
        ...providerAdmissionQuery,
        values: [
          fixture.providerId,
          operation.operationId,
          operation.generation,
          binding.generation,
          epoch,
          binding.runtimeId,
          binding.containerId,
          inputHash,
          options.expired ?? false,
        ],
      });
      const raw = options.corruptResult
        ? result.rows.map((row) => ({ ...row, accounted_count: 0 }))
        : result.rows;
      const admission = readProviderAdmission(raw, {
        providerId: fixture.providerId,
        ...operation,
        inputHash,
        epoch,
        owner: binding,
        expired: options.expired ?? false,
      });
      // Limits and their test rows never escape this transaction.
      await completion.query(temporaryLimits ? "ROLLBACK" : "COMMIT");

      return admission;
    } catch (error) {
      await completion.query("ROLLBACK");
      throw error;
    }
  }

  async function blocked(applicationName: string, blocker: number, deadline: number) {
    while (performance.now() < deadline) {
      const pid = z
        .number()
        .int()
        .positive()
        .nullable()
        .parse(
          (
            await fixture.admin.query<Record<string, unknown>>({
              text: "SELECT (SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND state='active' AND $2=ANY(pg_blocking_pids(pid))) AS pid",
              values: [applicationName, blocker],
            })
          ).rows[0]?.pid,
        );
      if (pid !== null) {
        return pid;
      }
      await pause(1);
    }
    throw new Error("EXPECTED_OWNED_PROVIDER_LOCK_WAIT_NOT_OBSERVED");
  }

  try {
    assert.equal(await unsettled(), 0, "No previous debt may enter this isolated conformance case");
    const first = await fixture.launch();
    const epoch = await ownerEpoch(first.binding);
    await lockOwner.connect();
    lockConnected = true;
    await completion.connect();
    completionConnected = true;
    const tls = (
      await completion.query<Record<string, unknown>>(
        "SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()",
      )
    ).rows[0]?.ssl;
    assert.equal(tls, true);
    const lockPid = z
      .number()
      .int()
      .positive()
      .parse(
        (await lockOwner.query<Record<string, unknown>>("SELECT pg_backend_pid() AS pid")).rows[0]
          ?.pid,
      );

    const beforeAdmission = await stored();
    const admitted = newOperation("fresh");
    assert.equal((await admit(first.binding, epoch, admitted)).fresh, true);
    assert.equal(await stored(), beforeAdmission + 1);
    assert.equal((await admit(first.binding, epoch, admitted)).fresh, false);
    assert.equal(await stored(), beforeAdmission + 1);
    await assert.rejects(
      admit(first.binding, epoch, { ...admitted, generation: randomUUID() }),
      /PROVIDER_IDEMPOTENCY_CONFLICT/u,
    );
    await assert.rejects(
      admit(first.binding, epoch, admitted, { hash: "e".repeat(64) }),
      /PROVIDER_IDEMPOTENCY_CONFLICT/u,
    );

    const expired = newOperation("expired");
    const expiredResult = await admit(first.binding, epoch, expired, { expired: true });
    assert.equal(expiredResult.fresh, false);
    assert.equal(expiredResult.row.outcome, "rejected");
    assert.equal((await admit(first.binding, epoch, expired)).fresh, false);
    const beforeLimits = await stored();
    const atCapacity = newOperation("active-capacity");
    const capacityResult = await admit(first.binding, epoch, atCapacity, { activeLimit: 1 });
    assert.equal(capacityResult.fresh, false);
    assert.equal(capacityResult.row.outcome, "rejected");
    assert.equal(await stored(), beforeLimits);
    assert.equal((await admit(first.binding, epoch, admitted, { quotaFull: true })).fresh, false);
    await assert.rejects(
      admit(first.binding, epoch, newOperation("journal-quota"), { quotaFull: true }),
      /PROVIDER_JOURNAL_QUOTA_EXHAUSTED/u,
    );
    assert.equal(await stored(), beforeLimits);

    const corrupt = newOperation("result-rollback");
    await assert.rejects(
      admit(first.binding, epoch, corrupt, { corruptResult: true }),
      /PROVIDER_ADMISSION_COUNTER_UNCONFIRMED/u,
    );
    assert.equal(await stored(), beforeLimits);
    assert.equal((await admit(first.binding, epoch, corrupt, { expired: true })).fresh, false);
    assert.equal(await stored(), beforeLimits + 1);
    await first.call(`/v1/operations/${admitted.operationId}/cancel`, admitted);
    assert.equal((await finish(first.binding, epoch, admitted.operationId)).outcome, "cancelled");
    assert.equal(await unsettled(), 0);

    const cancelBeforeAdmission = newOperation("cancel-during-admission-lock-wait");
    await lockOwner.query("BEGIN");
    await lockOwner.query(
      "SELECT singleton FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
    );
    const waitingTombstone = observe(
      first.call(
        `/v1/operations/${cancelBeforeAdmission.operationId}/cancel`,
        cancelBeforeAdmission,
      ),
    );
    const tombstonePid = await blocked(
      `pqe.provider.${first.binding.generation}`,
      lockPid,
      performance.now() + 200,
    );
    const waitingAdmission = observe(admit(first.binding, epoch, cancelBeforeAdmission));
    await blocked(completionApplication, tombstonePid, performance.now() + 200);
    await lockOwner.query("COMMIT");
    const tombstoneAdmission = await waitingAdmission;
    await waitingTombstone;
    assert.equal(tombstoneAdmission.fresh, false);
    assert.equal(tombstoneAdmission.row.outcome, "cancelled");
    assert.equal(tombstoneAdmission.row.input_hash, null);

    const cancelled = await insertOwnedOperation(first.binding, "cancel-before-finish");
    await first.call(`/v1/operations/${cancelled.operationId}/cancel`, cancelled);
    const cancelledResult = await finish(first.binding, epoch, cancelled.operationId);
    assert.equal(cancelledResult.outcome, "cancelled");
    assert.equal(cancelledResult.value, null);
    assert.equal(cancelledResult.revision, 2);

    const ready = await insertOwnedOperation(first.binding, "finish-before-cancel");
    await finish(first.binding, epoch, ready.operationId);
    const beforeCancel = await readOperation(ready.operationId);
    await first.call(`/v1/operations/${ready.operationId}/cancel`, ready);
    assert.deepEqual(await readOperation(ready.operationId), beforeCancel);
    await assert.rejects(
      finish(first.binding, epoch, ready.operationId),
      /PROVIDER_COMPLETION_FENCED/u,
    );
    await assert.rejects(
      finish(first.binding, epoch, "e".repeat(64)),
      /PROVIDER_COMPLETION_FENCED/u,
    );

    const guarded = await insertOwnedOperation(first.binding, "foreign-owner-and-rollback");
    const original = await readOperation(guarded.operationId);
    for (const change of [
      { epoch: (BigInt(epoch) + 1n).toString() },
      { generation: randomUUID() },
      { runtime: "foreign-runtime" },
      { container: "e".repeat(64) },
    ]) {
      await assert.rejects(
        finish(first.binding, epoch, guarded.operationId, change),
        /PROVIDER_COMPLETION_FENCED/u,
      );
      assert.deepEqual(await readOperation(guarded.operationId), original);
    }
    await assert.rejects(
      finish(first.binding, epoch, guarded.operationId, { corruptResult: true }),
    );
    assert.deepEqual(
      await readOperation(guarded.operationId),
      original,
      "Result validation must roll back the UPDATE before COMMIT",
    );
    await finish(first.binding, epoch, guarded.operationId);

    const racingCancel = await insertOwnedOperation(first.binding, "cancel-while-finish-waits");
    await lockOwner.query("BEGIN");
    await lockOwner.query(
      "SELECT singleton FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
    );
    const waitingCancel = observe(
      first.call(`/v1/operations/${racingCancel.operationId}/cancel`, racingCancel),
    );
    const cancelPid = await blocked(
      `pqe.provider.${first.binding.generation}`,
      lockPid,
      performance.now() + 200,
    );
    const waitingFinish = observe(finish(first.binding, epoch, racingCancel.operationId));
    await blocked(completionApplication, cancelPid, performance.now() + 200);
    await lockOwner.query("COMMIT");
    const concurrentResult = await waitingFinish;
    await waitingCancel;
    assert.equal(concurrentResult.outcome, "cancelled");
    assert.equal(concurrentResult.value, null);
    assert.equal(concurrentResult.revision, 2);

    const takeover = await insertOwnedOperation(first.binding, "takeover-while-finish-waits");
    const firstProof = await fence(first.binding);
    await lockOwner.query("BEGIN");
    await lockOwner.query(
      "SELECT singleton FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
    );
    const replacement = observe(fixture.launch(firstProof));
    const startDeadline = performance.now() + 3000;
    while (created.length < 2 && performance.now() < startDeadline) {
      await pause(1);
    }
    const replacementBinding = created[1];
    assert.ok(replacementBinding);
    const claimPid = await blocked(
      `pqe.provider.${replacementBinding.generation}`,
      lockPid,
      startDeadline,
    );
    const staleFinish = observe(finish(first.binding, epoch, takeover.operationId));
    const rejectedStaleFinish = observe(assert.rejects(staleFinish, /PROVIDER_EPOCH_FENCED/u));
    await blocked(completionApplication, claimPid, performance.now() + 200);
    await lockOwner.query("COMMIT");
    await rejectedStaleFinish;
    const second = await replacement;
    assert.deepEqual(await readOperation(takeover.operationId), {
      state: "settled",
      outcome: "cancelled",
      value: null,
      revision: 2,
    });
    assert.equal(await unsettled(), 0);
    const secondEpoch = await ownerEpoch(second.binding);
    const secondProof = await fence(second.binding);
    await lockOwner.query("BEGIN");
    await lockOwner.query(
      "SELECT singleton FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
    );
    const nextReplacement = observe(fixture.launch(secondProof));
    const nextDeadline = performance.now() + 3000;
    while (created.length < 3 && performance.now() < nextDeadline) {
      await pause(1);
    }
    const thirdBinding = created[2];
    assert.ok(thirdBinding);
    const nextClaimPid = await blocked(
      `pqe.provider.${thirdBinding.generation}`,
      lockPid,
      nextDeadline,
    );
    const staleAdmission = observe(
      admit(second.binding, secondEpoch, newOperation("takeover-during-admission-lock-wait")),
    );
    const rejectedAdmission = observe(assert.rejects(staleAdmission, /PROVIDER_EPOCH_FENCED/u));
    await blocked(completionApplication, nextClaimPid, performance.now() + 200);
    await lockOwner.query("COMMIT");
    await rejectedAdmission;
    const third = await nextReplacement;
    assert.equal(await unsettled(), 0);
    await fixture.stop(third.binding);
    await fence(third.binding);
    completed = true;
  } finally {
    if (lockConnected) {
      await lockOwner.query("ROLLBACK").catch(() => undefined);
    }
    if (completionConnected) {
      await completion.query("ROLLBACK").catch(() => undefined);
      await closeCompletion();
    }
    await Promise.allSettled(pending);
    if (!completed) {
      // Recover only these identified fixture runtimes through trusted fencing and the owner port.
      for (const binding of created) {
        await fence(binding);
      }
      const remaining = z
        .array(z.strictObject({ operation_id: z.string(), owner_generation: z.uuid() }))
        .parse(
          (
            await fixture.admin.query<Record<string, unknown>>({
              text: "SELECT operation_id,owner_generation::text FROM pqe_control.provider_operations WHERE provider_id=$1 AND state<>'settled'",
              values: [fixture.providerId],
            })
          ).rows,
        );
      for (const row of remaining) {
        assert.ok(operationIds.includes(row.operation_id), "Foreign debt must remain untouched");
        assert.ok(proofs.has(row.owner_generation), "Unconfirmed fixture debt must remain charged");
      }
      if (remaining.length) {
        const generation = z
          .uuid()
          .nullable()
          .parse(
            (
              await fixture.admin.query<Record<string, unknown>>(
                "SELECT owner_generation::text FROM pqe_control.provider_identity WHERE singleton",
              )
            ).rows[0]?.owner_generation,
          );
        const currentProof = generation === null ? undefined : proofs.get(generation);
        assert.ok(generation === null || currentProof);
        const extra = [...proofs.values()].filter((proof) => proof.generation !== generation);
        const recovery = await fixture.launch(currentProof, extra);
        assert.equal(await unsettled(), 0);
        await fixture.stop(recovery.binding);
        await fence(recovery.binding);
      }
    }
    if (lockConnected) {
      await closeLock();
    }
    await fixture.close();
  }
});
