import type { QueryConfig } from "pg";
import * as z from "zod";
import { controlOperationV8Queries } from "./operation-functions.ts";
import { registeredSessionBorrowV2Query } from "./registered-session-function.ts";
import { controlCommandLockNamespace } from "./command-lock.ts";

const definitions = Object.freeze([
  { kind: "begin", query: controlOperationV8Queries.begin, parameters: 11 },
  { kind: "acquired", query: controlOperationV8Queries.acquired, parameters: 11 },
  { kind: "settle", query: controlOperationV8Queries.settle, parameters: 13 },
  { kind: "registered", query: registeredSessionBorrowV2Query, parameters: 12 },
]);
const scopeSchema = z.tuple([z.uuid(), z.string().regex(/^(0|[1-9][0-9]*)$/u), z.uuid()]);
const indexedResultSchema = z.strictObject({
  batch_index: z.number().int().min(0).max(1),
  payload: z.unknown(),
});
const pairResultSchema = z
  .array(indexedResultSchema)
  .length(2)
  .refine((rows) => new Set(rows.map((row) => row.batch_index)).size === 2);

function definition(query: QueryConfig<unknown[]>) {
  const found = definitions.find(
    (value) => value.query.name === query.name && value.query.text === query.text,
  );

  if (!found || query.values?.length !== found.parameters) {
    throw new Error("CONTROL_WRITE_TEMPLATE_INVALID");
  }

  return found;
}

export function controlWriteScope(query: QueryConfig<unknown[]>): string {
  definition(query);
  const [owner, epoch] = scopeSchema.parse(query.values?.slice(0, 3));

  return owner + ":" + epoch;
}

function authenticatedScope(query: QueryConfig<unknown[]>, offset: number): string {
  const generation = "$" + String(offset + 3) + "::uuid";
  const credential = "$" + String(offset + 6) + "::text";
  const state =
    definition(query).kind === "registered"
      ? "g.state='active'"
      : "g.state NOT IN ('retired','fenced')";

  return `(${credential} IS NULL OR EXISTS (
    SELECT 1 FROM pqe_control.generations AS g
    WHERE g.id=${generation} AND g.token_hash=${credential} AND ${state}))`;
}

function operationResult(
  index: 0 | 1,
  call: string,
  authorized: string,
  generationValid: string,
): string {
  const rejection =
    `jsonb_build_object('error',CASE WHEN NOT scope.${authorized} THEN 'GENERATION_FENCED' ` +
    "WHEN NOT scope.authority_valid THEN 'STALE_AUTHORITY_EPOCH' ELSE 'GENERATION_FENCED' END,'replayed',false," +
    "'outcome',NULL,'changed_count',0,'outcome_count',0)";

  return `SELECT ${String(index)}::integer AS batch_index,to_jsonb(command_result) AS payload
    FROM dispatch_scope AS scope CROSS JOIN LATERAL ${call} AS command_result
    WHERE scope.command_locked AND scope.owner IS NOT NULL
      AND scope.${authorized} AND scope.${generationValid}
    UNION ALL SELECT ${String(index)}::integer AS batch_index,${rejection} AS payload
    FROM dispatch_scope AS scope
    WHERE scope.command_locked
      AND (scope.owner IS NULL OR NOT scope.${authorized} OR NOT scope.${generationValid})`;
}

/** Only compiled operation templates are composed; all values remain protocol parameters. */
export function pairControlWrites(
  first: QueryConfig<unknown[]>,
  second: QueryConfig<unknown[]>,
): QueryConfig<unknown[]> {
  if (controlWriteScope(first) !== controlWriteScope(second)) {
    throw new Error("CONTROL_WRITE_PAIR_SCOPE_MISMATCH");
  }

  const left = definition(first);
  const right = definition(second);
  const firstValues = first.values ?? [];
  const secondValues = second.values ?? [];
  const offset = firstValues.length;
  const secondCall = second.text
    .slice("SELECT * FROM ".length)
    .replace(/\$(\d+)/gu, (_match, raw: string) => {
      return "$" + String(Number(raw) + offset);
    });
  const owner = (authorized: string, generationValid: string) =>
    `(CASE WHEN scope.${authorized} AND scope.${generationValid}
      THEN scope.owner ELSE NULL::uuid END)`;
  const firstCall = first.text
    .slice("SELECT * FROM ".length)
    .replace("$1::uuid", owner("first_authorized", "first_generation_valid"));
  const guardedSecondCall = secondCall.replace(
    "$" + String(offset + 1) + "::uuid",
    owner("second_authorized", "second_generation_valid"),
  );
  const secondCommand = "$" + String(offset + 4) + "::uuid";
  const secondGeneration = "$" + String(offset + 3) + "::uuid";
  const locks = `WITH write_credentials AS MATERIALIZED (
      SELECT ${authenticatedScope(first, 0)} AS first_authorized,
        ${authenticatedScope(second, offset)} AS second_authorized
    ), command_ids AS MATERIALIZED (
      SELECT requested.command_id,
        pg_catalog.hashtextextended('${controlCommandLockNamespace}' || requested.command_id::text,0::bigint) AS command_key
      FROM (
        SELECT $4::uuid AS command_id FROM write_credentials WHERE first_authorized
        UNION SELECT ${secondCommand} AS command_id FROM write_credentials WHERE second_authorized
      ) AS requested ORDER BY command_key,command_id
    ), command_mutexes AS MATERIALIZED (
      SELECT mutex.locked FROM command_ids AS ids
      CROSS JOIN LATERAL pqe_control.command_lock_v1(ids.command_id) AS mutex
    ), lock_status AS MATERIALIZED (
      SELECT count(*)=(SELECT count(*) FROM command_ids) AND coalesce(bool_and(locked),true) AS locked
      FROM command_mutexes
    ), command_scope AS MATERIALIZED (
      SELECT credentials.first_authorized,credentials.second_authorized,
        status.locked AND $1::uuid=$${String(offset + 1)}::uuid AS command_locked,
        $1::uuid AS candidate_owner
      FROM write_credentials AS credentials CROSS JOIN lock_status AS status
    ), authority_lock AS MATERIALIZED (
      SELECT a.owner,a.epoch::text AS epoch_value,a.lease_until
      FROM pqe_control.authority AS a CROSS JOIN command_scope AS scope
      WHERE a.singleton AND scope.command_locked
        AND (scope.first_authorized OR scope.second_authorized)
      FOR KEY SHARE OF a
    ), authority_scope AS MATERIALIZED (
      SELECT scope.*,
        coalesce(a.owner=scope.candidate_owner AND a.epoch_value=$2::text
          AND a.lease_until>pg_catalog.clock_timestamp(),false) AS authority_valid
      FROM command_scope AS scope LEFT JOIN authority_lock AS a ON true
    ), generation_lock AS MATERIALIZED (
      SELECT g.id FROM pqe_control.generations AS g CROSS JOIN authority_scope AS scope
      WHERE scope.command_locked AND scope.authority_valid
        AND ((scope.first_authorized AND g.id=$3::uuid)
          OR (scope.second_authorized AND g.id=${secondGeneration}))
      ORDER BY g.id
      FOR UPDATE OF g
    ), generation_status AS MATERIALIZED (
      SELECT coalesce(bool_or(id=$3::uuid),false) AS first_generation_valid,
        coalesce(bool_or(id=${secondGeneration}),false) AS second_generation_valid
      FROM generation_lock
    ), dispatch_scope AS MATERIALIZED (
      SELECT scope.first_authorized,scope.second_authorized,scope.command_locked,
        scope.authority_valid,generation.first_generation_valid,generation.second_generation_valid,
        CASE WHEN scope.command_locked AND scope.authority_valid
          THEN scope.candidate_owner ELSE NULL::uuid END AS owner
      FROM authority_scope AS scope CROSS JOIN generation_status AS generation
    ) `;

  return {
    name: "pqe_control_write_pair_v4_" + left.kind + "_" + right.kind,
    text:
      locks +
      operationResult(0, firstCall, "first_authorized", "first_generation_valid") +
      " UNION ALL " +
      operationResult(1, guardedSecondCall, "second_authorized", "second_generation_valid"),
    values: [...firstValues, ...secondValues],
  };
}

/** Validate the whole indexed batch before selecting either command's result. */
export function controlWritePairPayloads(raw: unknown): readonly [unknown, unknown] {
  const rows = pairResultSchema.parse(raw);
  const first = rows.find((row) => row.batch_index === 0);
  const second = rows.find((row) => row.batch_index === 1);

  if (!first || !second) {
    throw new Error("CONTROL_WRITE_PAIR_RESULT_INVALID");
  }

  return [first.payload, second.payload];
}
