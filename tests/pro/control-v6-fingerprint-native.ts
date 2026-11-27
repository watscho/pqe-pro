import assert from "node:assert/strict";
import type { Client } from "pg";
import { z } from "zod";
import { fingerprintOwnedRows } from "./control-v6-row-fingerprint.mjs";
import {
  controlOperationV6Digest,
  controlOperationV6Version,
  controlOperationV7Digest,
  controlOperationV7Version,
  controlOperationV8Version,
  controlOperationV8Digest,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  registeredSessionBorrowV1Digest,
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV2Version,
  registeredSessionBorrowV2Digest,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";

interface EncodingSample {
  readonly version: string;
  readonly tupleId: string;
  readonly id: string;
  readonly left: string | null;
  readonly right: string | null;
  readonly note: string | null;
  readonly payload: string | null;
  readonly amount: string | null;
  readonly bytes: string | null;
  readonly observedAt: string | null;
  readonly enabled: boolean | null;
  readonly tags: readonly (string | null)[] | null;
  readonly counter: string | null;
}

const resultSchema = z.strictObject({
  name: z.string().min(1).max(64),
  row_hash: z.string().regex(/^[a-f0-9]{64}$/u),
});

/** Read-only SQL values prove full-row/xmin sensitivity without changing historical ledger data. */
export async function verifyControlV6FingerprintEncoding(client: Pick<Client, "query">) {
  const original: EncodingSample = {
    version: "1",
    tupleId: "(0,1)",
    id: "item-1",
    left: "a|b",
    right: "c",
    note: 'Unicode é 🧭 and "quotes"\n',
    payload: JSON.stringify({ nested: [null, "x", { exact: "9007199254740993" }] }),
    amount: "9007199254740993.0001",
    bytes: "\\x00ff01",
    observedAt: "2026-10-29T08:00:00.123456Z",
    enabled: true,
    tags: ["x", null, ""],
    counter: "9223372036854775806",
  };
  const samples: readonly { readonly name: string; readonly value: EncodingSample }[] = [
    { name: "original", value: original },
    { name: "identical", value: { ...original } },
    { name: "xmin", value: { ...original, version: "2" } },
    { name: "physical-tuple", value: { ...original, tupleId: "(0,2)" } },
    { name: "id", value: { ...original, id: "item-2" } },
    { name: "left", value: { ...original, left: "a" } },
    { name: "right", value: { ...original, right: "b|c" } },
    { name: "field-framing", value: { ...original, left: "a", right: "b|c" } },
    { name: "null-text", value: { ...original, note: null } },
    { name: "empty-text", value: { ...original, note: "" } },
    { name: "unicode", value: { ...original, note: 'Unicode e 🧭 and "quotes"\n' } },
    { name: "json", value: { ...original, payload: JSON.stringify({ nested: [null, "y"] }) } },
    { name: "numeric-precision", value: { ...original, amount: "9007199254740993.0002" } },
    { name: "bytes", value: { ...original, bytes: "\\x00ff02" } },
    { name: "empty-bytes", value: { ...original, bytes: "\\x" } },
    { name: "null-bytes", value: { ...original, bytes: null } },
    { name: "timestamp", value: { ...original, observedAt: "2026-10-29T08:00:00.123457Z" } },
    { name: "boolean", value: { ...original, enabled: false } },
    { name: "array", value: { ...original, tags: ["x", "", null] } },
    { name: "empty-array", value: { ...original, tags: [] } },
    { name: "null-array", value: { ...original, tags: null } },
    { name: "int64", value: { ...original, counter: "9223372036854775807" } },
  ];
  const casts = [
    "text",
    "xid",
    "tid",
    "text",
    "text",
    "text",
    "text",
    "jsonb",
    "numeric",
    "bytea",
    "timestamptz",
    "boolean",
    "text[]",
    "int8",
  ];
  const values: unknown[] = [];
  const rows = samples.map(({ name, value }) => {
    const start = values.length;
    values.push(
      name,
      value.version,
      value.tupleId,
      value.id,
      value.left,
      value.right,
      value.note,
      value.payload,
      value.amount,
      value.bytes,
      value.observedAt,
      value.enabled,
      value.tags,
      value.counter,
    );

    return `(${casts.map((type, index) => `$${start + index + 1}::${type}`).join(",")})`;
  });
  const actual = z
    .array(resultSchema)
    .length(samples.length)
    .parse(
      (
        await client.query<Record<string, unknown>>({
          text: `WITH samples(name,version,tuple_id,id,left_text,right_text,note,payload,amount,bytes,observed_at,enabled,tags,counter) AS (VALUES ${rows.join(",")})
        SELECT s.name,encode(sha256(pg_catalog.record_send(ROW(s.version,s.tuple_id,t))),'hex') AS row_hash
        FROM samples s CROSS JOIN LATERAL (SELECT s.id,s.left_text,s.right_text,s.note,s.payload,s.amount,s.bytes,s.observed_at,s.enabled,s.tags,s.counter) t
        ORDER BY s.name`,
          values,
        })
      ).rows,
    );
  assert.equal(new Set(actual.map((row) => row.name)).size, samples.length);
  const originalHash = actual.find((row) => row.name === "original")?.row_hash;
  assert.ok(originalHash);
  assert.equal(actual.find((row) => row.name === "identical")?.row_hash, originalHash);
  const distinct = actual.filter((row) => row.name !== "identical");
  assert.equal(new Set(distinct.map((row) => row.row_hash)).size, distinct.length);

  const typed = z
    .strictObject({
      int32: z.string().regex(/^[a-f0-9]{64}$/u),
      int64: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .parse(
      (
        await client.query<Record<string, unknown>>(`SELECT
    encode(sha256(pg_catalog.record_send(ROW('1'::xid,'(0,1)'::tid,ROW(1::integer)))),'hex') AS int32,
    encode(sha256(pg_catalog.record_send(ROW('1'::xid,'(0,1)'::tid,ROW(1::bigint)))),'hex') AS int64`)
      ).rows[0],
    );
  assert.notEqual(typed.int32, typed.int64);

  return Object.freeze({
    format: "heap_tuple_binary_xmin_v3",
    samples: samples.length,
    identicalInputStable: true,
    everyColumnXminAndTupleSensitive: true,
    scopeOwnership: await verifyScopeOwnership(client),
    typedNullLengthAndFieldFraming: true,
    cursorKeyDecoding: await verifyCursorKeyDecoding(client),
    businessCalls: 0,
    ledgerWrites: 0,
  });
}

/** The pinned driver's array and JSON codecs preserve the same bounded text keys. */
async function verifyCursorKeyDecoding(client: Pick<Client, "query">) {
  const samples: readonly (readonly string[])[] = [
    ["item-1"],
    [""],
    ["null"],
    ["NULL"],
    ["__proto__"],
    ['["a","b"]'],
    ["a\\b", '"quoted"', "line\nbreak", "tab\tvalue"],
    ["é🧭", "e\u0301🧭"],
    ["a", "b|c"],
    ["a|b", "c"],
    ["x".repeat(1024)],
  ];
  const values: unknown[] = [];
  const rows = samples.map((keys, position) => {
    const offset = values.length;
    values.push(position, keys);

    return `($${offset + 1}::integer,$${offset + 2}::text[])`;
  });
  const keysSchema = z.array(z.string().max(1024)).min(1).max(4);
  const actual = z
    .array(
      z.strictObject({
        position: z
          .number()
          .int()
          .min(0)
          .max(samples.length - 1),
        array_keys: keysSchema,
        json_keys: keysSchema,
      }),
    )
    .length(samples.length)
    .parse(
      (
        await client.query<Record<string, unknown>>({
          text: `SELECT s.position,s.keys AS array_keys,pg_catalog.to_json(s.keys) AS json_keys
            FROM (VALUES ${rows.join(",")}) AS s(position,keys) ORDER BY s.position`,
          values,
        })
      ).rows,
    );

  for (const [position, sample] of actual.entries()) {
    assert.equal(sample.position, position);
    assert.deepEqual(sample.array_keys, samples[position]);
    assert.deepEqual(sample.json_keys, sample.array_keys);
  }

  return Object.freeze({
    samples: samples.length,
    exactArrayEquivalence: true,
    unicodeAndFieldFramingPreserved: true,
  });
}

const sessionSettingsSql = `SELECT current_setting('enable_seqscan') AS sequential_scan,
  current_setting('enable_indexscan') AS index_scan,current_setting('enable_indexonlyscan') AS index_only_scan,
  current_setting('enable_bitmapscan') AS bitmap_scan,current_setting('max_parallel_workers_per_gather') AS parallel_workers,
  current_setting('synchronize_seqscans') AS synchronized_scan,current_setting('application_name') AS application_name`;
const sessionSettingsSchema = z.strictObject({
  sequential_scan: z.enum(["on", "off"]),
  index_scan: z.enum(["on", "off"]),
  index_only_scan: z.enum(["on", "off"]),
  bitmap_scan: z.enum(["on", "off"]),
  parallel_workers: z.string().regex(/^[0-9]+$/u),
  synchronized_scan: z.enum(["on", "off"]),
  application_name: z.string().max(64),
});

/** An actual parent transaction, local marker and transaction lock survive the caller scope. */
async function verifyScopeOwnership(client: Pick<Client, "query">) {
  const readSettings = async () =>
    sessionSettingsSchema.parse(
      (await client.query<Record<string, unknown>>(sessionSettingsSql)).rows[0],
    );
  const before = await readSettings();
  const own = await fingerprintOwnedRows(client, "pqe_control.operation_function_installations");
  const installationRows = (
    await client.query<Record<string, unknown>>(
      "SELECT version,digest FROM pqe_control.operation_function_installations ORDER BY version",
    )
  ).rows;
  assert.deepEqual(installationRows, [
    { version: controlOperationV6Version, digest: controlOperationV6Digest },
    { version: controlOperationV7Version, digest: controlOperationV7Digest },
    { version: controlOperationV8Version, digest: controlOperationV8Digest },
    { version: registeredSessionBorrowV1Version, digest: registeredSessionBorrowV1Digest },
    { version: registeredSessionBorrowV2Version, digest: registeredSessionBorrowV2Digest },
  ]);
  assert.equal(own.rows, "5");
  assert.equal(own.rowOrder, "heap_tuple_binary_xmin_v3");
  assert.deepEqual(await readSettings(), before);

  const lockSql = `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid()
    AND locktype='advisory' AND classid=1347503414 AND objid=7 AND objsubid=2 AND granted) AS held`;
  await client.query("BEGIN READ ONLY");
  try {
    await client.query("SET LOCAL application_name='pqe.v6.native.parent-scope'");
    const acquired = (
      await client.query<Record<string, unknown>>(
        "SELECT pg_try_advisory_xact_lock(1347503414,7) AS locked",
      )
    ).rows[0]?.locked;
    assert.equal(acquired, true);
    const parent = await readSettings();
    const nested = await fingerprintOwnedRows(
      client,
      "pqe_control.operation_function_installations",
      {},
      undefined,
      "caller",
    );
    assert.deepEqual(nested, own);
    assert.deepEqual(await readSettings(), parent);
    assert.equal((await client.query<Record<string, unknown>>(lockSql)).rows[0]?.held, true);
  } finally {
    await client.query("ROLLBACK");
  }

  assert.deepEqual(await readSettings(), before);
  assert.equal((await client.query<Record<string, unknown>>(lockSql)).rows[0]?.held, false);

  return Object.freeze({
    helperSettingsRestored: true,
    parentSettingsAndLockPreserved: true,
    parentRollbackObserved: true,
  });
}
