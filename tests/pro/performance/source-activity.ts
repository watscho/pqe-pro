import { z } from "zod";
import type { Client } from "pg";
import {
  postgresObservationTimestampSchema,
  signedObservationAgeSchema,
  SourceObservationClockError,
} from "./source-clock.ts";

export const sourceActivityRowSchema = z.strictObject({
  application_name: z.string().min(1).max(64),
  pid: z.number().int().min(1).max(2147483647),
  backend_start: postgresObservationTimestampSchema,
  state: z.enum(["active", "idle", "idle in transaction", "idle in transaction (aborted)"]),
  in_transaction: z.boolean(),
  transaction_age_ms: z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  state_age_ms: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type SourceActivityMode = "active" | "quiescent" | "absent";

export const sourceActivityFailureMaxBytes = 16 * 1024;
export const sourceActivityGateFactsSchema = z.strictObject({
  mode: z.enum(["active", "quiescent", "absent"]),
  generations: z
    .array(z.uuid())
    .min(1)
    .max(4)
    .refine((values) => new Set(values).size === values.length),
  rows: z.array(sourceActivityRowSchema).max(28),
});
export type SourceActivityGateFacts = z.infer<typeof sourceActivityGateFactsSchema>;
const sourceActivityFailures = new WeakMap<SourceActivityGateError, SourceActivityGateFacts>();

/** Preserve the original validated batch; never retain or serialize an arbitrary error object. */
export class SourceActivityGateError extends Error {
  constructor(raw: SourceActivityGateFacts) {
    super("INDEPENDENT_POSTGRES_CLEANUP_GATE");
    const facts = sourceActivityGateFactsSchema.parse(raw);
    if (Buffer.byteLength(JSON.stringify(facts)) > sourceActivityFailureMaxBytes) {
      throw new Error("INDEPENDENT_POSTGRES_FAILURE_FACTS_BOUND");
    }
    sourceActivityFailures.set(this, facts);
  }
}

export function sanitizedSourceActivityGateFailure(error: unknown) {
  const facts =
    error instanceof SourceActivityGateError ? sourceActivityFailures.get(error) : undefined;
  if (!facts) {
    return null;
  }
  return {
    code: "INDEPENDENT_POSTGRES_CLEANUP_GATE" as const,
    sourceActivity: sourceActivityGateFactsSchema.parse(facts),
  };
}

/** A bounded active snapshot does not prove cleanup. Quiescence and absence are separate gates. */
export function validateSourceActivity(
  raw: unknown,
  generations: readonly string[],
  mode: SourceActivityMode = "active",
) {
  const owned = z.array(z.uuid()).min(1).max(4).parse(generations);
  if (new Set(owned).size !== owned.length) {
    throw new Error("INDEPENDENT_POSTGRES_IDENTITY_GATE");
  }
  z.enum(["active", "quiescent", "absent"]).parse(mode);
  const names = new Set(
    owned.flatMap((generation) => [`pqe.pro.${generation}`, `pqe.probe.${generation}`]),
  );
  const rows = z.array(sourceActivityRowSchema).max(28).parse(raw);
  if (
    rows.some((row) => !names.has(row.application_name)) ||
    new Set(rows.map((row) => row.pid)).size !== rows.length
  ) {
    throw new Error("INDEPENDENT_POSTGRES_IDENTITY_GATE");
  }
  if (
    rows.length > owned.length * 7 ||
    owned.some(
      (generation) =>
        rows.filter((row) => row.application_name === `pqe.pro.${generation}`).length > 6 ||
        rows.filter((row) => row.application_name === `pqe.probe.${generation}`).length > 1,
    )
  ) {
    throw new Error("INDEPENDENT_POSTGRES_CONNECTION_CAP_GATE");
  }
  if (
    (mode === "absent" && rows.length > 0) ||
    rows.some((row) => {
      const transactionAge = row.transaction_age_ms;
      // A top-level abort clears xact_start before ROLLBACK closes the aborted transaction block.
      if (
        row.in_transaction !== (transactionAge !== null) ||
        (row.state === "idle" && row.in_transaction) ||
        (row.state === "idle in transaction" && !row.in_transaction)
      ) {
        return true;
      }
      if (mode === "quiescent") {
        return row.state !== "idle" || row.in_transaction;
      }
      // PostgreSQL can clear xact_start before publishing idle. A short active/no-transaction
      // snapshot is not cleanup proof; quiescence and absence still require their own gates.
      const stateNeedsCleanupBound =
        row.state === "idle in transaction" ||
        row.state === "idle in transaction (aborted)" ||
        (row.state === "active" && !row.in_transaction);

      // Preserve the existing 1500/2500 ms source bounds for every observed state.
      return (
        (stateNeedsCleanupBound && row.state_age_ms >= 1500) ||
        (transactionAge !== null && (transactionAge >= 2500 || row.state_age_ms > transactionAge))
      );
    })
  ) {
    throw new SourceActivityGateError({ mode, generations: owned, rows });
  }
  return rows;
}

const sampledRowSchema = sourceActivityRowSchema.extend({
  sampled_at: postgresObservationTimestampSchema,
  xact_start: postgresObservationTimestampSchema.nullable(),
  state_change: postgresObservationTimestampSchema,
  transaction_age_ms: signedObservationAgeSchema.nullable(),
  state_age_ms: signedObservationAgeSchema,
});

export function decodeSourceActivity(
  raw: unknown,
  generations: readonly string[],
  requireAbsent = false,
) {
  const owned = z.array(z.uuid()).min(1).max(4).parse(generations);
  const rows = z.array(sampledRowSchema).max(29).parse(raw);

  for (const row of rows) {
    const generation = owned.find(
      (value) =>
        row.application_name === "pqe.pro." + value ||
        row.application_name === "pqe.probe." + value,
    );

    if (!generation) {
      throw new Error("INDEPENDENT_POSTGRES_IDENTITY_GATE");
    }

    if ((row.transaction_age_ms !== null && row.transaction_age_ms < 0) || row.state_age_ms < 0) {
      throw new SourceObservationClockError({
        generation,
        kind: row.application_name.startsWith("pqe.probe.") ? "probe" : "business",
        pid: row.pid,
        backendStartedAt: row.backend_start,
        sampledAt: row.sampled_at,
        transactionStartedAt: row.xact_start,
        stateChangedAt: row.state_change,
        transactionAgeMs: row.transaction_age_ms,
        stateAgeMs: row.state_age_ms,
      });
    }
  }

  return validateSourceActivity(
    rows.map((row) => ({
      application_name: row.application_name,
      pid: row.pid,
      backend_start: row.backend_start,
      state: row.state,
      in_transaction: row.in_transaction,
      transaction_age_ms: row.transaction_age_ms,
      state_age_ms: row.state_age_ms,
    })),
    owned,
    requireAbsent ? "absent" : "active",
  );
}

export async function sourceActivity(
  client: Client,
  generations: readonly string[],
  requireAbsent = false,
) {
  const owned = z.array(z.uuid()).min(1).max(4).parse(generations);
  const names = owned.flatMap((generation) => [`pqe.pro.${generation}`, `pqe.probe.${generation}`]);

  // Consume the complete bounded batch before evaluating its shared wall timestamp.
  const result = await client.query<Record<string, unknown>>({
    text: `WITH activity AS MATERIALIZED (
      SELECT application_name,pid,backend_start,state,xact_start,state_change
      FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader'
      AND application_name=ANY($1::text[])
      ORDER BY application_name,pid LIMIT 29
    ), collected AS MATERIALIZED (
      SELECT coalesce(jsonb_agg(to_jsonb(activity)),'[]'::jsonb) AS batch FROM activity
    ), observed AS MATERIALIZED (
      SELECT batch,clock_timestamp() AS sampled_at FROM collected
    ) SELECT sampled_at::text,xact_start::text,state_change::text,
      application_name,pid,backend_start::text,state,xact_start IS NOT NULL AS in_transaction,
      (EXTRACT(EPOCH FROM (sampled_at-xact_start))*1000)::double precision AS transaction_age_ms,
      (EXTRACT(EPOCH FROM (sampled_at-state_change))*1000)::double precision AS state_age_ms
      FROM observed CROSS JOIN LATERAL jsonb_to_recordset(batch)
        AS backend(application_name text,pid integer,backend_start timestamptz,
          state text,xact_start timestamptz,state_change timestamptz)
      ORDER BY application_name,pid`,
    values: [names],
  });

  return decodeSourceActivity(result.rows, owned, requireAbsent);
}
