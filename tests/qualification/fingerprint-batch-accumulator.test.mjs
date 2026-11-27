import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createFingerprintBatchAccumulator } from "../pro/fingerprint-batch-accumulator.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const window = Object.freeze({ start: 0n, end: 32n });
function rows(size, width = 1) {
  return Array.from({ length: size }, (_, index) => ({
    row_hash: hash(`physical-row-${index}`),
    tuple_id: `(${Math.floor(index / 100)},${(index % 100) + 1})`,
    cursor_key: Array.from({ length: width }, (_, key) => `${index}:ключ:${key}:🧪`),
  }));
}
const expected = (batch) => ({
  rows: batch.length.toString(),
  digest: hash(batch.map((row) => row.row_hash).join("")),
  rowOrder: "heap_tuple_binary_xmin_v3",
});

for (const width of [1, 2, 4]) {
  for (const size of [0, 1, 512, 1025]) {
    test(`fingerprint accumulation preserves canonical bytes for ${size} rows and ${width} keys`, () => {
      const batch = rows(size, width);
      const accumulator = createFingerprintBatchAccumulator({
        expectedRows: size.toString(),
        keyWidth: width,
      });
      for (let offset = 0; offset < size; offset += 512) {
        accumulator.consume(batch.slice(offset, offset + 512), window);
      }
      assert.deepEqual(accumulator.finish(), expected(batch));
      assert.throws(() => accumulator.finish(), /PROCESSOR_FINISHED/u);
      assert.throws(() => accumulator.consume([], window), /PROCESSOR_FINISHED/u);
    });
  }
}

for (const [label, corrupt] of [
  [
    "duplicate identity",
    (batch) => {
      batch[1].cursor_key = [...batch[0].cursor_key];
    },
  ],
  [
    "late malformed hash",
    (batch) => {
      batch[1].row_hash = "x".repeat(64);
    },
  ],
  [
    "wrong key width",
    (batch) => {
      batch[1].cursor_key.push("extra");
    },
  ],
  [
    "backward tuple",
    (batch) => {
      batch[1].tuple_id = batch[0].tuple_id;
    },
  ],
  [
    "outside window",
    (batch) => {
      batch[1].tuple_id = "(32,1)";
    },
  ],
  [
    "oversized offset",
    (batch) => {
      batch[1].tuple_id = "(0,65536)";
    },
  ],
  [
    "oversized key",
    (batch) => {
      batch[1].cursor_key[0] = "x".repeat(1025);
    },
  ],
  [
    "unexpected field",
    (batch) => {
      batch[1].secret = "must-not-be-published";
    },
  ],
]) {
  test(`fingerprint rejects ${label} before changing any private digest or tuple state`, () => {
    const accumulator = createFingerprintBatchAccumulator({ expectedRows: "2", keyWidth: 1 });
    const bad = rows(2);
    corrupt(bad);
    assert.throws(() => accumulator.consume(bad, window));
    accumulator.consume(rows(2), window);
    assert.deepEqual(accumulator.finish(), expected(rows(2)));
  });
}

test("fingerprint length framing distinguishes composite keys containing delimiters and Unicode", () => {
  const batch = rows(2, 2);
  batch[0].cursor_key = ["1:x", "🧪:2:y"];
  batch[1].cursor_key = ["1:x:🧪", "2:y"];
  const accumulator = createFingerprintBatchAccumulator({ expectedRows: "2", keyWidth: 2 });
  accumulator.consume(batch, window);
  assert.deepEqual(accumulator.finish(), expected(batch));
});

test("fingerprint detects backward tuples across batches without committing the rejected batch", () => {
  const batch = rows(2);
  const accumulator = createFingerprintBatchAccumulator({ expectedRows: "2", keyWidth: 1 });
  accumulator.consume(batch.slice(0, 1), window);
  assert.throws(() => accumulator.consume(batch.slice(0, 1), window), /TUPLE_NOT_FORWARD/u);
  accumulator.consume(batch.slice(1), window);
  assert.deepEqual(accumulator.finish(), expected(batch));
});

test("fingerprint underflow, overflow and batch bounds do not manufacture a valid digest", () => {
  const accumulator = createFingerprintBatchAccumulator({ expectedRows: "2", keyWidth: 1 });
  assert.throws(() => accumulator.finish(), /SHORT_SCAN/u);
  assert.throws(() => accumulator.consume(rows(513), window));
  assert.throws(() => accumulator.consume(rows(3), window), /ROW_COUNT_CHANGED/u);
  accumulator.consume(rows(2), window);
  assert.deepEqual(accumulator.finish(), expected(rows(2)));
});
