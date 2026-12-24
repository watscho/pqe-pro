import * as z from "zod";
import type { ProviderOwner } from "../domain/model.ts";

const identifier = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative().max(2_147_483_647);
const admissionRowSchema = z.strictObject({
  fence_provider_id: z.uuid(),
  fence_epoch: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  fence_generation: z.uuid().nullable(),
  fence_runtime: z.string().min(1).max(128).nullable(),
  fence_container: identifier.nullable(),
  stored_before: count.max(1_000_000),
  stored_after: count.max(1_000_000),
  maximum_operations: count.min(1),
  active_limit: count.min(1).max(24),
  active_count: count,
  inserted_count: count.max(1),
  accounted_count: count.max(1),
  origin: z.enum(["existing", "inserted"]).nullable(),
  operation_id: identifier.nullable(),
  generation: z.uuid().nullable(),
  owner_generation: z.uuid().nullable(),
  state: z.enum(["running", "unknown", "settled"]).nullable(),
  outcome: z.enum(["ready", "cancelled", "rejected"]).nullable(),
  value: z.unknown(),
  revision: count.min(1).nullable(),
  input_hash: identifier.nullable(),
});
const admissionRowsSchema = z.array(admissionRowSchema).max(1);

/** Run only after the separate owner-lock statement in the same transaction. */
export const providerAdmissionQuery = Object.freeze({
  name: "pqe_provider_admission_v1",
  text: `WITH owner AS MATERIALIZED (
    SELECT provider_id,owner_epoch,owner_generation,owner_runtime,owner_container,
      stored_operations,maximum_operations,active_limit
    FROM pqe_control.provider_identity
    WHERE singleton AND provider_id=$1::uuid AND owner_epoch::text=$5::text
      AND owner_generation=$4::uuid AND owner_runtime=$6::text AND owner_container=$7::text
    FOR UPDATE
  ), existing AS MATERIALIZED (
    SELECT o.operation_id,o.generation::text,o.owner_generation::text,
      o.state,o.outcome,o.value,o.revision::integer,o.input_hash
    FROM pqe_control.provider_operations AS o JOIN owner AS i ON i.provider_id=o.provider_id
    WHERE o.operation_id=$2::text
    FOR UPDATE OF o
  ), active AS MATERIALIZED (
    SELECT count(*)::integer AS count
    FROM pqe_control.provider_operations AS o JOIN owner AS i ON i.provider_id=o.provider_id
    WHERE o.state<>'settled'
  ), inserted AS (
    INSERT INTO pqe_control.provider_operations
      (provider_id,operation_id,generation,owner_runtime,owner_container,owner_generation,
        state,outcome,value,input_hash)
    SELECT i.provider_id,$2::text,$3::uuid,i.owner_runtime,i.owner_container,i.owner_generation,
      CASE WHEN $9::boolean OR a.count>=i.active_limit THEN 'settled' ELSE 'running' END,
      CASE WHEN $9::boolean OR a.count>=i.active_limit THEN 'rejected' ELSE NULL END,
      'null'::jsonb,$8::text
    FROM owner AS i CROSS JOIN active AS a
    WHERE i.stored_operations<i.maximum_operations AND NOT EXISTS(SELECT 1 FROM existing)
    RETURNING operation_id,generation::text,owner_generation::text,
      state,outcome,value,revision::integer,input_hash
  ), accounted AS (
    UPDATE pqe_control.provider_identity AS i SET stored_operations=i.stored_operations+1
    WHERE i.singleton AND EXISTS(SELECT 1 FROM inserted)
    RETURNING i.stored_operations
  ), selected AS (
    SELECT 'existing'::text AS origin,e.* FROM existing AS e
    UNION ALL
    SELECT 'inserted'::text AS origin,n.* FROM inserted AS n
  )
  SELECT i.provider_id::text AS fence_provider_id,i.owner_epoch::text AS fence_epoch,
    i.owner_generation::text AS fence_generation,i.owner_runtime AS fence_runtime,
    i.owner_container AS fence_container,i.stored_operations::integer AS stored_before,
    coalesce((SELECT stored_operations FROM accounted),i.stored_operations)::integer AS stored_after,
    i.maximum_operations::integer,i.active_limit::integer,a.count AS active_count,
    (SELECT count(*)::integer FROM inserted) AS inserted_count,
    (SELECT count(*)::integer FROM accounted) AS accounted_count,s.*
  FROM owner AS i CROSS JOIN active AS a LEFT JOIN selected AS s ON true`,
});

/** Validate the complete admission result and counter effects before COMMIT. */
export function readProviderAdmission(
  raw: unknown,
  expected: {
    readonly providerId: string;
    readonly operationId: string;
    readonly generation: string;
    readonly inputHash: string;
    readonly epoch: string;
    readonly owner: ProviderOwner;
    readonly expired: boolean;
  },
) {
  const rows = admissionRowsSchema.parse(raw);
  const row = rows[0];

  if (
    row?.fence_provider_id !== expected.providerId ||
    row.fence_epoch !== expected.epoch ||
    row.fence_generation !== expected.owner.generation ||
    row.fence_runtime !== expected.owner.runtimeId ||
    row.fence_container !== expected.owner.containerId
  ) {
    throw new Error("PROVIDER_EPOCH_FENCED");
  }

  const inserted = row.origin === "inserted";
  const expectedChanges = inserted ? 1 : 0;

  if (
    row.inserted_count !== expectedChanges ||
    row.accounted_count !== expectedChanges ||
    row.stored_after !== row.stored_before + expectedChanges
  ) {
    throw new Error("PROVIDER_ADMISSION_COUNTER_UNCONFIRMED");
  }

  if (row.origin === null) {
    if (
      row.operation_id !== null ||
      row.generation !== null ||
      row.owner_generation !== null ||
      row.state !== null ||
      row.outcome !== null ||
      row.value !== null ||
      row.revision !== null ||
      row.input_hash !== null
    ) {
      throw new Error("PROVIDER_ADMISSION_RESULT_INVALID");
    }

    if (row.stored_before >= row.maximum_operations) {
      throw new Error("PROVIDER_JOURNAL_QUOTA_EXHAUSTED");
    }

    throw new Error("PROVIDER_ADMISSION_RESULT_INVALID");
  }

  if (
    row.operation_id !== expected.operationId ||
    row.generation === null ||
    row.owner_generation === null ||
    row.state === null ||
    row.revision === null ||
    (row.state === "settled" && row.outcome === null)
  ) {
    throw new Error("PROVIDER_ADMISSION_RESULT_INVALID");
  }

  if (
    row.generation !== expected.generation ||
    (row.input_hash !== null && row.input_hash !== expected.inputHash)
  ) {
    throw new Error("PROVIDER_IDEMPOTENCY_CONFLICT");
  }

  if (inserted) {
    const rejected = expected.expired || row.active_count >= row.active_limit;

    if (
      row.stored_before >= row.maximum_operations ||
      row.owner_generation !== expected.owner.generation ||
      row.input_hash !== expected.inputHash ||
      row.state !== (rejected ? "settled" : "running") ||
      row.outcome !== (rejected ? "rejected" : null) ||
      row.value !== null ||
      row.revision !== 1
    ) {
      throw new Error("PROVIDER_ADMISSION_RESULT_INVALID");
    }
  }

  return { fresh: inserted && row.state === "running", row };
}
