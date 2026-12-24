import * as z from "zod";
import type { ProviderOwner } from "../domain/model.ts";

const identifier = z.string().regex(/^[a-f0-9]{64}$/u);
const completionRowSchema = z.strictObject({
  fence_provider_id: z.uuid(),
  fence_epoch: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  fence_generation: z.uuid().nullable(),
  fence_runtime: z.string().min(1).max(128).nullable(),
  fence_container: identifier.nullable(),
  operation_id: identifier.nullable(),
  generation: z.uuid().nullable(),
  owner_generation: z.uuid().nullable(),
  state: z.enum(["running", "unknown", "settled"]).nullable(),
  outcome: z.enum(["ready", "cancelled", "rejected"]).nullable(),
  value: z.unknown(),
  revision: z.number().int().positive().nullable(),
  input_hash: identifier.nullable(),
});
const completionRowsSchema = z.array(completionRowSchema).max(1);

/** Keep the owner row locked through the conditional update and surrounding commit. */
export const providerCompletionQuery = Object.freeze({
  name: "pqe_provider_completion_v1",
  text: `WITH owner AS MATERIALIZED (
    SELECT provider_id,owner_epoch,owner_generation,owner_runtime,owner_container
    FROM pqe_control.provider_identity WHERE singleton FOR UPDATE
  ), settled AS (
    UPDATE pqe_control.provider_operations AS o
    SET state='settled',
      outcome=CASE WHEN o.outcome='cancelled' THEN 'cancelled' ELSE $3::text END,
      value=CASE WHEN o.outcome='cancelled' THEN 'null'::jsonb ELSE $4::jsonb END,
      revision=o.revision+1
    FROM owner AS i
    WHERE o.provider_id=$1::uuid AND o.operation_id=$2::text
      AND o.owner_generation=$5::uuid AND o.state='running'
      AND i.provider_id=$1::uuid AND i.owner_epoch::text=$6::text
      AND i.owner_generation=$5::uuid AND i.owner_runtime=$7::text
      AND i.owner_container=$8::text
    RETURNING o.operation_id,o.generation::text,o.owner_generation::text,
      o.state,o.outcome,o.value,o.revision::integer,o.input_hash
  )
  SELECT i.provider_id::text AS fence_provider_id,i.owner_epoch::text AS fence_epoch,
    i.owner_generation::text AS fence_generation,i.owner_runtime AS fence_runtime,
    i.owner_container AS fence_container,s.*
  FROM owner AS i LEFT JOIN settled AS s ON true`,
});

/** Validate the whole result before the surrounding transaction may commit. */
export function readProviderCompletion(
  raw: unknown,
  expected: {
    readonly providerId: string;
    readonly operationId: string;
    readonly epoch: string;
    readonly owner: ProviderOwner;
  },
) {
  const rows = completionRowsSchema.parse(raw);
  const row = rows[0];

  if (!row) {
    throw new Error("PROVIDER_EPOCH_FENCED");
  }

  if (
    row.fence_provider_id !== expected.providerId ||
    row.fence_epoch !== expected.epoch ||
    row.fence_generation !== expected.owner.generation ||
    row.fence_runtime !== expected.owner.runtimeId ||
    row.fence_container !== expected.owner.containerId
  ) {
    throw new Error("PROVIDER_EPOCH_FENCED");
  }

  if (
    row.operation_id !== expected.operationId ||
    row.owner_generation !== expected.owner.generation ||
    row.generation === null ||
    row.state !== "settled" ||
    row.outcome === null ||
    row.revision === null
  ) {
    throw new Error("PROVIDER_COMPLETION_FENCED");
  }

  return row;
}
