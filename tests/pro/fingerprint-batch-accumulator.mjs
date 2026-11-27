import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
const fingerprintContextSchema = z.strictObject({
  expectedRows: z
    .string()
    .regex(/^(?:0|[1-9][0-9]{0,7})$/u)
    .refine((value) => BigInt(value) <= 20000000n),
  keyWidth: z.number().int().min(1).max(4),
});

const pageSize = 512;
const rowSchema = z.strictObject({
  row_hash: z.string().regex(/^[a-f0-9]{64}$/u),
  tuple_id: z.string().regex(/^\((?:0|[1-9][0-9]{0,9}),[1-9][0-9]{0,4}\)$/u),
  cursor_key: z.array(z.string().max(1024)).min(1).max(4),
});
const rowBatchSchema = z.array(rowSchema).max(pageSize);

export function createFingerprintBatchAccumulator(context) {
  const parsed = fingerprintContextSchema.parse(context);
  const expectedRows = BigInt(parsed.expectedRows);
  const keyWidth = parsed.keyWidth;
  const hash = createHash("sha256");
  let observedRows = 0n;
  let previousTuple = -1;
  let finished = false;

  function consume(raw, window) {
    assert.equal(finished, false, "CONTROL_V6_FINGERPRINT_PROCESSOR_FINISHED");
    const batch = rowBatchSchema.parse(raw);
    const keys = new Set();
    for (const row of batch) {
      assert.equal(row.cursor_key.length, keyWidth, "CONTROL_V6_FINGERPRINT_CURSOR_SHAPE");
      let key;
      if (keyWidth === 1) {
        key = row.cursor_key[0];
      } else {
        key = "";
        // Length framing is injective over validated strings, including delimiters and Unicode.
        for (const part of row.cursor_key) {
          key += `${part.length}:${part}`;
        }
      }
      keys.add(key);
    }
    assert.equal(keys.size, batch.length, "CONTROL_V6_FINGERPRINT_DUPLICATE_ROW");
    const nextRows = observedRows + BigInt(batch.length);
    assert.ok(nextRows <= expectedRows, "CONTROL_V6_FINGERPRINT_ROW_COUNT_CHANGED");
    const windowStart = window === undefined ? undefined : Number(window.start);
    const windowEnd = window === undefined ? undefined : Number(window.end);
    let lastTuple = previousTuple;
    let forward = true;
    const hashes = [];

    for (const row of batch) {
      const separator = row.tuple_id.indexOf(",");
      const block = Number(row.tuple_id.slice(1, separator));
      const offset = Number(row.tuple_id.slice(separator + 1, -1));
      assert.ok(block <= 4294967295 && offset <= 65535, "CONTROL_V6_FINGERPRINT_TUPLE_BOUND");
      if (windowStart !== undefined && windowEnd !== undefined) {
        assert.ok(
          block >= windowStart && block < windowEnd,
          "CONTROL_V6_FINGERPRINT_TUPLE_OUTSIDE_WINDOW",
        );
      }
      const tuple = block * 65536 + offset;
      forward = forward && tuple > lastTuple;
      lastTuple = tuple;
      hashes.push(row.row_hash);
    }
    // Preserve whole-batch key/bounds/order validation before committing any private state.
    assert.equal(forward, true, "CONTROL_V6_FINGERPRINT_TUPLE_NOT_FORWARD");
    hash.update(hashes.join(""), "ascii");
    observedRows = nextRows;
    previousTuple = lastTuple;
    return { length: batch.length, rows: observedRows.toString() };
  }

  return {
    consume,
    finish() {
      assert.equal(finished, false, "CONTROL_V6_FINGERPRINT_PROCESSOR_FINISHED");
      assert.equal(observedRows, expectedRows, "CONTROL_V6_FINGERPRINT_SHORT_SCAN");
      finished = true;
      return {
        rows: observedRows.toString(),
        digest: hash.digest("hex"),
        rowOrder: "heap_tuple_binary_xmin_v3",
      };
    },
  };
}
