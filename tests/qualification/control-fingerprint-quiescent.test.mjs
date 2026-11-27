import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ZodError } from "zod";
import { fingerprintOwnedRows } from "../pro/control-v6-row-fingerprint.mjs";
import { submitFingerprintQuery } from "./fingerprint-protocol-fixture.mjs";

const ownedGeneration = "11111111-1111-4111-8111-111111111111";
const foreignGeneration = "33333333-3333-4333-8333-333333333333";
const ownedCommand = "22222222-2222-4222-8222-222222222222";
const foreignCommand = "44444444-4444-4444-8444-444444444444";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const originalSettings = Object.freeze({
  sequential_scan: "on",
  tid_scan: "off",
  index_scan: "on",
  index_only_scan: "on",
  bitmap_scan: "on",
  parallel_workers: "2",
  synchronized_scan: "on",
});

/** Native coverage owns record_send qualification; these hashes retain actual row/xmin changes. */
function record(block, offset, changes = {}) {
  const data = {
    id: `item-${block}-${offset}`,
    xmin: "701",
    payload: { title: "Unicode 🧭", amount: "9007199254740993", note: null },
    generation: foreignGeneration,
    commandId: foreignCommand,
    scopeGeneration: foreignGeneration,
    outcomeGeneration: null,
    outcomeId: null,
    version: "pro-control-operation-functions-v6",
    ...changes,
  };
  const tuple = `(${block},${offset})`;

  return {
    block,
    data,
    wire: {
      row_hash: hash(JSON.stringify([data.xmin, tuple, data])),
      cursor_key: [data.id],
      tuple_id: tuple,
    },
  };
}

function fixture(records = [], blocks = 0) {
  const state = {
    records,
    heap: {
      relation_oid: "16384",
      filenode: "32768",
      main_bytes: (BigInt(blocks) * 8192n).toString(),
      block_size: 8192,
      relation_kind: "r",
      access_method: "heap",
      has_descendants: false,
    },
    heapReads: 0,
    heapResult: undefined,
    counts: undefined,
    countReads: 0,
    queries: [],
    guards: [],
    declarations: [],
    countDeclarations: [],
    countFetches: [],
    countCursorRows: [],
    countPageIndex: 0,
    countCursorOpen: false,
    countPhase: blocks > 0 ? "initial" : "scan",
    countRange: undefined,
    countResult: undefined,
    countBatchResult: undefined,
    countStartupResult: undefined,
    countRollbackResult: undefined,
    countThrowOn: undefined,
    fetches: [],
    pages: new Map(),
    transactionOpen: false,
    cursorOpen: false,
    settings: { ...originalSettings },
    windowRange: undefined,
    cursorRows: [],
    pageIndex: 0,
    throwOn: undefined,
    guardHook: undefined,
    startupResult: undefined,
    rollbackResult: undefined,
    redundantRollbacks: 0,
    rollbackSinceBegin: false,
  };

  function selected(text, values) {
    return state.records.filter((entry) => {
      const data = entry.data;
      if (text.includes('t."id"<>$1::uuid') && data.id === values[0]) {
        return false;
      }
      if (text.includes('t."generation"<>$1::uuid') && data.generation === values[0]) {
        return false;
      }
      if (
        text.includes("scope_generation IS DISTINCT FROM $1::uuid") &&
        [data.scopeGeneration, data.outcomeGeneration, data.outcomeId].includes(values[0])
      ) {
        return false;
      }
      if (text.includes("t.command_id<>ALL(")) {
        const commands = values.find((value) => Array.isArray(value));
        assert.ok(commands);
        if (commands.includes(data.commandId)) {
          return false;
        }
      }
      if (text.includes('t."version"<>$1::text') && data.version === values[0]) {
        return false;
      }

      return true;
    });
  }

  const client = {
    pipeline: false,
    async query(request) {
      if (typeof request.submit === "function") {
        await submitFingerprintQuery(request, (command) => client.query(command));
        return;
      }

      const text = typeof request === "string" ? request : request.text;
      const values = typeof request === "string" ? [] : request.values;
      state.queries.push({ text, values });
      if (text.startsWith("BEGIN READ ONLY")) {
        state.rollbackSinceBegin = false;
      }
      const countOperation = state.countPhase === "initial" || state.countPhase === "final";
      if (countOperation) {
        state.countThrowOn?.(text);
      } else {
        state.throwOn?.(text);
      }

      if (text.startsWith('FETCH FORWARD 1 FROM "pqe_count_') && text.includes(";")) {
        const statements = text.split(";").map((value) => value.trim());
        assert.ok(statements.length >= 2 && statements.length <= 33);
        const results = [];
        for (const statement of statements) {
          assert.match(statement, /^FETCH FORWARD 1 FROM "pqe_count_[a-f0-9]+"$/u);
          results.push(await client.query({ text: statement, values: [] }));
        }
        return state.countBatchResult ? state.countBatchResult(results) : results;
      }

      if (text.startsWith("BEGIN READ ONLY;")) {
        assert.equal(state.transactionOpen, false);
        assert.deepEqual(values, []);
        state.transactionOpen = true;
        if (countOperation) {
          state.countThrowOn?.("SELECT set_config(");
        } else {
          state.throwOn?.("SELECT set_config(");
        }
        state.settings = {
          sequential_scan: "off",
          tid_scan: "on",
          index_scan: "off",
          index_only_scan: "off",
          bitmap_scan: "off",
          parallel_workers: "0",
          synchronized_scan: "off",
        };
        const results = [
          { command: "BEGIN", rowCount: null, rows: [] },
          { command: "SELECT", rowCount: 1, rows: [{ ...state.settings }] },
        ];

        const transform = countOperation ? state.countStartupResult : state.startupResult;
        return transform ? transform(results) : results;
      }

      if (text === "BEGIN READ ONLY") {
        assert.equal(state.transactionOpen, false);
        state.transactionOpen = true;

        return { rows: [] };
      }
      if (text === "ROLLBACK") {
        if (state.rollbackSinceBegin) {
          state.redundantRollbacks += 1;
        }
        state.rollbackSinceBegin = true;
        state.transactionOpen = false;
        state.cursorOpen = false;
        state.settings = { ...originalSettings };
        if (state.countCursorOpen) {
          state.countCursorOpen = false;
          if (state.countRange.end === blocks) {
            state.countPhase = state.countPhase === "initial" ? "scan" : "done";
          }
        } else if (state.declarations.length === Math.ceil(blocks / 32)) {
          state.countPhase = "final";
        }

        const result = { command: "ROLLBACK", rowCount: null, rows: [] };

        const transform = countOperation ? state.countRollbackResult : state.rollbackResult;
        return transform ? transform(result) : result;
      }
      if (text.includes("set_config(")) {
        assert.equal(state.transactionOpen, true);
        const settings = {
          sequential_scan: "on",
          index_scan: "off",
          index_only_scan: "off",
          bitmap_scan: "off",
          parallel_workers: "0",
          synchronized_scan: "off",
        };
        if (text.includes("AS tid_scan")) {
          settings.sequential_scan = "off";
          settings.tid_scan = "on";
        }

        state.settings = { ...state.settings, ...settings };

        return { rows: [{ ...settings }] };
      }
      if (text.includes("pg_catalog.pg_relation_filenode")) {
        assert.equal(state.transactionOpen, false);
        state.heapReads += 1;
        const rows = state.heapResult?.(state.heapReads) ?? [{ ...state.heap }];

        return { rows };
      }
      if (text.includes("FROM pg_index")) {
        return { rows: [{ name: "id" }] };
      }
      if (text.startsWith('DECLARE "pqe_count_')) {
        assert.equal(state.transactionOpen, true);
        assert.equal(state.cursorOpen, false);
        const start = Number(values.at(-2));
        const end = Number(values.at(-1));
        assert.ok(start >= 0 && start % 1024 === 0);
        assert.equal(end, Math.min(start + 1024, blocks));
        assert.ok(end > start && end - start <= 1024);
        assert.match(text, /generate_series\(\$[0-9]+::bigint,\$[0-9]+::bigint-1,32\)/u);
        assert.match(text, /FROM ONLY /u);
        if (start === 0) {
          state.countReads += 1;
        }
        const override = state.counts?.[state.countReads - 1];
        state.countCursorRows = [];
        for (let block = start; block < end; block += 32) {
          const matching = selected(text, values);
          const actual = matching.filter(
            (entry) => entry.block >= block && entry.block < Math.min(block + 32, end),
          ).length;
          const difference = override === undefined ? 0 : Number(override) - matching.length;
          const priorRows = matching.filter((entry) => entry.block < block).length;
          const reduction =
            difference < 0 ? Math.min(actual, Math.max(0, -difference - priorRows)) : 0;
          const amount = String(
            actual - reduction + (block === 0 && difference > 0 ? difference : 0),
          );
          state.countCursorRows.push({ start_block: String(block), rows: amount });
        }
        assert.ok(state.countCursorRows.length <= 32);
        state.countRange = { start, end };
        state.countCursorOpen = true;
        state.cursorOpen = true;
        state.countPageIndex = 0;
        state.countDeclarations.push({ text, values, range: state.countRange });
        return { command: "DECLARE", rowCount: null, rows: [] };
      }
      if (text.startsWith('FETCH FORWARD 1 FROM "pqe_count_')) {
        assert.equal(state.countCursorOpen, true);
        assert.deepEqual(values, []);
        const index = state.countPageIndex;
        state.countPageIndex += 1;
        const rows = state.countCursorRows.slice(index, index + 1);
        const response = { command: "FETCH", rowCount: rows.length, rows };
        state.countFetches.push({
          text,
          range: state.countRange,
          index,
          returnedRows: rows.length,
        });
        return state.countResult ? state.countResult(response, index) : response;
      }
      if (text.includes("count(*)")) {
        assert.equal(state.transactionOpen, false);
        const rows = state.counts?.[state.countReads] ?? selected(text, values).length.toString();
        state.countReads += 1;
        state.countPhase = "scan";

        return { rows: [{ rows }] };
      }
      if (text.startsWith("DECLARE ")) {
        assert.equal(state.transactionOpen, true);
        assert.equal(state.cursorOpen, false);
        let windowRange;
        if (text.includes("t.ctid >= ")) {
          const lower = /^\(([0-9]+),0\)$/u.exec(values.at(-2));
          const upper = /^\(([0-9]+),0\)$/u.exec(values.at(-1));
          assert.ok(lower);
          assert.ok(upper);
          const start = Number(lower[1]);
          const end = Number(upper[1]);

          assert.equal(start % 32, 0);
          assert.equal(end, Math.min(start + 32, blocks));
          assert.ok(end > start && end - start <= 32);

          windowRange = { start, end };
        }

        state.windowRange = windowRange;
        state.cursorRows = selected(text, values)
          .filter(
            (entry) =>
              windowRange === undefined ||
              (entry.block >= windowRange.start && entry.block < windowRange.end),
          )
          .map((entry) => entry.wire);
        state.cursorOpen = true;
        state.pageIndex = 0;
        state.declarations.push({ range: windowRange, text, values });

        return { rows: [] };
      }
      if (text.startsWith("FETCH ")) {
        assert.match(text, /^FETCH FORWARD 512 FROM "pqe_fp_[a-f0-9]+"$/u);
        assert.deepEqual(values, []);
        assert.equal(state.cursorOpen, true);
        const pages = state.pages.get(state.windowRange?.start);
        const pageIndex = state.pageIndex;
        state.pageIndex += 1;
        const rows = pages
          ? (pages[pageIndex] ?? [])
          : state.cursorRows.slice(pageIndex * 512, (pageIndex + 1) * 512);

        state.fetches.push({
          range: state.windowRange,
          pageIndex,
          text,
          returnedRows: rows.length,
          guardChecks: state.guards.length,
        });

        return { rows };
      }
      if (text.startsWith("CLOSE ")) {
        assert.equal(state.cursorOpen, true);
        state.cursorOpen = false;

        return { rows: [] };
      }

      throw new Error("UNEXPECTED_QUIESCENT_FINGERPRINT_QUERY");
    },
  };
  async function guard() {
    assert.equal(state.transactionOpen, false, "QUIESCENCE_GUARD_INSIDE_TRANSACTION");
    assert.equal(state.cursorOpen, false, "QUIESCENCE_GUARD_BEFORE_CURSOR_CLEANUP");
    assert.deepEqual(state.settings, originalSettings, "QUIESCENCE_GUARD_WITH_SCAN_SETTINGS");
    state.guards.push({
      queryCount: state.queries.length,
      previousQuery: state.queries.at(-1)?.text,
      settings: { ...state.settings },
    });
    await state.guardHook?.(state.guards.length);
  }

  return { client, state, guard };
}

function scan(value, relation = "catalog.products", exclusions = {}) {
  return fingerprintOwnedRows(value.client, relation, exclusions, value.guard, "quiescent");
}

function assertRestored(value, transactions) {
  assert.equal(value.state.transactionOpen, false);
  assert.equal(value.state.cursorOpen, false);
  assert.deepEqual(value.state.settings, originalSettings);
  assert.equal(
    value.state.queries.filter((query) => query.text.startsWith("BEGIN READ ONLY")).length,
    transactions + value.state.countDeclarations.length,
  );
  assert.equal(
    value.state.queries.filter((query) => query.text === "ROLLBACK").length,
    transactions + value.state.countDeclarations.length + value.state.redundantRollbacks,
  );
  assert.ok(value.state.redundantRollbacks <= 1);
  assert.equal(
    value.state.queries.some((query) => query.text.startsWith("CLOSE ")),
    false,
  );
}

test("quiescent fingerprint equals the complete snapshot stream across blocks 31/32/63/64 and a clipped tail", async () => {
  const records = [record(0, 1), record(31, 3), record(32, 8), record(63, 1), record(64, 1)];
  const snapshot = fixture(records, 65);
  const quiescent = fixture(records, 65);
  const expected = {
    rows: "5",
    digest: hash(records.map((entry) => entry.wire.row_hash).join("")),
    rowOrder: "heap_tuple_binary_xmin_v3",
  };

  assert.deepEqual(await fingerprintOwnedRows(snapshot.client, "catalog.products"), expected);
  assert.deepEqual(await scan(quiescent), expected);
  assert.deepEqual(
    quiescent.state.declarations.map((declaration) => declaration.range),
    [
      { start: 0, end: 32 },
      { start: 32, end: 64 },
      { start: 64, end: 65 },
    ],
  );
  assert.equal(quiescent.state.countReads, 2);
  assertRestored(quiescent, 3);

  for (const declaration of quiescent.state.declarations) {
    assert.match(declaration.text, /FROM ONLY "catalog"\."products" t/u);
    assert.match(declaration.text, /t\.ctid >= \$1::tid AND t\.ctid < \$2::tid/u);
    assert.match(
      declaration.text,
      /sha256\(pg_catalog\.record_send\(ROW\(t\.xmin,t\.ctid,t\)\)\)/u,
    );
    assert.deepEqual(declaration.values, [
      `(${declaration.range.start},0)`,
      `(${declaration.range.end},0)`,
    ]);
  }
  for (const query of quiescent.state.queries.filter((query) =>
    query.text.includes("pg_catalog.pg_relation_filenode"),
  )) {
    assert.match(query.text, /c\.oid::text AS relation_oid/u);
    assert.match(query.text, /pg_catalog\.pg_relation_size\(c\.oid,'main'\)/u);
    assert.match(query.text, /current_setting\('block_size'\)/u);
    assert.match(query.text, /pg_catalog\.pg_inherits i WHERE i\.inhparent=c\.oid/u);
    assert.match(query.text, /pg_catalog\.pg_am a ON a\.oid=c\.relam/u);
  }
  assert.ok(quiescent.state.fetches.every((fetch) => fetch.text.startsWith("FETCH FORWARD 512 ")));
  assert.ok(
    quiescent.state.queries.every(
      (query) =>
        !/WITH HOLD|EXPORT_SNAPSHOT|transaction_timeout|statement_timeout|query_timeout|COMMIT/u.test(
          query.text,
        ),
    ),
  );
});

test("quiescent fingerprint continues beyond a completely empty first 32-block window", async () => {
  const records = [record(32, 1), record(63, 1), record(64, 1)];
  const value = fixture(records, 65);
  const snapshot = fixture(records, 65);

  assert.deepEqual(
    await scan(value),
    await fingerprintOwnedRows(snapshot.client, "catalog.products"),
  );
  assert.deepEqual(
    value.state.declarations.map((declaration) => declaration.range),
    [
      { start: 0, end: 32 },
      { start: 32, end: 64 },
      { start: 64, end: 65 },
    ],
  );
  assert.deepEqual(
    value.state.fetches
      .filter((fetch) => fetch.range.start === 0)
      .map((fetch) => fetch.returnedRows),
    [0],
  );
  assert.equal(value.state.countReads, 2);
  assertRestored(value, 3);
});

test("quiescent one-window cursor drains multiple FETCH512 pages before restoring settings or calling guards", async () => {
  const records = Array.from({ length: 600 }, (_value, index) =>
    record(Math.floor(index / 20), (index % 20) + 1),
  );
  records.push(record(32, 1));

  const value = fixture(records, 33);
  const snapshot = fixture(records, 33);

  assert.deepEqual(
    await scan(value),
    await fingerprintOwnedRows(snapshot.client, "catalog.products"),
  );
  assert.deepEqual(
    value.state.fetches
      .filter((fetch) => fetch.range.start === 0)
      .map((fetch) => fetch.returnedRows),
    [512, 88, 0],
  );
  assert.ok(
    value.state.fetches
      .filter((fetch) => fetch.range.start === 0)
      .every((fetch) => fetch.guardChecks === 1),
  );
  assert.deepEqual(
    value.state.declarations.map((declaration) => declaration.range),
    [
      { start: 0, end: 32 },
      { start: 32, end: 33 },
    ],
  );
  assert.equal(value.state.guards.length, 4);
  assertRestored(value, 2);
});

for (const [name, changes] of [
  ["xmin", { xmin: "702" }],
  ["column", { payload: { title: "Changed", amount: "9007199254740993", note: null } }],
]) {
  test(`quiescent complete digest remains sensitive to a ${name} change`, async () => {
    const original = await scan(fixture([record(0, 1), record(64, 1)], 65));
    const changed = fixture([record(0, 1), record(64, 1, changes)], 65);
    const changedSnapshot = fixture(changed.state.records, 65);
    const result = await scan(changed);

    assert.notEqual(result.digest, original.digest);
    assert.deepEqual(
      result,
      await fingerprintOwnedRows(changedSnapshot.client, "catalog.products"),
    );
  });
}

for (const [blocks, ranges] of [
  [0, []],
  [3, [{ start: 0, end: 3 }]],
  [32, [{ start: 0, end: 32 }]],
  [
    33,
    [
      { start: 0, end: 32 },
      { start: 32, end: 33 },
    ],
  ],
  [
    64,
    [
      { start: 0, end: 32 },
      { start: 32, end: 64 },
    ],
  ],
  [
    65,
    [
      { start: 0, end: 32 },
      { start: 32, end: 64 },
      { start: 64, end: 65 },
    ],
  ],
]) {
  test(`quiescent fingerprint completes an empty heap with ${blocks} physical blocks`, async () => {
    const value = fixture([], blocks);

    assert.deepEqual(await scan(value), {
      rows: "0",
      digest: hash(""),
      rowOrder: "heap_tuple_binary_xmin_v3",
    });
    assert.deepEqual(
      value.state.declarations.map((declaration) => declaration.range),
      ranges,
    );
    assert.equal(value.state.countReads, 2);
    assertRestored(value, ranges.length);
  });
}

test("quiescent guards run initially, between restored windows and after final full validation", async () => {
  const value = fixture([record(0, 1), record(64, 1)], 65);

  await scan(value);

  assert.equal(value.state.guards.length, 5);
  assert.equal(value.state.guards[0].queryCount, 0);
  for (const boundary of value.state.guards.slice(1, -1)) {
    assert.equal(boundary.previousQuery, "ROLLBACK");
    assert.deepEqual(boundary.settings, originalSettings);
  }
  assert.match(value.state.guards.at(-1).previousQuery, /pg_catalog\.pg_relation_filenode/u);
  assert.equal(value.state.countReads, 2);
  assertRestored(value, 3);
});

test("all-excluded rows still visit every fixed physical window and return the complete empty digest", async () => {
  const records = [
    record(0, 1, { generation: ownedGeneration }),
    record(64, 1, { generation: ownedGeneration }),
  ];
  const value = fixture(records, 65);
  const exclusions = { excludeGeneration: ownedGeneration };
  const result = await scan(value, "pqe_control.operations", exclusions);
  const snapshot = await fingerprintOwnedRows(
    fixture(records, 65).client,
    "pqe_control.operations",
    exclusions,
  );

  assert.deepEqual(result, snapshot);
  assert.equal(result.digest, hash(""));
  assert.deepEqual(
    value.state.declarations.map((declaration) => declaration.range),
    [
      { start: 0, end: 32 },
      { start: 32, end: 64 },
      { start: 64, end: 65 },
    ],
  );
  for (const declaration of value.state.declarations) {
    assert.match(declaration.text, /t\."generation"<>\$1::uuid/u);
    assert.match(declaration.text, /t\.ctid >= \$2::tid AND t\.ctid < \$3::tid/u);
    assert.equal(declaration.values[0], ownedGeneration);
  }
});

test("quiescent outcome exclusions retain foreign NULL scope and exclude every exact owned representation", async () => {
  const retained = record(0, 1, { scopeGeneration: null });
  const foreign = record(64, 2);
  const records = [
    retained,
    record(31, 2, { scopeGeneration: ownedGeneration }),
    record(32, 1, { outcomeGeneration: ownedGeneration }),
    record(33, 2, { outcomeId: ownedGeneration }),
    record(63, 1, { commandId: ownedCommand }),
    foreign,
  ];
  const value = fixture(records, 65);
  const exclusions = { excludeGeneration: ownedGeneration, excludeCommands: [ownedCommand] };
  const result = await scan(value, "pqe_control.outcomes", exclusions);

  assert.deepEqual(
    result,
    await fingerprintOwnedRows(fixture(records, 65).client, "pqe_control.outcomes", exclusions),
  );
  assert.equal(result.rows, "2");
  assert.equal(result.digest, hash(retained.wire.row_hash + foreign.wire.row_hash));
  for (const query of value.state.queries.filter(
    (query) => query.text.includes("count(*)") || query.text.startsWith("DECLARE "),
  )) {
    assert.match(query.text, /scope_generation IS DISTINCT FROM \$1::uuid/u);
    assert.match(query.text, /outcome->>'generation' IS DISTINCT FROM \$1::text/u);
    assert.match(query.text, /outcome->>'id' IS DISTINCT FROM \$1::text/u);
    assert.match(query.text, /t\.command_id<>ALL\(\$2::uuid\[\]\)/u);
    assert.deepEqual(query.values.slice(0, 2), [ownedGeneration, [ownedCommand]]);
  }
  assert.ok(
    value.state.declarations.every((declaration) =>
      declaration.text.includes("t.ctid >= $3::tid AND t.ctid < $4::tid"),
    ),
  );
});

for (const [relation, version] of [
  ["pqe_control.operation_function_installations", "pro-control-operation-functions-v7"],
  ["pqe_control.outcome_lookup_installations", "pro-control-outcome-lookup-v2"],
]) {
  test(`quiescent ${relation} excludes only its exact additive version in every window and count`, async () => {
    const previousVersion =
      relation === "pqe_control.operation_function_installations"
        ? "pro-control-operation-functions-v6"
        : "pro-control-outcome-lookup-v1";
    const records = [record(0, 1, { version }), record(64, 1, { version: previousVersion })];
    const value = fixture(records, 65);
    const exclusions = { excludeInstallationVersion: version };
    const result = await scan(value, relation, exclusions);

    assert.deepEqual(
      result,
      await fingerprintOwnedRows(fixture(records, 65).client, relation, exclusions),
    );
    assert.equal(result.rows, "1");
    for (const query of value.state.queries.filter(
      (query) => query.text.includes("count(*)") || query.text.startsWith("DECLARE "),
    )) {
      assert.match(query.text, /t\."version"<>\$1::text/u);
      assert.equal(query.values[0], version);
    }
    assert.equal(value.state.declarations.length, 3);
  });
}

for (const callback of [undefined, null, true, {}]) {
  test(`quiescent fingerprint requires a function before any SQL: ${JSON.stringify(callback)}`, async () => {
    const value = fixture([record(0, 1)], 1);

    await assert.rejects(
      fingerprintOwnedRows(value.client, "catalog.products", {}, callback, "quiescent"),
      /CONTROL_V6_FINGERPRINT_QUIESCENCE_CALLBACK_REQUIRED/u,
    );
    assert.equal(value.state.queries.length, 0);
  });
}

for (const boundary of [1, 2, 4]) {
  test(`lost quiescence at guard boundary ${boundary} returns no digest or later window`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    const failure = new Error("QUIESCENCE_LOST");
    value.state.guardHook = async (current) => {
      if (current === boundary) {
        throw failure;
      }
    };

    await assert.rejects(scan(value), (error) => error === failure);

    let windows = 2;
    if (boundary === 1) {
      windows = 0;
    } else if (boundary === 2) {
      windows = 1;
    }

    assertRestored(value, windows);
    assert.equal(value.state.guards.length, boundary);
    assert.equal(value.state.declarations.length, windows);
    if (boundary === 1) {
      assert.equal(value.state.queries.length, 0);
    }
    if (boundary === 2) {
      assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
      assert.equal(value.state.countReads, 1);
    }
    if (boundary === 4) {
      assert.equal(value.state.countReads, 2);
    }
  });
}

const heapChanges = [
  ["relation OID", { relation_oid: "16385" }],
  ["heap filenode", { filenode: "32769" }],
  ["heap growth", { main_bytes: (65n * 8192n).toString() }],
  ["heap shrink", { main_bytes: (63n * 8192n).toString() }],
  ["block layout", { block_size: 16384 }],
  ["non-heap relation", { relation_kind: "p" }],
  ["non-heap access method", { access_method: "btree" }],
  ["new descendant", { has_descendants: true }],
  ["OID overflow", { relation_oid: "4294967296" }],
  ["filenode overflow", { filenode: "4294967296" }],
  ["block overflow", { main_bytes: (4294967296n * 8192n).toString() }],
  ["unaligned extent", { main_bytes: "16385" }],
  ["invalid block layout", { block_size: 8193 }],
  ["unknown metadata", { secret: "must-not-be-accepted" }],
];

for (const [name, change] of heapChanges) {
  test(`quiescent fingerprint fails closed on ${name} between windows`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    value.state.heapResult = (read) => [{ ...value.state.heap, ...(read === 3 ? change : {}) }];

    await assert.rejects(scan(value));

    assertRestored(value, 1);
    assert.equal(value.state.declarations.length, 1);
    assert.equal(value.state.guards.length, 2);
    assert.equal(value.state.countReads, 1);
  });
}

for (const read of [2, 5]) {
  test(`quiescent fingerprint rejects identity drift at metadata read ${read} before publication`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    value.state.heapResult = (current) => [
      { ...value.state.heap, filenode: current === read ? "32769" : "32768" },
    ];

    await assert.rejects(scan(value), /CONTROL_V6_FINGERPRINT_HEAP_IDENTITY_CHANGED/u);
    assertRestored(value, read === 2 ? 0 : 2);
    assert.equal(value.state.heapReads, read);
    assert.equal(value.state.guards.length, read === 2 ? 1 : 3);
  });
}

for (const rows of [[], ["not metadata"], [{ relation_oid: "0" }], [null, null]]) {
  test(`quiescent fingerprint refuses incomplete or ambiguous heap metadata ${JSON.stringify(rows)}`, async () => {
    const value = fixture([record(0, 1)], 1);
    value.state.heapResult = () => rows;

    await assert.rejects(scan(value));
    assertRestored(value, 0);
    assert.equal(value.state.heapReads, 1);
  });
}

test("quiescent fingerprint rejects a changed final complete count after every window settles", async () => {
  const value = fixture([record(0, 1), record(32, 1)], 64);
  value.state.counts = ["2", "3"];

  await assert.rejects(scan(value), /CONTROL_V6_FINGERPRINT_ROW_COUNT_CHANGED/u);
  assertRestored(value, 2);
  assert.equal(value.state.countReads, 2);
  assert.equal(value.state.guards.length, 3);
});

test("quiescent short scan rejects its incomplete window before granting sparse later windows", async () => {
  const value = fixture([record(0, 1)], 65);
  value.state.counts = ["2", "2"];

  await assert.rejects(scan(value), /NATIVE_FINGERPRINT_FETCH_COUNT/u);
  assertRestored(value, 1);
  assert.equal(value.state.countReads, 1);
  assert.deepEqual(
    value.state.declarations.map((declaration) => declaration.range),
    [{ start: 0, end: 32 }],
  );
});

test("quiescent extra rows cannot extend a declared count or start a later window", async () => {
  const value = fixture([record(0, 1), record(32, 1), record(64, 1)], 65);
  value.state.counts = ["1", "1"];

  await assert.rejects(scan(value), /NATIVE_FINGERPRINT_ROW_COUNT/u);
  assertRestored(value, 1);
  assert.equal(value.state.declarations.length, 1);
  assert.equal(value.state.countReads, 1);
});

test("quiescent fingerprint rejects physically impossible window counts before materializing them", async () => {
  const boundary = fixture([record(0, 1)], 1);
  boundary.state.counts = ["20000000", "20000000"];

  await assert.rejects(scan(boundary), /CONTROL_V6_FINGERPRINT_WINDOW_ROW_BOUND/u);
  assertRestored(boundary, 0);

  const overflow = fixture([record(0, 1)], 1);
  overflow.state.counts = ["20000001", "20000001"];

  await assert.rejects(scan(overflow), /CONTROL_V6_FINGERPRINT_WINDOW_ROW_BOUND/u);
  assertRestored(overflow, 0);
  assert.equal(overflow.state.countReads, 1);
});

const validRow = record(0, 1).wire;
const corruptPages = [
  ["malformed hash", [{ ...validRow, row_hash: "corrupt" }]],
  ["unknown secret field", [{ ...validRow, secret: "must-not-be-accepted" }]],
  ["empty key", [{ ...validRow, cursor_key: [] }]],
  ["wrong key width", [{ ...validRow, cursor_key: ["a", "b"] }]],
  ["invalid tuple offset", [{ ...validRow, tuple_id: "(0,0)" }]],
  ["overflowing tuple block", [{ ...validRow, tuple_id: "(4294967296,1)" }]],
  ["overflowing tuple offset", [{ ...validRow, tuple_id: "(0,65536)" }]],
  ["row at the next window boundary", [{ ...validRow, tuple_id: "(32,1)" }]],
  ["duplicate key", [validRow, { ...record(0, 2).wire, cursor_key: validRow.cursor_key }]],
  ["backward tuples", [record(0, 2).wire, validRow]],
  ["oversized page", Array.from({ length: 513 }, (_value, index) => record(0, index + 1).wire)],
];

for (const [name, page] of corruptPages) {
  test(`quiescent corrupt ${name} rejects the entire batch and stops before another window`, async () => {
    const value = fixture([record(0, 1), record(0, 2), record(32, 1)], 64);
    value.state.pages.set(0, [page]);

    await assert.rejects(scan(value));
    assertRestored(value, 1);
    assert.equal(value.state.declarations.length, 1);
    assert.equal(value.state.guards.length, 1);
    assert.equal(value.state.countReads, 1);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}

test("quiescent physical ordering remains global across fetches rather than restarting per page", async () => {
  const records = Array.from({ length: 513 }, (_value, index) =>
    record(Math.floor(index / 20), (index % 20) + 1),
  );
  const value = fixture(records, 64);
  value.state.pages.set(0, [records.slice(0, 512).map((entry) => entry.wire), [record(0, 1).wire]]);

  await assert.rejects(scan(value), /CONTROL_V6_FINGERPRINT_TUPLE_NOT_FORWARD/u);
  assertRestored(value, 1);
  assert.equal(value.state.fetches.length, 3);
  assert.equal(value.state.declarations.length, 1);
});

for (const [name, row] of [
  ["below its lower boundary", record(31, 1).wire],
  ["at its upper boundary", record(64, 1).wire],
]) {
  test(`quiescent later window rejects a tuple ${name} before starting a third window`, async () => {
    const value = fixture([record(0, 1), record(32, 1), record(64, 1)], 65);
    value.state.pages.set(32, [[row]]);

    await assert.rejects(scan(value), /CONTROL_V6_FINGERPRINT_TUPLE_OUTSIDE_WINDOW/u);
    assertRestored(value, 2);
    assert.equal(value.state.declarations.length, 2);
    assert.equal(value.state.guards.length, 2);
    assert.equal(value.state.countReads, 1);
  });
}

for (const phase of ["BEGIN READ ONLY", "SELECT set_config(", "DECLARE ", "FETCH "]) {
  test(`quiescent original ${phase} failure rolls back before any guard or later window`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    const failure = new Error("ORIGINAL_SCAN_FAILURE");
    value.state.throwOn = (text) => {
      if (text.startsWith(phase)) {
        throw failure;
      }
    };

    await assert.rejects(scan(value), (error) => error === failure);
    assertRestored(value, 1);
    assert.equal(value.state.guards.length, 1);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}

test("quiescent failed original in a later window cannot publish an earlier partial digest or start another window", async () => {
  const value = fixture([record(0, 1), record(32, 1), record(64, 1)], 65);
  const failure = new Error("SECOND_WINDOW_FETCH_FAILED");
  value.state.throwOn = (text) => {
    if (text.startsWith("FETCH ") && value.state.windowRange.start === 32) {
      throw failure;
    }
  };

  await assert.rejects(scan(value), (error) => error === failure);

  assertRestored(value, 2);
  assert.equal(value.state.declarations.length, 2);
  assert.equal(value.state.guards.length, 2);
  assert.equal(value.state.countReads, 1);
  assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
});

for (const scanFails of [false, true]) {
  test(`quiescent unconfirmed rollback retains ${scanFails ? "both original and cleanup" : "cleanup"} error and stops all reads`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    const original = new Error("ORIGINAL_FETCH_FAILURE");
    const cleanup = new Error("ROLLBACK_UNCONFIRMED");
    value.state.throwOn = (text) => {
      if (scanFails && text.startsWith("FETCH ")) {
        throw original;
      }
      if (text === "ROLLBACK") {
        throw cleanup;
      }
    };

    await assert.rejects(scan(value), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "CONTROL_V6_FINGERPRINT_CLEANUP_UNCONFIRMED");
      assert.equal(error.cause, cleanup);
      assert.deepEqual(error.errors, scanFails ? [original, cleanup] : [cleanup, cleanup]);

      return true;
    });
    assert.equal(value.state.transactionOpen, true);
    assert.equal(value.state.guards.length, 1);
    assert.equal(value.state.declarations.length, 1);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
    assert.equal(
      value.state.queries.filter((query) => query.text === "ROLLBACK").length,
      (scanFails ? 1 : 2) + value.state.countDeclarations.length,
    );
    assert.equal(value.state.countReads, 1);
  });
}

test("quiescent owns the original pending fetch until settlement and then completes later windows", async () => {
  const value = fixture([record(0, 1), record(32, 1)], 64);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const query = value.client.query;
  let blocked = false;
  value.client.query = async (request) => {
    if (!blocked && request.text.startsWith("FETCH FORWARD 512 ")) {
      blocked = true;
      entered.resolve();
      await release.promise;
    }

    return query(request);
  };
  const pending = scan(value);

  try {
    const boundary = await Promise.race([
      entered.promise.then(() => "entered"),
      pending.then(() => "completed"),
    ]);

    assert.equal(boundary, "entered");
    assert.equal(value.state.transactionOpen, true);
    assert.equal(value.state.cursorOpen, true);
    assert.equal(value.state.declarations.length, 1);
    assert.equal(value.state.guards.length, 1);
    assert.equal(
      value.state.queries.filter((request) => request.text === "ROLLBACK").length,
      value.state.countDeclarations.length,
    );
  } finally {
    release.resolve();
    await pending;
  }

  assertRestored(value, 2);
  assert.equal(value.state.declarations.length, 2);
});

for (const [rows, fetches] of [
  [0, [0]],
  [1, [1, 0]],
  [512, [512, 0]],
  [513, [512, 1, 0]],
]) {
  test(`quiescent FETCH termination preserves exact content for ${rows} rows`, async () => {
    const records = Array.from({ length: rows }, (_value, index) =>
      record(Math.floor(index / 20), (index % 20) + 1),
    );
    const value = fixture(records, 32);

    assert.deepEqual(await scan(value), {
      rows: String(rows),
      digest: hash(records.map((entry) => entry.wire.row_hash).join("")),
      rowOrder: "heap_tuple_binary_xmin_v3",
    });
    assert.deepEqual(
      value.state.fetches.map((fetch) => fetch.returnedRows),
      fetches,
    );
    assertRestored(value, 1);
    assert.equal(value.state.guards.length, 3);
    assert.equal(
      value.state.queries.filter((query) => query.text.includes("set_config(")).length,
      1 + value.state.countDeclarations.length,
    );
  });
}

for (const [name, change, code] of [
  ["single result", () => ({ rows: [] }), "CONTROL_V6_FINGERPRINT_STARTUP_RESULTS"],
  ["missing result", () => [], "CONTROL_V6_FINGERPRINT_STARTUP_RESULT_COUNT"],
  [
    "extra result",
    (values) => [...values, values[1]],
    "CONTROL_V6_FINGERPRINT_STARTUP_RESULT_COUNT",
  ],
  ["reversed results", (values) => values.toReversed(), "CONTROL_V6_FINGERPRINT_BEGIN_ACK"],
  [
    "wrong BEGIN tag",
    (values) => [{ ...values[0], command: "COMMIT" }, values[1]],
    "CONTROL_V6_FINGERPRINT_BEGIN_ACK",
  ],
  [
    "BEGIN data",
    (values) => [{ ...values[0], rows: [{}] }, values[1]],
    "CONTROL_V6_FINGERPRINT_BEGIN_ROWS",
  ],
  [
    "BEGIN count",
    (values) => [{ ...values[0], rowCount: 0 }, values[1]],
    "CONTROL_V6_FINGERPRINT_BEGIN_COUNT",
  ],
  [
    "wrong settings tag",
    (values) => [values[0], { ...values[1], command: "UPDATE" }],
    "CONTROL_V6_FINGERPRINT_SETTINGS_ACK",
  ],
  [
    "settings count",
    (values) => [values[0], { ...values[1], rowCount: 2 }],
    "CONTROL_V6_FINGERPRINT_SETTINGS_COUNT",
  ],
]) {
  test(`quiescent startup batch refuses ${name} before materializing rows`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    value.state.startupResult = change;

    await assert.rejects(
      scan(value),
      (error) => error instanceof Error && error.message.split("\n")[0] === code,
    );
    assertRestored(value, 1);
    assert.equal(value.state.declarations.length, 0);
    assert.equal(value.state.guards.length, 1);
  });
}

for (const [name, rows] of [
  ["missing settings row", () => []],
  ["extra settings row", (value) => [value, value]],
  ["disabled TID scan", (value) => [{ ...value, tid_scan: "off" }]],
  ["unknown settings field", (value) => [{ ...value, untrusted: true }]],
]) {
  test(`quiescent startup rejects ${name} before opening its cursor`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    value.state.startupResult = (results) => [
      results[0],
      { ...results[1], rows: rows(results[1].rows[0]) },
    ];

    await assert.rejects(scan(value), ZodError);
    assertRestored(value, 1);
    assert.equal(value.state.declarations.length, 0);
    assert.equal(value.state.guards.length, 1);
  });
}

for (const [name, change, code] of [
  [
    "wrong command",
    (value) => ({ ...value, command: "COMMIT" }),
    "CONTROL_V6_FINGERPRINT_ROLLBACK_ACK",
  ],
  [
    "unexpected rows",
    (value) => ({ ...value, rows: [{}] }),
    "CONTROL_V6_FINGERPRINT_ROLLBACK_ROWS",
  ],
  [
    "unexpected count",
    (value) => ({ ...value, rowCount: 0 }),
    "CONTROL_V6_FINGERPRINT_ROLLBACK_COUNT",
  ],
]) {
  test(`quiescent cleanup refuses ${name} even after all rows arrived`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 64);
    value.state.rollbackResult = change;

    await assert.rejects(scan(value), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "CONTROL_V6_FINGERPRINT_CLEANUP_UNCONFIRMED");
      assert.equal(error.errors.length, 2);
      assert.equal(
        error.errors[0].message.split("\n")[0],
        {
          "wrong command": "NATIVE_FINGERPRINT_COMMAND_ACK",
          "unexpected rows": "NATIVE_FINGERPRINT_DRIVER_ROW_ACCUMULATION",
          "unexpected count": "NATIVE_FINGERPRINT_COMMAND_COUNT",
        }[name],
      );
      assert.equal(error.cause.message.split("\n")[0], code);

      return true;
    });
    assert.equal(value.state.declarations.length, 1);
    assert.equal(value.state.guards.length, 1);
    assert.equal(value.state.countReads, 1);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}

test("bounded complete counts cover sparse ranges, two chunks and a clipped tail before and after hashing", async () => {
  const records = [record(0, 1), record(31, 1), record(32, 1), record(1023, 1), record(1024, 1)];
  const value = fixture(records, 1025);
  const expected = await fingerprintOwnedRows(fixture(records, 1025).client, "catalog.products");
  assert.deepEqual(await scan(value), expected);
  assert.deepEqual(
    value.state.countDeclarations.map((entry) => entry.range),
    [
      { start: 0, end: 1024 },
      { start: 1024, end: 1025 },
      { start: 0, end: 1024 },
      { start: 1024, end: 1025 },
    ],
  );
  assert.equal(value.state.countReads, 2);
  assert.ok(value.state.countFetches.every((entry) => entry.returnedRows <= 1));
  assert.equal(value.state.countFetches.filter((entry) => entry.returnedRows === 0).length, 4);
  assertRestored(value, 33);
});

for (const [label, mutate] of [
  [
    "wrong command",
    (result) => {
      result.command = "SELECT";
    },
  ],
  [
    "wrong count",
    (result) => {
      result.rowCount = 0;
    },
  ],
  [
    "premature EOF",
    (result) => {
      result.rows = [];
      result.rowCount = 0;
    },
  ],
  [
    "extra row",
    (result) => {
      result.rows.push({ ...result.rows[0] });
      result.rowCount = 2;
    },
  ],
  [
    "unknown field",
    (result) => {
      result.rows[0].secret = "rejected";
    },
  ],
  [
    "wrong range",
    (result) => {
      result.rows[0].start_block = "32";
    },
  ],
  [
    "coerced count",
    (result) => {
      result.rows[0].rows = 1;
    },
  ],
  [
    "negative count",
    (result) => {
      result.rows[0].rows = "-1";
    },
  ],
  [
    "overflow",
    (result) => {
      result.rows[0].rows = "20000001";
    },
  ],
]) {
  test(`bounded count rejects ${label} and acknowledges rollback before any digest scan`, async () => {
    const value = fixture([record(0, 1)], 33);
    value.state.countResult = (result, index) => {
      if (index === 0) {
        mutate(result);
      }
      return result;
    };
    await assert.rejects(scan(value));
    assert.equal(value.state.declarations.length, 0);
    assert.equal(value.state.countDeclarations.length, 1);
    assert.equal(value.state.transactionOpen, false);
    assert.equal(value.state.cursorOpen, false);
    assert.deepEqual(value.state.settings, originalSettings);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}

test("bounded count refuses duplicate later windows and a forged terminal result", async () => {
  for (const terminal of [false, true]) {
    const value = fixture([record(0, 1), record(32, 1)], 33);
    value.state.countResult = (result, index) => {
      if (!terminal && index === 1) {
        result.rows[0].start_block = "0";
      }
      if (terminal && index === 2) {
        result.rows = [{ start_block: "64", rows: "0" }];
        result.rowCount = 1;
      }
      return result;
    };
    await assert.rejects(scan(value), terminal ? /COUNT_TERMINAL_COUNT/u : /COUNT_WINDOW_ORDER/u);
    assert.equal(value.state.declarations.length, 0);
    assert.equal(value.state.transactionOpen, false);
    assert.equal(value.state.cursorOpen, false);
  }
});

test("a failed boundary between count chunks grants no next cursor or digest window", async () => {
  const value = fixture([record(0, 1), record(1024, 1)], 1025);
  const failure = new Error("COUNT_CHUNK_AUTHORITY_EXPIRED");
  value.state.guardHook = async () => {
    if (value.state.countDeclarations.length === 1) {
      throw failure;
    }
  };
  await assert.rejects(scan(value), (error) => error === failure);
  assert.deepEqual(
    value.state.countDeclarations.map((entry) => entry.range),
    [{ start: 0, end: 1024 }],
  );
  assert.equal(value.state.declarations.length, 0);
  assert.equal(value.state.transactionOpen, false);
  assert.equal(value.state.cursorOpen, false);
  assert.deepEqual(value.state.settings, originalSettings);
});

test("heap drift between count chunks rejects before granting the second chunk", async () => {
  const value = fixture([record(0, 1), record(1024, 1)], 1025);
  value.state.guardHook = async () => {
    if (value.state.countDeclarations.length === 1) {
      value.state.heap.filenode = "32769";
    }
  };
  await assert.rejects(scan(value), /HEAP_IDENTITY_CHANGED/u);
  assert.equal(value.state.countDeclarations.length, 1);
  assert.equal(value.state.declarations.length, 0);
  assert.equal(value.state.transactionOpen, false);
});

test("pending original count fetch retains its cursor and transaction until physical settlement", async () => {
  const value = fixture([record(0, 1)], 1);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const query = value.client.query;
  let blocked = false;
  value.client.query = async (request) => {
    if (!blocked && request.text.startsWith('FETCH FORWARD 1 FROM "pqe_count_')) {
      blocked = true;
      entered.resolve();
      await release.promise;
    }
    return await query(request);
  };
  const pending = scan(value);
  try {
    await entered.promise;
    assert.equal(value.state.transactionOpen, true);
    assert.equal(value.state.countCursorOpen, true);
    assert.equal(
      value.state.queries.some((entry) => entry.text === "ROLLBACK"),
      false,
    );
  } finally {
    release.resolve();
  }
  assert.equal((await pending).rows, "1");
  assert.equal(value.state.transactionOpen, false);
  assert.equal(value.state.cursorOpen, false);
});

for (const originalFails of [false, true]) {
  test(`uncertain count rollback retains ${originalFails ? "original and cleanup" : "cleanup"} failures`, async () => {
    const value = fixture([record(0, 1)], 1);
    const original = new Error("COUNT_FETCH_FAILED");
    const cleanup = new Error("COUNT_ROLLBACK_UNCONFIRMED");
    value.state.countThrowOn = (text) => {
      if (originalFails && text.startsWith("FETCH ")) {
        throw original;
      }
      if (text === "ROLLBACK") {
        throw cleanup;
      }
    };
    await assert.rejects(scan(value), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, originalFails ? [original, cleanup] : [cleanup]);
      assert.equal(error.cause, cleanup);
      return true;
    });
    assert.equal(value.state.transactionOpen, true);
    assert.equal(value.state.declarations.length, 0);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}

for (const [label, mutate] of [
  ["missing response", (results) => results.slice(0, -1)],
  ["extra response", (results) => [...results, results[0]]],
  ["single response envelope", (results) => results[0]],
]) {
  test(`bounded count transport rejects ${label} without granting a digest window`, async () => {
    const value = fixture([record(0, 1), record(32, 1)], 33);
    value.state.countBatchResult = mutate;
    await assert.rejects(scan(value), /COUNT_BATCH/u);
    assert.equal(value.state.declarations.length, 0);
    assert.equal(value.state.transactionOpen, false);
    assert.equal(value.state.cursorOpen, false);
    assert.deepEqual(value.state.settings, originalSettings);
  });
}
