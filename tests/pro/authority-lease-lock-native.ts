import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import {
  controlOperationV8AttestationSql,
  controlOperationV8Definitions,
  controlOperationV8Digest,
  controlOperationV8Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  registeredSessionBorrowV2AttestationSql,
  registeredSessionBorrowV2Definitions,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2Version,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";
import type { GuardedControlV6NativeFixture } from "./control-v6-native-scenarios.ts";
import { runOwnedControlV7MetadataCase } from "./control-v6-native-v7-barriers.ts";

/** Reuses the guarded fixture's existing sessions; no source dispatch or additional pool is opened. */
export async function runAuthorityLeaseLockNative(f: GuardedControlV6NativeFixture) {
  const assertions: string[] = [];
  const successorContracts = Object.freeze([
    {
      text: controlOperationV8AttestationSql,
      version: controlOperationV8Version,
      digest: controlOperationV8Digest,
      definitions: controlOperationV8Definitions,
    },
    {
      text: registeredSessionBorrowV2AttestationSql,
      version: registeredSessionBorrowV2Version,
      digest: registeredSessionBorrowV2Digest,
      definitions: registeredSessionBorrowV2Definitions,
    },
  ]);

  const indexSeal = async () => {
    const rows = (
      await f.lockOwner.query<Record<string, unknown>>(`SELECT
        encode(sha256(record_send(ROW(c.xmin,c.ctid,c,i.xmin,i.ctid,i))),'hex') AS digest
        FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid
        WHERE c.oid=to_regclass('pqe_control.authority_epoch_fence_v1')`)
    ).rows;
    return z
      .array(z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/u) }))
      .length(1)
      .parse(rows);
  };

  await runOwnedControlV7MetadataCase(f, async (owner) => {
    await owner.transaction();
    await f.lockOwner.query(
      "SELECT singleton FROM pqe_control.authority WHERE singleton FOR UPDATE",
    );
    const original = owner.begin("v7.native.authority.exclusive-control");
    await waitForBlocked();
    await owner.release();
    await original;
    assertions.push("ALN0_old_exclusive_model_blocks_original_begin");
  });

  await runOwnedControlV7MetadataCase(f, async (owner) => {
    await owner.transaction();
    await f.lockOwner.query(
      "SELECT singleton FROM pqe_control.authority WHERE singleton FOR NO KEY UPDATE",
    );
    await f.lockOwner.query(
      "UPDATE pqe_control.authority SET lease_until=lease_until+interval '1 millisecond' WHERE singleton",
    );
    await owner.begin("v7.native.authority.lease-compatible");
    // Original begin has committed while the simulated renewal transaction still owns its row lock.
    assert.equal(
      (await f.lockOwner.query<Record<string, unknown>>("SELECT 1 AS alive")).rows[0]?.alive,
      1,
    );
    await owner.release();
    assertions.push("ALN1_lease_only_lock_allows_original_begin_commit");
  });

  const beforeIndex = await indexSeal();
  const indexCases = [
    { name: "missing", ddl: null },
    {
      name: "foreign_table",
      ddl: "CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.generations (id)",
    },
    {
      name: "descending",
      ddl: "CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority (singleton,owner,epoch DESC)",
    },
    {
      name: "deferred",
      ddl: "ALTER TABLE pqe_control.authority ADD CONSTRAINT authority_epoch_fence_v1 UNIQUE (singleton,owner,epoch) DEFERRABLE INITIALLY IMMEDIATE",
    },
    {
      name: "nonunique",
      ddl: "CREATE INDEX authority_epoch_fence_v1 ON pqe_control.authority (singleton,owner,epoch)",
    },
    {
      name: "partial",
      ddl: "CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority (singleton,owner,epoch) WHERE singleton",
    },
    {
      name: "wrong_key",
      ddl: "CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority (singleton)",
    },
    {
      name: "included",
      ddl: "CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority (singleton,owner,epoch) INCLUDE (lease_until)",
    },
    {
      name: "expression",
      ddl: "CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority (singleton,owner,(epoch+0))",
    },
  ] as const;

  for (const sample of indexCases) {
    await runOwnedControlV7MetadataCase(f, async (owner) => {
      await owner.transaction();
      await f.lockOwner.query(
        "ALTER INDEX pqe_control.authority_epoch_fence_v1 RENAME TO authority_epoch_fence_native_backup",
      );
      if (sample.ddl !== null) {
        await f.lockOwner.query(sample.ddl);
      }
      await f.lockOwner.query("SET LOCAL ROLE pqe_control_writer_1");
      for (const contract of successorContracts) {
        assert.deepEqual(
          (
            await f.lockOwner.query({
              text: contract.text,
              values: [contract.version, contract.digest, JSON.stringify(contract.definitions)],
            })
          ).rows,
          [{ qualified: false }],
        );
      }
      await owner.release();
    });
    assert.deepEqual(
      await indexSeal(),
      beforeIndex,
      "Rollback preserves the original index's complete catalog tuple identity",
    );
    assertions.push(`ALN2_reject_${sample.name}_index`);
  }

  const extraLeaseKeys = [
    {
      assertion: "ALN2_reject_additional_eligible_lease_key",
      ddl: "CREATE UNIQUE INDEX authority_lease_native_key ON pqe_control.authority (singleton,lease_until)",
    },
    {
      assertion: "ALN2_reject_additional_deferred_lease_key",
      ddl: "ALTER TABLE pqe_control.authority ADD CONSTRAINT authority_lease_native_key UNIQUE (singleton,lease_until) DEFERRABLE INITIALLY IMMEDIATE",
    },
  ];

  for (const sample of extraLeaseKeys) {
    await runOwnedControlV7MetadataCase(f, async (owner) => {
      await owner.transaction();
      await f.lockOwner.query(sample.ddl);
      await f.lockOwner.query("SET LOCAL ROLE pqe_control_writer_1");

      for (const contract of successorContracts) {
        assert.deepEqual(
          (
            await f.lockOwner.query({
              text: contract.text,
              values: [contract.version, contract.digest, JSON.stringify(contract.definitions)],
            })
          ).rows,
          [{ qualified: false }],
        );
      }

      await owner.release();
    });

    assert.deepEqual(await indexSeal(), beforeIndex);
    assertions.push(sample.assertion);
  }

  const observerPid = z
    .number()
    .int()
    .positive()
    .parse(
      (await f.observer.query<Record<string, unknown>>("SELECT pg_backend_pid() AS pid")).rows[0]
        ?.pid,
    );
  const credentialHash = createHash("sha256").update(f.credential).digest("hex");

  async function waitForBlocked(pid?: number) {
    const deadline = performance.now() + 150;
    while (performance.now() < deadline) {
      // The original row locks stay held while each sample gets a fresh activity snapshot.
      await f.lockOwner.query("SELECT pg_stat_clear_snapshot()");

      const rows = (
        await f.lockOwner.query<Record<string, unknown>>({
          text: `SELECT pid FROM pg_stat_activity WHERE datname=$1 AND state='active'
          AND ($2::integer IS NULL OR pid=$2)
          AND $3=ANY(pg_blocking_pids(pid))`,
          values: [f.config.database, pid ?? null, f.lockOwnerPid],
        })
      ).rows;
      if (rows.length === 1) {
        return;
      }
      await pause(1);
    }
    assert.fail("Observe the exact original caller blocked by the retained authority fence");
  }

  async function contextLock() {
    const result = await f.lockOwner.query<Record<string, unknown>>({
      text: "SELECT * FROM pqe_control.operation_context_v8($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,true,$7::text,true)",
      values: [
        f.token.owner,
        f.token.epoch,
        f.binding.generation,
        randomUUID(),
        "a".repeat(64),
        credentialHash,
        randomUUID(),
      ],
    });
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.error, null);
    assert.equal(result.rows[0]?.replayed, false);
  }

  // A raw owner/epoch UPDATE must be protected by the actual key index, independent of port discipline.
  for (const release of ["COMMIT", "ROLLBACK"] as const) {
    for (const mutation of ["owner", "epoch"] as const) {
      await runOwnedControlV7MetadataCase(f, async (owner) => {
        await owner.transaction();
        await contextLock();
        let observerTransaction = false;
        let original: Promise<unknown> | undefined;
        try {
          // Override only this owner session's transaction; ROLLBACK restores its read-only observer default.
          await f.observer.query("BEGIN READ WRITE");
          observerTransaction = true;
          original = owner.own(
            f.observer.query({
              text:
                mutation === "owner"
                  ? "UPDATE pqe_control.authority SET owner=$1 WHERE singleton"
                  : "UPDATE pqe_control.authority SET epoch=epoch+1 WHERE singleton",
              values: mutation === "owner" ? [randomUUID()] : [],
            }),
          );
          await waitForBlocked(observerPid);
          await owner.release(release);
          await original;
        } finally {
          await owner.release();
          if (original !== undefined) {
            await Promise.allSettled([original]);
          }
          if (observerTransaction) {
            await f.observer.query("ROLLBACK");
          }
        }
      });
      assertions.push(`ALN3_raw_${mutation}_update_waits_for_original_${release.toLowerCase()}`);
    }
  }

  for (const command of ["elect", "resign"] as const) {
    await runOwnedControlV7MetadataCase(f, async (owner) => {
      await owner.transaction();
      await contextLock();
      const original =
        command === "elect"
          ? owner.own(f.store.elect(randomUUID()).then((value) => assert.equal(value, null)))
          : owner.own(
              assert.rejects(
                f.store.resign({ ...f.token, owner: randomUUID() }),
                /STALE_AUTHORITY_EPOCH/u,
              ),
            );
      await waitForBlocked();
      await owner.release();
      await original;
    });
    assertions.push(`ALN4_${command}_retains_exclusive_fence`);
  }

  await runOwnedControlV7MetadataCase(f, async (owner) => {
    await owner.transaction();
    await contextLock();
    const priorLease = z
      .string()
      .parse(
        (
          await f.lockOwner.query<Record<string, unknown>>(
            "SELECT lease_until::text AS lease FROM pqe_control.authority WHERE singleton",
          )
        ).rows[0]?.lease,
      );
    await owner.own(f.store.renew(f.token));
    assert.equal(
      (
        await f.lockOwner.query<Record<string, unknown>>({
          text: "SELECT lease_until>$1::timestamptz AS extended FROM pqe_control.authority WHERE singleton",
          values: [priorLease],
        })
      ).rows[0]?.extended,
      true,
    );
    // Lease extension committed; the original operation context remains inside its own transaction.
    assert.equal(
      (await f.lockOwner.query<Record<string, unknown>>("SELECT 1 AS alive")).rows[0]?.alive,
      1,
    );
    await owner.release("COMMIT");
    assertions.push("ALN5_original_context_and_actual_renewal_can_commit_concurrently");
  });

  await f.assertOwnershipCheckpoint();
  return Object.freeze({
    assertions: Object.freeze(assertions),
    additionalPhysicalConnections: 0,
    businessCalls: 0,
  });
}
