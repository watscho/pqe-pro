import assert from "node:assert/strict";
import test from "node:test";
import { readSharedOperationFlags } from "../pro/control-v6-operation-flags.ts";

const id = (index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

function fixture(count = 33) {
  const ids = Array.from({ length: count }, (_, index) => id(index + 1));
  const records = new Map(ids.map((generation, index) => [generation, index + 1]));
  const flags = new Map();
  const idResponses = [];
  const flagResponses = [];
  const queries = [];
  const scope = {
    generationCount: ids.length,
    operationCount: [...records.values()].reduce((sum, value) => sum + value, 0),
  };
  const client = {
    async query(request) {
      const { text, values } = request;
      assert.match(text, /^SELECT /u);
      queries.push(request);

      if (text.startsWith("SELECT id::text AS generation_id")) {
        return {
          rows:
            idResponses.shift() ??
            ids
              .filter((generation) => generation !== values[0])
              .filter((generation) => values[1] === null || generation > values[1])
              .slice(0, 64)
              .map((generation_id) => ({ generation_id })),
        };
      }

      assert.match(text, /generation=ANY\(\$2::uuid\[\]\)/u);
      assert.match(text, /count\(\*\)::integer AS operation_count/u);
      assert.match(text, /GROUP BY generation ORDER BY generation LIMIT 2/u);
      assert.ok(Array.isArray(values[1]) && values[1].length <= 1);
      const partition = values[1];
      const rows = partition.flatMap((generation) => flags.get(generation) ?? []);
      const operations = partition.reduce((sum, generation) => sum + records.get(generation), 0);

      return {
        rows: flagResponses.shift() ?? [{ count: rows.length, flags: rows, operations }],
      };
    },
  };

  return { client, scope, ids, records, flags, idResponses, flagResponses, queries };
}

test("bounded operation partitions cover every ID and preserve sparse counters", async () => {
  const value = fixture(65);
  const first = { generation: value.ids[0], unsettled: 0, unknown: 3 };
  const last = { generation: value.ids.at(-1), unsettled: 2, unknown: 1 };
  value.flags.set(first.generation, [first]);
  value.flags.set(last.generation, [last]);

  const actual = await readSharedOperationFlags(value.client, value.scope);
  assert.deepEqual([...actual.flags.values()], [first, last]);
  assert.deepEqual(actual.generationIds, value.ids);
  assert.equal(Object.isFrozen(actual.generationIds), true);
  const ids = value.queries.filter((query) => query.text.startsWith("SELECT id::text"));
  const partitions = value.queries.filter((query) => query.text.includes("operation_count"));
  assert.equal(ids.length, 2);
  assert.equal(partitions.length, 65);
  assert.deepEqual(
    partitions.flatMap((query) => query.values[1]),
    value.ids,
  );
  assert.ok(partitions.every((query) => query.values[1].length <= 1));
});

test("current-generation exclusion is identical for independent counts, IDs and operations", async () => {
  const value = fixture();
  const excluded = value.ids[16];
  value.scope.currentGeneration = excluded;
  value.scope.generationCount -= 1;
  value.scope.operationCount -= value.records.get(excluded);

  assert.equal((await readSharedOperationFlags(value.client, value.scope)).flags.size, 0);
  assert.ok(value.queries.every((query) => query.values[0] === excluded));
  const partitions = value.queries.filter((query) => query.text.includes("operation_count"));
  assert.equal(partitions.flatMap((query) => query.values[1]).includes(excluded), false);
});

test("empty history performs no operation query and still rejects unmatched operation count", async () => {
  const empty = fixture(0);
  assert.equal((await readSharedOperationFlags(empty.client, empty.scope)).flags.size, 0);
  assert.equal(empty.queries.length, 1);

  const orphan = fixture(0);
  orphan.scope.operationCount = 1;
  await assert.rejects(
    readSharedOperationFlags(orphan.client, orphan.scope),
    /CONTROL_V6_HISTORY_OPERATION_COUNT_CHANGED/u,
  );
  assert.equal(orphan.queries.length, 1);
});

for (const [name, change] of [
  ["missing", (scope) => delete scope.operationCount],
  ["coerced", (scope) => (scope.operationCount = "1")],
  ["negative", (scope) => (scope.operationCount = -1)],
  ["overflow", (scope) => (scope.operationCount = 20000001)],
  ["extra scope field", (scope) => (scope.extra = true)],
]) {
  test(`independent operation count rejects ${name} before reading`, async () => {
    const value = fixture();
    change(value.scope);

    await assert.rejects(readSharedOperationFlags(value.client, value.scope));
    assert.equal(value.queries.length, 0);
  });
}

for (const [name, rows] of [
  ["duplicate", [{ generation_id: id(1) }, { generation_id: id(1) }]],
  ["reversed", [{ generation_id: id(2) }, { generation_id: id(1) }]],
  ["invalid ID", [{ generation_id: "untrusted" }]],
  ["extra fields", [{ generation_id: id(1), extra: true }]],
  ["truncated census", [{ generation_id: id(1) }]],
]) {
  test(`generation census rejects ${name} before operation materialization`, async () => {
    const value = fixture();
    value.idResponses.push(rows);

    await assert.rejects(readSharedOperationFlags(value.client, value.scope));
    assert.equal(value.queries.length, 1);
  });
}

test("non-forward later ID pages fail before any operation partition", async () => {
  const value = fixture(65);
  value.idResponses.push(value.ids.slice(0, 64).map((generation_id) => ({ generation_id })));
  value.idResponses.push([{ generation_id: value.ids[0] }]);

  await assert.rejects(
    readSharedOperationFlags(value.client, value.scope),
    /CONTROL_V6_HISTORY_CURSOR_NOT_FORWARD/u,
  );
  assert.equal(value.queries.length, 2);
});

for (const [name, operations] of [
  ["missing", undefined],
  ["coerced", "1"],
  ["negative", -1],
  ["overflow", 20000001],
]) {
  test(`operation partition rejects ${name} cardinality`, async () => {
    const value = fixture(1);
    value.flagResponses.push([{ count: 0, flags: [], operations }]);

    await assert.rejects(readSharedOperationFlags(value.client, value.scope));
  });
}

test("partition totals detect both omitted orphan rows and excess counted operations", async () => {
  for (const delta of [-1, 1]) {
    const value = fixture();
    value.scope.operationCount += delta;

    await assert.rejects(
      readSharedOperationFlags(value.client, value.scope),
      /CONTROL_V6_HISTORY_OPERATION_COUNT_CHANGED/u,
    );
  }
});

test("a flag for another valid partition fails before a Map can be returned", async () => {
  const value = fixture();
  value.flagResponses.push([
    {
      count: 1,
      flags: [{ generation: value.ids.at(-1), unsettled: 0, unknown: 1 }],
      operations: 1,
    },
  ]);

  await assert.rejects(
    readSharedOperationFlags(value.client, value.scope),
    /CONTROL_V6_HISTORY_UNMATCHED_OPERATION_FLAGS/u,
  );
  assert.equal(value.queries.length, 2);
});

test("duplicate flags remain visible before Map construction", async () => {
  const value = fixture(1);
  const flag = { generation: value.ids[0], unsettled: 0, unknown: 1 };
  value.flagResponses.push([{ count: 2, flags: [flag, flag], operations: 1 }]);

  await assert.rejects(
    readSharedOperationFlags(value.client, value.scope),
    /CONTROL_V6_HISTORY_DUPLICATE_OPERATION_FLAGS/u,
  );
});

test("a corrupt later partition rejects the whole result after earlier valid flags", async () => {
  const value = fixture(17);
  const first = { generation: value.ids[0], unsettled: 0, unknown: 1 };
  value.flagResponses.push([{ count: 1, flags: [first], operations: 1 }]);
  value.flagResponses.push([{ count: 1, flags: [], operations: 2 }]);

  await assert.rejects(
    readSharedOperationFlags(value.client, value.scope),
    /CONTROL_V6_HISTORY_OPERATION_FLAGS_COUNT/u,
  );
  assert.equal(value.queries.length, 3);
});
