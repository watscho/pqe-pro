import assert from "node:assert/strict";
import type { Client } from "pg";
import { z } from "zod";

const maximumGenerations = 64 * 64;
const maximumOperations = 20000000;
const partitionSize = 1;
// Keep an overflow row so duplicate/foreign corruption is validated before Map construction.
const maximumPartitionFlags = partitionSize + 1;
const scopeSchema = z.strictObject({
  currentGeneration: z.uuid().optional(),
  generationCount: z.number().int().nonnegative().max(maximumGenerations),
  operationCount: z.number().int().nonnegative().max(maximumOperations),
});
const generationPageSchema = z.array(z.strictObject({ generation_id: z.uuid() })).max(64);
const flagSchema = z
  .strictObject({
    generation: z.uuid(),
    unsettled: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  })
  .refine((row) => row.unsettled > 0 || row.unknown > 0);
const envelopeSchema = z
  .array(
    z.strictObject({
      count: z.number().int().nonnegative().max(maximumPartitionFlags),
      flags: z.array(flagSchema).max(maximumPartitionFlags),
      operations: z.number().int().nonnegative().max(maximumOperations),
    }),
  )
  .length(1);

/** Complete ID census precedes operation partitions and any full generation/capacity records. */
async function historicalIds(
  client: Pick<Client, "query">,
  excluded: string | undefined,
): Promise<readonly string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < 64; page++) {
    const rows = generationPageSchema.parse(
      (
        await client.query<Record<string, unknown>>({
          text: "SELECT id::text AS generation_id FROM pqe_control.generations WHERE ($1::uuid IS NULL OR id<>$1) AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 64",
          values: [excluded ?? null, cursor],
        })
      ).rows,
    );
    assert.equal(
      new Set(rows.map((row) => row.generation_id)).size,
      rows.length,
      "CONTROL_V6_HISTORY_DUPLICATE_GENERATION",
    );

    for (const row of rows) {
      assert.ok(
        cursor === null || row.generation_id > cursor,
        "CONTROL_V6_HISTORY_CURSOR_NOT_FORWARD",
      );
      ids.push(row.generation_id);
      cursor = row.generation_id;
    }

    if (rows.length < 64) {
      return ids;
    }
  }

  // The independently read count caps the complete set at 4096; no 65th page is granted.
  return ids;
}

/** The full independent fingerprint count prevents partitions from hiding unmatched operations. */
export async function readSharedOperationFlags(client: Pick<Client, "query">, rawScope: unknown) {
  const scope = scopeSchema.parse(rawScope);

  const ids = await historicalIds(client, scope.currentGeneration);
  assert.equal(ids.length, scope.generationCount, "CONTROL_V6_HISTORY_GENERATION_COUNT");

  const flags: z.infer<typeof flagSchema>[] = [];
  let observedOperations = 0;

  for (let offset = 0; offset < ids.length; offset += partitionSize) {
    const partition = ids.slice(offset, offset + partitionSize);

    const envelope = envelopeSchema.parse(
      (
        await client.query<Record<string, unknown>>({
          text: `SELECT count(*) FILTER(WHERE flags.unsettled<>0 OR flags.unknown<>0)::integer AS count,
            coalesce(jsonb_agg(to_jsonb(flags)-'operation_count' ORDER BY generation)
              FILTER(WHERE flags.unsettled<>0 OR flags.unknown<>0),'[]'::jsonb) AS flags,
            coalesce(sum(flags.operation_count),0)::integer AS operations
            FROM (
              SELECT generation::text,count(*)::integer AS operation_count,
                count(*) FILTER(WHERE phase<>'settled')::integer AS unsettled,
                coalesce(sum(unknown_remote_outcomes),0)::integer AS unknown
              FROM pqe_control.operations
              WHERE ($1::uuid IS NULL OR generation<>$1) AND generation=ANY($2::uuid[])
              GROUP BY generation ORDER BY generation LIMIT ${maximumPartitionFlags}
            ) flags`,
          values: [scope.currentGeneration ?? null, partition],
        })
      ).rows,
    )[0];
    assert.ok(envelope);
    assert.equal(envelope.flags.length, envelope.count, "CONTROL_V6_HISTORY_OPERATION_FLAGS_COUNT");
    assert.equal(
      new Set(envelope.flags.map((row) => row.generation)).size,
      envelope.flags.length,
      "CONTROL_V6_HISTORY_DUPLICATE_OPERATION_FLAGS",
    );
    assert.ok(
      envelope.flags.every((row) => partition.includes(row.generation)),
      "CONTROL_V6_HISTORY_UNMATCHED_OPERATION_FLAGS",
    );

    observedOperations += envelope.operations;
    assert.ok(
      observedOperations <= scope.operationCount,
      "CONTROL_V6_HISTORY_OPERATION_COUNT_CHANGED",
    );
    flags.push(...envelope.flags);
  }

  assert.equal(
    observedOperations,
    scope.operationCount,
    "CONTROL_V6_HISTORY_OPERATION_COUNT_CHANGED",
  );
  assert.equal(
    new Set(flags.map((row) => row.generation)).size,
    flags.length,
    "CONTROL_V6_HISTORY_DUPLICATE_OPERATION_FLAGS",
  );

  return Object.freeze({
    generationIds: Object.freeze([...ids]),
    flags: new Map(flags.map((row) => [row.generation, row])),
  });
}
