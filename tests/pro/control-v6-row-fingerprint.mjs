import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createFingerprintBatchAccumulator } from "./fingerprint-batch-accumulator.mjs";
import { fetchFingerprintWindow } from "./native-fingerprint-window.mjs";
import { z } from "zod";

const pageSize = 512;
const maximumRows = 20000000n;
const quiescentWindowBlocks = 32n;
const countWindowsPerTransaction = 32n;
const maximumWindowCountBytes = 1024 * 1024;
const countWindowRowsSchema = z
  .array(
    z.strictObject({
      start_block: z.string().regex(/^(?:0|[1-9][0-9]{0,9})$/u),
      rows: z.string().regex(/^(?:0|[1-9][0-9]{0,7})$/u),
    }),
  )
  .length(1);
const countSchema = z.strictObject({ rows: z.string().regex(/^(?:0|[1-9][0-9]{0,7})$/u) });
const columnSchema = z.strictObject({ name: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/u) });
const quiescentSettingsRowsSchema = z
  .array(
    z.strictObject({
      sequential_scan: z.literal("off"),
      tid_scan: z.literal("on"),
      index_scan: z.literal("off"),
      index_only_scan: z.literal("off"),
      bitmap_scan: z.literal("off"),
      parallel_workers: z.literal("0"),
      synchronized_scan: z.literal("off"),
    }),
  )
  .length(1);
const heapIdentitySchema = z.strictObject({
  relation_oid: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/u)
    .refine((value) => value.length < 10 || value <= "4294967295"),
  filenode: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/u)
    .refine((value) => value.length < 10 || value <= "4294967295"),
  main_bytes: z.string().regex(/^(?:0|[1-9][0-9]{0,14})$/u),
  block_size: z
    .number()
    .int()
    .min(1024)
    .max(32768)
    .refine((value) => (value & (value - 1)) === 0),
  relation_kind: z.literal("r"),
  access_method: z.literal("heap"),
  has_descendants: z.literal(false),
});
const exclusionsSchema = z.strictObject({
  excludeGeneration: z.uuid().optional(),
  excludeCommands: z.array(z.uuid()).max(64).default([]),
  excludeInstallationVersion: z
    .enum([
      "pro-control-operation-functions-v7",
      "pro-control-outcome-lookup-v2",
      "pro-control-registered-session-borrow-v1",
      "pro-control-operation-functions-v8",
      "pro-control-registered-session-borrow-v2",
    ])
    .optional(),
});

/** Exclude only exact fixture records or one fixed owner-installed additive version. */
function ownedExclusions(relation, raw) {
  const exclusions = exclusionsSchema.parse(raw);
  const commands = exclusions.excludeCommands;
  assert.equal(
    new Set(commands.map((command) => command.toLowerCase())).size,
    commands.length,
    "CONTROL_V6_FINGERPRINT_DUPLICATE_EXCLUSION",
  );
  const clauses = [];
  const values = [];
  const generation = exclusions.excludeGeneration;
  const installationVersion = exclusions.excludeInstallationVersion;

  if (installationVersion !== undefined) {
    assert.equal(generation, undefined, "CONTROL_V6_FINGERPRINT_INSTALLATION_EXCLUSION_SCOPE");
    assert.equal(commands.length, 0, "CONTROL_V6_FINGERPRINT_INSTALLATION_EXCLUSION_SCOPE");
    const installationRelation =
      installationVersion === "pro-control-outcome-lookup-v2"
        ? "pqe_control.outcome_lookup_installations"
        : "pqe_control.operation_function_installations";
    assert.equal(
      relation,
      installationRelation,
      "CONTROL_V6_FINGERPRINT_INSTALLATION_EXCLUSION_RELATION",
    );
    clauses.push('t."version"<>$1::text');
    values.push(installationVersion);
  }

  if (generation !== undefined) {
    switch (relation) {
      case "pqe_control.generations":
        clauses.push('t."id"<>$1::uuid');
        values.push(generation);
        break;
      case "pqe_control.allocations":
      case "pqe_control.operations":
      case "pqe_control.resources":
        clauses.push('t."generation"<>$1::uuid');
        values.push(generation);
        break;
      case "pqe_control.outcomes":
        clauses.push(
          "(t.scope_generation IS DISTINCT FROM $1::uuid AND t.outcome->>'generation' IS DISTINCT FROM $1::text AND t.outcome->>'id' IS DISTINCT FROM $1::text)",
        );
        values.push(generation);
        break;
      case "pqe_control.operation_function_installations":
      case "pqe_control.outcome_lookup_installations":
        // Installation history is never owned by one fixture generation.
        break;
      default:
        throw new Error("CONTROL_V6_FINGERPRINT_EXCLUSION_RELATION");
    }
  }

  if (commands.length > 0) {
    assert.equal(relation, "pqe_control.outcomes", "CONTROL_V6_FINGERPRINT_COMMAND_RELATION");
    values.push(commands);
    clauses.push(`t.command_id<>ALL($${values.length}::uuid[])`);
  }

  return { clauses, values };
}

/**
 * Compare complete database-local tuples and xmin in deterministic physical heap order.
 * Quiescent mode requires continuously guarded writer exclusion, not a global MVCC snapshot.
 */
export async function fingerprintOwnedRows(
  client,
  relation,
  exclusions = {},
  onReadBoundary,
  transactionScope = "helper",
) {
  assert.match(relation, /^(?:pqe_meta|pqe_control|catalog|work_items)\.[a-z_][a-z0-9_]{0,62}$/u);
  const scope = z.enum(["helper", "caller", "quiescent"]).parse(transactionScope);

  if (scope === "quiescent") {
    assert.equal(
      typeof onReadBoundary,
      "function",
      "CONTROL_V6_FINGERPRINT_QUIESCENCE_CALLBACK_REQUIRED",
    );
  }

  const filter = ownedExclusions(relation, exclusions);
  const qualified = relation
    .split(".")
    .map((part) => `"${part}"`)
    .join(".");
  async function read(query, beforeDispatch) {
    if (scope !== "quiescent" && onReadBoundary) {
      await onReadBoundary();
    }

    beforeDispatch?.();
    const result = await client.query(query);

    if (scope !== "quiescent" && onReadBoundary) {
      await onReadBoundary();
    }

    return result;
  }

  async function readHeapIdentity() {
    const identities = z
      .array(heapIdentitySchema)
      .length(1)
      .parse(
        (
          await read({
            text: `SELECT c.oid::text AS relation_oid,pg_catalog.pg_relation_filenode(c.oid)::text AS filenode,
              pg_catalog.pg_relation_size(c.oid,'main')::text AS main_bytes,
              current_setting('block_size')::integer AS block_size,c.relkind::text AS relation_kind,
              a.amname AS access_method,EXISTS(SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent=c.oid) AS has_descendants
              FROM pg_catalog.pg_class c JOIN pg_catalog.pg_am a ON a.oid=c.relam
              WHERE c.oid=pg_catalog.to_regclass($1)`,
            values: [relation],
          })
        ).rows,
      );
    const identity = identities[0];
    const bytes = BigInt(identity.main_bytes);
    const blockSize = BigInt(identity.block_size);

    assert.equal(bytes % blockSize, 0n, "CONTROL_V6_FINGERPRINT_HEAP_SIZE_ALIGNMENT");
    assert.ok(bytes / blockSize <= 4294967295n, "CONTROL_V6_FINGERPRINT_HEAP_BLOCK_BOUND");

    return identity;
  }

  if (scope === "quiescent") {
    await onReadBoundary();
  }

  const initialHeap = scope === "quiescent" ? await readHeapIdentity() : undefined;
  let windowCounts;
  let countedWindows = 0;

  if (initialHeap) {
    const blocks = BigInt(initialHeap.main_bytes) / BigInt(initialHeap.block_size);
    const windows = (blocks + quiescentWindowBlocks - 1n) / quiescentWindowBlocks;
    assert.ok(
      windows * 4n <= BigInt(maximumWindowCountBytes),
      "CONTROL_V6_FINGERPRINT_WINDOW_METADATA_BOUND",
    );
    windowCounts = new Uint32Array(Number(windows));
  }
  const columns = z
    .array(columnSchema)
    .min(1)
    .max(4)
    .parse(
      (
        await read({
          text: "SELECT a.attname AS name FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,position) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE i.indrelid=to_regclass($1) AND i.indisprimary ORDER BY k.position",
          values: [relation],
        })
      ).rows,
    )
    .map((column) => column.name);
  assert.equal(
    new Set(columns).size,
    columns.length,
    "CONTROL_V6_FINGERPRINT_DUPLICATE_KEY_COLUMN",
  );

  async function countWholeRelation() {
    const where = filter.clauses.length > 0 ? ` WHERE ${filter.clauses.join(" AND ")}` : "";
    const result = countSchema.parse(
      (
        await read({
          text: `SELECT count(*)::text AS rows FROM ${qualified} t${where}`,
          values: filter.values,
        })
      ).rows[0],
    );
    const value = BigInt(result.rows);
    assert.ok(value <= maximumRows, "CONTROL_V6_FINGERPRINT_ROW_BOUND");
    return value;
  }

  async function count(captureWindows = false) {
    if (scope !== "quiescent" || initialHeap.main_bytes === "0") {
      return await countWholeRelation();
    }

    const blocks = BigInt(initialHeap.main_bytes) / BigInt(initialHeap.block_size);
    const chunkBlocks = quiescentWindowBlocks * countWindowsPerTransaction;
    let total = 0n;

    for (let start = 0n; start < blocks; start += chunkBlocks) {
      const end = start + chunkBlocks < blocks ? start + chunkBlocks : blocks;
      const countCursor = `pqe_count_${randomUUID().replaceAll("-", "")}`;
      const firstParameter = filter.values.length + 1;
      const clauses = [
        ...filter.clauses,
        "t.ctid >= format('(%s,0)',w.block_start)::tid",
        `t.ctid < format('(%s,0)',least(w.block_start+32,$${firstParameter + 1}::bigint))::tid`,
      ];

      // The first chunk inherits the existing initial/last-scan boundary; every further
      // grant rechecks custody and heap identity after the previous rollback.
      if (start > 0n) {
        await onReadBoundary();
        assert.deepEqual(
          await readHeapIdentity(),
          initialHeap,
          "CONTROL_V6_FINGERPRINT_HEAP_IDENTITY_CHANGED",
        );
      }
      const countInChunk = await withQuiescentTransaction(async () => {
        await read({
          text: `DECLARE "${countCursor}" NO SCROLL CURSOR FOR
            SELECT w.block_start::text AS start_block,c.rows
            FROM generate_series($${firstParameter}::bigint,$${firstParameter + 1}::bigint-1,32) AS w(block_start)
            CROSS JOIN LATERAL (SELECT count(*)::text AS rows FROM ONLY ${qualified} t WHERE ${clauses.join(" AND ")}) c`,
          values: [...filter.values, start.toString(), end.toString()],
        });
        const windows = Number((end - start + quiescentWindowBlocks - 1n) / quiescentWindowBlocks);
        const fetch = `FETCH FORWARD 1 FROM "${countCursor}"`;
        // Batch transport only: every SQL statement still executes one 32-block range.
        // At most 32 window results plus terminal EOF remain below the FETCH512 row cap.
        const results = await read({
          text: Array.from({ length: windows + 1 }, () => fetch).join(";\n"),
          values: [],
        });
        assert.equal(Array.isArray(results), true, "CONTROL_V6_FINGERPRINT_COUNT_BATCH");
        assert.equal(results.length, windows + 1, "CONTROL_V6_FINGERPRINT_COUNT_BATCH_LENGTH");
        let subtotal = 0n;
        for (let index = 0; index < windows; index += 1) {
          const result = results[index];
          assert.equal(result?.command, "FETCH", "CONTROL_V6_FINGERPRINT_COUNT_FETCH_ACK");
          assert.equal(result.rowCount, 1, "CONTROL_V6_FINGERPRINT_COUNT_FETCH_COUNT");
          const row = countWindowRowsSchema.parse(result.rows)[0];
          assert.equal(
            row.start_block,
            (start + BigInt(index) * quiescentWindowBlocks).toString(),
            "CONTROL_V6_FINGERPRINT_COUNT_WINDOW_ORDER",
          );
          const rows = BigInt(row.rows);
          const blockStart = start + BigInt(index) * quiescentWindowBlocks;
          const blockEnd =
            blockStart + quiescentWindowBlocks < blocks
              ? blockStart + quiescentWindowBlocks
              : blocks;
          assert.ok(
            rows <= (blockEnd - blockStart) * (BigInt(initialHeap.block_size) / 4n),
            "CONTROL_V6_FINGERPRINT_WINDOW_ROW_BOUND",
          );
          if (captureWindows) {
            assert.ok(windowCounts && countedWindows < windowCounts.length);
            windowCounts[countedWindows] = Number(rows);
            countedWindows += 1;
          }
          subtotal += rows;
          assert.ok(total + subtotal <= maximumRows, "CONTROL_V6_FINGERPRINT_ROW_BOUND");
        }
        const terminal = results[windows];
        assert.equal(terminal?.command, "FETCH", "CONTROL_V6_FINGERPRINT_COUNT_FETCH_ACK");
        assert.equal(terminal.rowCount, 0, "CONTROL_V6_FINGERPRINT_COUNT_TERMINAL_COUNT");
        assert.deepEqual(terminal.rows, [], "CONTROL_V6_FINGERPRINT_COUNT_EXTRA_WINDOW");
        return subtotal;
      });
      total += countInChunk;
    }
    return total;
  }

  async function withQuiescentTransaction(work) {
    let transactionAttempted = false;
    let rollbackConfirmed = false;
    let workFailed = false;
    let workFailure;
    let transactionCleanupFailure;
    let result;
    try {
      const startup = await read(
        {
          text: `BEGIN READ ONLY;
            SELECT set_config('enable_seqscan','off',true) AS sequential_scan,
              set_config('enable_tidscan','on',true) AS tid_scan,
              set_config('enable_indexscan','off',true) AS index_scan,
              set_config('enable_indexonlyscan','off',true) AS index_only_scan,
              set_config('enable_bitmapscan','off',true) AS bitmap_scan,
              set_config('max_parallel_workers_per_gather','0',true) AS parallel_workers,
              set_config('synchronize_seqscans','off',true) AS synchronized_scan`,
          values: [],
        },
        () => {
          transactionAttempted = true;
        },
      );
      assert.equal(Array.isArray(startup), true, "CONTROL_V6_FINGERPRINT_STARTUP_RESULTS");
      assert.equal(startup.length, 2, "CONTROL_V6_FINGERPRINT_STARTUP_RESULT_COUNT");

      const [begin, settings] = startup;
      assert.equal(begin?.command, "BEGIN", "CONTROL_V6_FINGERPRINT_BEGIN_ACK");
      assert.deepEqual(begin.rows, [], "CONTROL_V6_FINGERPRINT_BEGIN_ROWS");
      assert.equal(begin.rowCount, null, "CONTROL_V6_FINGERPRINT_BEGIN_COUNT");
      assert.equal(settings?.command, "SELECT", "CONTROL_V6_FINGERPRINT_SETTINGS_ACK");
      assert.equal(settings.rowCount, 1, "CONTROL_V6_FINGERPRINT_SETTINGS_COUNT");
      quiescentSettingsRowsSchema.parse(settings.rows);

      result = await work(() => {
        assert.equal(rollbackConfirmed, false, "CONTROL_V6_FINGERPRINT_DUPLICATE_ROLLBACK");
        rollbackConfirmed = true;
      });
    } catch (error) {
      workFailed = true;
      workFailure = error;
    } finally {
      if (transactionAttempted && !rollbackConfirmed) {
        try {
          const rolledBack = await client.query({ text: "ROLLBACK", values: [] });
          assert.equal(rolledBack.command, "ROLLBACK", "CONTROL_V6_FINGERPRINT_ROLLBACK_ACK");
          assert.deepEqual(rolledBack.rows, [], "CONTROL_V6_FINGERPRINT_ROLLBACK_ROWS");
          assert.equal(rolledBack.rowCount, null, "CONTROL_V6_FINGERPRINT_ROLLBACK_COUNT");
        } catch (cleanupError) {
          transactionCleanupFailure = new AggregateError(
            workFailed ? [workFailure, cleanupError] : [cleanupError],
            "CONTROL_V6_FINGERPRINT_CLEANUP_UNCONFIRMED",
            { cause: cleanupError },
          );
        }
      }
    }
    if (transactionCleanupFailure !== undefined) {
      throw transactionCleanupFailure;
    }
    if (workFailed) {
      throw workFailure;
    }
    return result;
  }

  const expectedRows = await count(true);
  const processor = createFingerprintBatchAccumulator({
    expectedRows: expectedRows.toString(),
    keyWidth: columns.length,
  });
  // Use the driver's JSON decoder while preserving the exact text key array.
  const cursorProjection = columns.map((name) => `t."${name}"::text`).join(",");
  const cursor = `pqe_fp_${randomUUID().replaceAll("-", "")}`;
  const where = filter.clauses.length > 0 ? `WHERE ${filter.clauses.join(" AND ")}` : "";
  let observedRows = 0n;
  let scopeAttempted = false;
  let failed = false;
  let failure;
  let cleanupFailure;

  function consumeBatch(raw, window) {
    const consumed = processor.consume(raw, window);
    observedRows = BigInt(consumed.rows);
    return consumed.length;
  }

  async function scanQuiescentWindow(window) {
    const windowCursor = `pqe_fp_${randomUUID().replaceAll("-", "")}`;
    const clauses = [
      ...filter.clauses,
      `t.ctid >= $${filter.values.length + 1}::tid`,
      `t.ctid < $${filter.values.length + 2}::tid`,
    ];
    await withQuiescentTransaction(async (acknowledgeRollback) => {
      assert.ok(windowCounts);
      const expectedWindowRows = windowCounts[Number(window.start / quiescentWindowBlocks)];
      assert.notEqual(expectedWindowRows, undefined);
      const result = await fetchFingerprintWindow(
        client,
        {
          cursor: windowCursor,
          text: `DECLARE "${windowCursor}" NO SCROLL CURSOR FOR SELECT encode(sha256(pg_catalog.record_send(ROW(t.xmin,t.ctid,t))),'hex') AS row_hash,pg_catalog.to_json(ARRAY[${cursorProjection}]) AS cursor_key,t.ctid::text AS tuple_id FROM ONLY ${qualified} t WHERE ${clauses.join(" AND ")}`,
          values: [...filter.values, `(${window.start},0)`, `(${window.end},0)`],
          expectedRows: expectedWindowRows,
        },
        (batch) => consumeBatch(batch, window),
      );
      assert.equal(result.rollbackConfirmed, true);
      acknowledgeRollback();
    });
  }

  if (scope === "quiescent") {
    assert.ok(initialHeap);
    assert.equal(countedWindows, windowCounts.length, "CONTROL_V6_FINGERPRINT_WINDOW_COUNT");
    const heapBlocks = BigInt(initialHeap.main_bytes) / BigInt(initialHeap.block_size);

    assert.deepEqual(
      await readHeapIdentity(),
      initialHeap,
      "CONTROL_V6_FINGERPRINT_HEAP_IDENTITY_CHANGED",
    );

    for (let start = 0n; start < heapBlocks; start += quiescentWindowBlocks) {
      const candidateEnd = start + quiescentWindowBlocks;
      const window = {
        start,
        end: candidateEnd < heapBlocks ? candidateEnd : heapBlocks,
      };

      await scanQuiescentWindow(window);
      await onReadBoundary();
      assert.deepEqual(
        await readHeapIdentity(),
        initialHeap,
        "CONTROL_V6_FINGERPRINT_HEAP_IDENTITY_CHANGED",
      );
    }

    assert.equal(observedRows, expectedRows, "CONTROL_V6_FINGERPRINT_SHORT_SCAN");
  } else if (expectedRows > 0n) {
    try {
      await read(
        {
          text: scope === "helper" ? "BEGIN READ ONLY" : `SAVEPOINT "${cursor}"`,
          values: [],
        },
        () => {
          scopeAttempted = true;
        },
      );
      const settings = await read({
        text: `SELECT set_config('enable_seqscan','on',true) AS sequential_scan,
          set_config('enable_indexscan','off',true) AS index_scan,
          set_config('enable_indexonlyscan','off',true) AS index_only_scan,
          set_config('enable_bitmapscan','off',true) AS bitmap_scan,
          set_config('max_parallel_workers_per_gather','0',true) AS parallel_workers,
          set_config('synchronize_seqscans','off',true) AS synchronized_scan`,
        values: [],
      });
      z.strictObject({
        sequential_scan: z.literal("on"),
        index_scan: z.literal("off"),
        index_only_scan: z.literal("off"),
        bitmap_scan: z.literal("off"),
        parallel_workers: z.literal("0"),
        synchronized_scan: z.literal("off"),
      }).parse(settings.rows[0]);

      // Local scan settings force one forward heap traversal from block zero. No index sort,
      // parallel interleaving or synchronized scan start can change tuple publication order.
      // record_send frames every column, xmin and physical tuple identity without JSON encoding.
      await read({
        text: `DECLARE "${cursor}" NO SCROLL CURSOR FOR SELECT encode(sha256(pg_catalog.record_send(ROW(t.xmin,t.ctid,t))),'hex') AS row_hash,pg_catalog.to_json(ARRAY[${cursorProjection}]) AS cursor_key,t.ctid::text AS tuple_id FROM ${qualified} t ${where}`,
        values: filter.values,
      });

      while (true) {
        const batch = (
          await read({ text: `FETCH FORWARD ${pageSize} FROM "${cursor}"`, values: [] })
        ).rows;
        const length = consumeBatch(batch);
        if (length === 0) {
          assert.equal(observedRows, expectedRows, "CONTROL_V6_FINGERPRINT_SHORT_SCAN");
          break;
        }
      }

      await read({ text: `CLOSE "${cursor}"`, values: [] });
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      if (scopeAttempted) {
        try {
          // Cleanup bypasses an already failed renewal callback and observes every original.
          // A caller's savepoint retains its earlier DDL/locks and restores all local settings.
          if (scope === "caller") {
            await client.query({ text: `ROLLBACK TO SAVEPOINT "${cursor}"`, values: [] });
            await client.query({ text: `RELEASE SAVEPOINT "${cursor}"`, values: [] });
          } else {
            await client.query({ text: "ROLLBACK", values: [] });
          }
        } catch (cleanupError) {
          cleanupFailure = new AggregateError(
            failed ? [failure, cleanupError] : [cleanupError],
            "CONTROL_V6_FINGERPRINT_CLEANUP_UNCONFIRMED",
            { cause: cleanupError },
          );
        }
      }
    }
  }

  if (cleanupFailure !== undefined) {
    throw cleanupFailure;
  }

  if (failed) {
    throw failure;
  }

  assert.equal(await count(), expectedRows, "CONTROL_V6_FINGERPRINT_ROW_COUNT_CHANGED");

  if (scope === "quiescent") {
    assert.deepEqual(
      await readHeapIdentity(),
      initialHeap,
      "CONTROL_V6_FINGERPRINT_HEAP_IDENTITY_CHANGED",
    );
    await onReadBoundary();
  }

  return processor.finish();
}
