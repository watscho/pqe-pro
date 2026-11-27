import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fingerprintOwnedRows } from "../pro/control-v6-row-fingerprint.mjs";
import { NativeRenewalClock } from "../pro/control-v6-native-renewal.ts";
import { bootstrapFunctionContract, protectedState } from "../pro/control-v6-bootstrap-state.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");

function tupleId(index) {
  return `(${Math.floor(index / 100)},${(index % 100) + 1})`;
}

const scanSettings = Object.freeze({
  sequential_scan: "on",
  index_scan: "off",
  index_only_scan: "off",
  bitmap_scan: "off",
  parallel_workers: "0",
  synchronized_scan: "off",
});

function fixture(size = 0) {
  const rows = Array.from({ length: size }, (_value, index) => ({
    row_hash: hash(`row-and-xmin-${index}`),
    tuple_id: tupleId(index),
    cursor_key: ["tenant-a", index.toString().padStart(6, "0")],
  }));
  const state = {
    columns: [{ name: "tenant_id" }, { name: "id" }],
    rows,
    counts: [size.toString(), size.toString()],
    pages: undefined,
    queries: [],
    countReads: 0,
    pageReads: 0,
    filterParameters: 0,
    settings: { ...scanSettings },
    cursorOpen: false,
    parentOpen: false,
    throwOn: undefined,
  };
  const client = {
    async query(request) {
      const text = typeof request === "string" ? request : request.text;
      const values = typeof request === "string" ? [] : request.values;
      state.queries.push({ text, values });
      state.throwOn?.(text);
      if (text === "BEGIN READ ONLY") {
        assert.equal(state.parentOpen, false);
        state.parentOpen = true;
        return { rows: [] };
      }
      if (text.startsWith("SAVEPOINT ")) {
        assert.equal(state.parentOpen, true);
        return { rows: [] };
      }
      if (text.startsWith("ROLLBACK TO SAVEPOINT ")) {
        state.cursorOpen = false;
        return { rows: [] };
      }
      if (text.startsWith("RELEASE SAVEPOINT ")) {
        assert.equal(state.parentOpen, true);
        return { rows: [] };
      }
      if (text === "ROLLBACK") {
        state.cursorOpen = false;
        state.parentOpen = false;
        return { rows: [] };
      }
      if (text.includes("set_config(")) {
        return { rows: [{ ...state.settings }] };
      }
      if (text.startsWith("DECLARE ")) {
        assert.equal(state.cursorOpen, false);
        state.cursorOpen = true;
        return { rows: [] };
      }
      if (text.startsWith("CLOSE ")) {
        assert.equal(state.cursorOpen, true);
        state.cursorOpen = false;
        return { rows: [] };
      }

      if (text.includes("FROM pg_index")) {
        return { rows: state.columns };
      }
      if (text.includes("count(*)")) {
        return { rows: [{ rows: state.counts[state.countReads++] }] };
      }
      if (text.startsWith("FETCH FORWARD 512 FROM ")) {
        assert.equal(state.cursorOpen, true);
        assert.deepEqual(values, []);
        const pageIndex = state.pageReads++;
        if (state.pages) {
          return { rows: state.pages[pageIndex] ?? [] };
        }

        return { rows: state.rows.slice(pageIndex * 512, (pageIndex + 1) * 512) };
      }

      throw new Error("UNEXPECTED_FINGERPRINT_QUERY");
    },
  };

  return { client, state };
}

test("owned fingerprint returns a versioned empty digest without fetching row data", async () => {
  const value = fixture();
  assert.deepEqual(await fingerprintOwnedRows(value.client, "catalog.products"), {
    rows: "0",
    digest: hash(""),
    rowOrder: "heap_tuple_binary_xmin_v3",
  });
  assert.equal(value.state.pageReads, 0);
  assert.equal(value.state.countReads, 2);
});

test("owned fingerprint streams bounded physical pages while retaining complete primary keys", async () => {
  const value = fixture(515);
  const before = structuredClone(value.state.rows);
  const expected = hash(value.state.rows.map((row) => row.row_hash).join(""));
  const result = await fingerprintOwnedRows(value.client, "catalog.products");
  assert.deepEqual(result, {
    rows: "515",
    digest: expected,
    rowOrder: "heap_tuple_binary_xmin_v3",
  });
  assert.deepEqual(value.state.rows, before);
  const declaration = value.state.queries.find((query) => query.text.startsWith("DECLARE "));
  assert.deepEqual(declaration.values, []);
  assert.match(
    declaration.text,
    /pg_catalog\.to_json\(ARRAY\[t\."tenant_id"::text,t\."id"::text\]\) AS cursor_key/u,
  );
  assert.match(declaration.text, /sha256\(pg_catalog\.record_send\(ROW\(t\.xmin,t\.ctid,t\)\)\)/u);
  assert.doesNotMatch(declaration.text, /ORDER BY|OFFSET|LIMIT|row_to_json|jsonb_build_object/u);
  assert.equal(value.state.pageReads, 3);
  assert.equal(value.state.queries.filter((query) => query.text === "ROLLBACK").length, 1);
  assert.equal(value.state.parentOpen, false);
  assert.equal(value.state.cursorOpen, false);
  assert.equal(Object.hasOwn(result, "cursor_key"), false);
});

test("owned fingerprint retains a single-column key while ordering physical tuples", async () => {
  const value = fixture(513);
  value.state.columns = [{ name: "id" }];
  value.state.rows = value.state.rows.map((row) => ({ ...row, cursor_key: [row.cursor_key[1]] }));
  await fingerprintOwnedRows(value.client, "pqe_control.operations");
  const declaration = value.state.queries.find((query) => query.text.startsWith("DECLARE "));
  assert.match(declaration.text, /pg_catalog\.to_json\(ARRAY\[t\."id"::text\]\) AS cursor_key/u);
  assert.equal(value.state.pageReads, 3);
});

for (const { label, keys } of [
  {
    label: "null-like and escaped strings",
    keys: ["", "null", "NULL", "__proto__", '["a","b"]', "a\\b", '"quoted"', "line\nbreak"],
  },
  {
    label: "Unicode and maximum-length strings",
    keys: ["é🧭", "e\u0301🧭", "x".repeat(1024)],
  },
]) {
  test(`owned singleton keys preserve exact unusual strings: ${label}`, async () => {
    const value = fixture(keys.length);
    value.state.columns = [{ name: "id" }];
    value.state.rows = value.state.rows.map((row, index) => ({
      ...row,
      cursor_key: [keys[index]],
    }));
    const before = structuredClone(value.state.rows);
    const result = await fingerprintOwnedRows(value.client, "pqe_control.outcomes");

    assert.equal(result.digest, hash(before.map((row) => row.row_hash).join("")));
    assert.deepEqual(value.state.rows, before);
    assert.equal(value.state.cursorOpen, false);
  });
}

for (const key of ["", "null", "__proto__", '["a","b"]', "é🧭"]) {
  test(`owned singleton duplicate key rejects atomically: ${JSON.stringify(key)}`, async () => {
    const value = fixture(2);
    value.state.columns = [{ name: "id" }];
    value.state.rows = value.state.rows.map((row) => ({ ...row, cursor_key: [key] }));

    await assert.rejects(
      fingerprintOwnedRows(value.client, "pqe_control.outcomes"),
      /CONTROL_V6_FINGERPRINT_DUPLICATE_ROW/u,
    );
    assert.equal(value.state.pageReads, 1);
    assert.equal(value.state.cursorOpen, false);
    assert.equal(value.state.parentOpen, false);
  });
}

test("owned composite keys retain field framing for ambiguous delimiter joins", async () => {
  const value = fixture(2);
  value.state.rows[0].cursor_key = ["a", "b|c"];
  value.state.rows[1].cursor_key = ["a|b", "c"];
  const result = await fingerprintOwnedRows(value.client, "pqe_control.operations");

  assert.equal(result.rows, "2");
  assert.equal(result.digest, hash(value.state.rows.map((row) => row.row_hash).join("")));
});

for (const key of ['["id"]', [null], [1], [{}]]) {
  test(`owned key decoder rejects non-string-array data: ${JSON.stringify(key)}`, async () => {
    const value = fixture(1);
    value.state.columns = [{ name: "id" }];
    value.state.rows[0].cursor_key = key;

    await assert.rejects(fingerprintOwnedRows(value.client, "pqe_control.outcomes"));
    assert.equal(value.state.pageReads, 1);
    assert.equal(value.state.cursorOpen, false);
    assert.equal(value.state.parentOpen, false);
  });
}

for (const columns of [
  [],
  [{ name: 'x";DROP TABLE catalog.products' }],
  [{ name: "id" }, { name: "id" }],
]) {
  test(`owned fingerprint rejects missing, unsafe or duplicate primary-key metadata: ${JSON.stringify(columns)}`, async () => {
    const value = fixture();
    value.state.columns = columns;
    await assert.rejects(fingerprintOwnedRows(value.client, "catalog.products"));
    assert.equal(value.state.queries.length, 1);
  });
}

for (const relation of [
  "external.products",
  "catalog.products;DROP TABLE x",
  "catalog.products.other",
]) {
  test(`owned fingerprint refuses an unregistered relation shape: ${relation}`, async () => {
    const value = fixture();
    await assert.rejects(fingerprintOwnedRows(value.client, relation));
    assert.equal(value.state.queries.length, 0);
  });
}

for (const count of ["-1", "1e3", "01", "20000001"]) {
  test(`owned fingerprint rejects an invalid or excessive row count: ${count}`, async () => {
    const value = fixture();
    value.state.counts = [count, count];
    await assert.rejects(fingerprintOwnedRows(value.client, "catalog.products"));
    assert.equal(value.state.pageReads, 0);
  });
}

for (const [name, change] of [
  [
    "duplicate cursor keys",
    (value) => {
      value.state.rows[1].cursor_key = [...value.state.rows[0].cursor_key];
    },
  ],
  [
    "invalid row hash",
    (value) => {
      value.state.rows[1].row_hash = "invalid";
    },
  ],
  [
    "wrong cursor width",
    (value) => {
      value.state.rows[1].cursor_key = ["single-key"];
    },
  ],
  [
    "more rows than the declared count",
    (value) => {
      value.state.counts = ["1", "1"];
    },
  ],
]) {
  test(`owned fingerprint rejects an atomic invalid batch: ${name}`, async () => {
    const value = fixture(2);
    change(value);
    await assert.rejects(fingerprintOwnedRows(value.client, "catalog.products"));
  });
}

test("owned fingerprint rejects a short scan and changed final cardinality", async () => {
  const short = fixture(2);
  short.state.counts = ["3", "3"];
  await assert.rejects(fingerprintOwnedRows(short.client, "catalog.products"));
  const changed = fixture(1);
  changed.state.counts = ["1", "2"];
  await assert.rejects(
    fingerprintOwnedRows(changed.client, "catalog.products"),
    /CONTROL_V6_FINGERPRINT_ROW_COUNT_CHANGED/u,
  );
});

test("owned fingerprint rejects a stalled cursor and an oversized page", async () => {
  const stalled = fixture(512);
  stalled.state.counts = ["1024", "1024"];
  stalled.state.pages = [stalled.state.rows, stalled.state.rows];
  await assert.rejects(
    fingerprintOwnedRows(stalled.client, "catalog.products"),
    /CONTROL_V6_FINGERPRINT_TUPLE_NOT_FORWARD/u,
  );
  const oversized = fixture(513);
  oversized.state.pages = [oversized.state.rows];
  await assert.rejects(fingerprintOwnedRows(oversized.client, "catalog.products"));
});

const ownedGeneration = "11111111-1111-4111-8111-111111111111";
const ownedCommand = "22222222-2222-4222-8222-222222222222";

test("owned outcome exclusions preserve exact scope in the declared snapshot and both counts", async () => {
  const value = fixture(515);
  const commands = Object.freeze([ownedCommand]);
  const options = Object.freeze({ excludeGeneration: ownedGeneration, excludeCommands: commands });
  const before = structuredClone(value.state.rows);
  const result = await fingerprintOwnedRows(value.client, "pqe_control.outcomes", options);
  assert.equal(result.rows, "515");
  assert.deepEqual(value.state.rows, before);
  const declaration = value.state.queries.find((query) => query.text.startsWith("DECLARE "));
  assert.deepEqual(declaration.values, [ownedGeneration, [ownedCommand]]);
  assert.match(declaration.text, /scope_generation IS DISTINCT FROM \$1::uuid/u);
  assert.match(declaration.text, /outcome->>'generation' IS DISTINCT FROM \$1::text/u);
  assert.match(declaration.text, /outcome->>'id' IS DISTINCT FROM \$1::text/u);
  assert.match(declaration.text, /command_id<>ALL\(\$2::uuid\[\]\)/u);
  const counts = value.state.queries.filter((query) => query.text.includes("count(*)"));
  assert.ok(counts.every((query) => query.values[0] === ownedGeneration));
  assert.ok(counts.every((query) => query.text.includes("command_id<>ALL($2::uuid[])")));
});

for (const [relation, column] of [
  ["pqe_control.generations", "id"],
  ["pqe_control.allocations", "generation"],
  ["pqe_control.operations", "generation"],
  ["pqe_control.resources", "generation"],
]) {
  test(`owned native fingerprint excludes only the exact generation in ${relation}`, async () => {
    const value = fixture(1);
    value.state.filterParameters = 1;

    await fingerprintOwnedRows(value.client, relation, { excludeGeneration: ownedGeneration });

    const page = value.state.queries.find((query) => query.text.includes("AS cursor_key"));
    assert.ok(page.text.includes(`t."${column}"<>$1::uuid`));
    assert.deepEqual(page.values, [ownedGeneration]);
  });
}

for (const relation of [
  "pqe_control.operation_function_installations",
  "pqe_control.outcome_lookup_installations",
]) {
  test(`native installation history remains protected despite an owned generation in ${relation}`, async () => {
    const value = fixture(1);

    await fingerprintOwnedRows(value.client, relation, { excludeGeneration: ownedGeneration });

    const page = value.state.queries.find((query) => query.text.includes("AS cursor_key"));
    assert.deepEqual(page.values, []);
    assert.doesNotMatch(page.text, /WHERE/u);
  });
}

for (const [relation, version] of [
  ["pqe_control.operation_function_installations", "pro-control-operation-functions-v7"],
  ["pqe_control.outcome_lookup_installations", "pro-control-outcome-lookup-v2"],
  ["pqe_control.operation_function_installations", "pro-control-registered-session-borrow-v1"],
  ["pqe_control.operation_function_installations", "pro-control-operation-functions-v8"],
  ["pqe_control.operation_function_installations", "pro-control-registered-session-borrow-v2"],
]) {
  test(`additive installation exclusion selects only ${version} in both counts and the cursor`, async () => {
    const value = fixture(1);
    const before = structuredClone(value.state.rows);
    const exclusions = Object.freeze({ excludeInstallationVersion: version });

    const result = await fingerprintOwnedRows(value.client, relation, exclusions);

    assert.equal(result.rows, "1");
    assert.deepEqual(value.state.rows, before);
    const scans = value.state.queries.filter(
      (query) => query.text.includes("count(*)") || query.text.startsWith("DECLARE "),
    );
    assert.equal(scans.length, 3);
    for (const scan of scans) {
      assert.deepEqual(scan.values, [version]);
      assert.match(scan.text, /WHERE t\."version"<>\$1::text/u);
      assert.doesNotMatch(scan.text, /generation|command_id|installed_by|installed_at/u);
    }
  });
}

function installationSnapshotFixture(kind, relation = bootstrapFunctionContract(kind).ledger) {
  const ledgerKind =
    relation === "pqe_control.operation_function_installations"
      ? "operations_v7"
      : "outcome_lookup_v2";
  const legacyKind = ledgerKind === "operations_v7" ? "operations_v6" : "outcome_lookup_v1";
  const versions = [
    bootstrapFunctionContract(legacyKind).version,
    bootstrapFunctionContract(ledgerKind).version,
  ];
  if (kind === "registered_session_borrow_v1") {
    versions.push(bootstrapFunctionContract(kind).version);
  }
  const value = fixture(versions.length);
  value.state.columns = [{ name: "version" }];
  value.state.rows = value.state.rows.map((row, index) => ({
    ...row,
    cursor_key: [versions[index]],
  }));
  const functions = [
    "operations_v6",
    "outcome_lookup_v1",
    "operations_v7",
    "outcome_lookup_v2",
    "registered_session_borrow_v1",
  ]
    .flatMap((component) => bootstrapFunctionContract(component).signatures)
    .map((signature) => ({ signature, fact: hash(signature) }));
  let excludedFunctions;
  const client = {
    async query(request) {
      const text = typeof request === "string" ? request : request.text;

      if (text.includes("FROM pg_class c WHERE c.oid=to_regclass($1)")) {
        return { rows: [{ digest: hash("unchanged-owner-layout-indexes-acl") }] };
      }
      if (text.startsWith("SELECT rolname,encode")) {
        return { rows: [] };
      }
      if (text.includes("'namespaces'")) {
        return { rows: [{ digest: hash("unchanged-namespaces-defaults-database-acl") }] };
      }
      if (text.includes("FROM pg_proc p JOIN pg_namespace")) {
        excludedFunctions = request.values[0];
        const included = functions.filter(
          (definition) => !excludedFunctions.includes(definition.signature),
        );

        return { rows: [{ digest: hash(JSON.stringify(included)) }] };
      }

      return await value.client.query(request);
    },
  };

  async function snapshot(options = {}) {
    value.state.countReads = 0;
    value.state.pageReads = 0;
    value.state.queries.length = 0;

    return await protectedState(client, [relation], {
      component: kind,
      roleNames: [],
      preserveComponentFunctions: true,
      ...options,
    });
  }

  return { ...value, functions, snapshot, excludedFunctions: () => excludedFunctions };
}

for (const kind of ["operations_v7", "outcome_lookup_v2", "registered_session_borrow_v1"]) {
  test(`${kind} idempotent snapshot protects both old and new ledger rows and installed functions`, async () => {
    const value = installationSnapshotFixture(kind);
    const before = await value.snapshot();

    assert.equal(before.tables[0].rows, kind === "registered_session_borrow_v1" ? "3" : "2");
    assert.deepEqual(value.excludedFunctions(), []);
    assert.deepEqual(await value.snapshot(), before);
    const declaration = value.state.queries.find((query) => query.text.startsWith("DECLARE "));
    assert.deepEqual(declaration.values, []);
    assert.doesNotMatch(declaration.text, /WHERE/u);

    for (const index of value.state.rows.keys()) {
      const original = value.state.rows[index].row_hash;
      value.state.rows[index].row_hash = hash(`changed-data-xmin-or-ctid-${index}`);
      const changed = await value.snapshot();
      assert.notEqual(changed.tables[0].digest, before.tables[0].digest);
      value.state.rows[index].row_hash = original;
    }

    const selected =
      kind === "operations_v7"
        ? "pqe_control.command_lock_v1(uuid)"
        : bootstrapFunctionContract(kind).signatures[0];

    for (const signature of [bootstrapFunctionContract("operations_v6").signatures[0], selected]) {
      const definition = value.functions.find((candidate) => candidate.signature === signature);
      assert.ok(definition);
      const original = definition.fact;
      definition.fact = hash("changed-installed-function-body-or-acl");
      const changed = await value.snapshot();
      assert.notEqual(changed.existingFunctionDigest, before.existingFunctionDigest);
      assert.equal(changed.namespaceDigest, before.namespaceDigest);
      assert.equal(changed.tables[0].catalogDigest, before.tables[0].catalogDigest);
      definition.fact = original;
    }
  });
}

test("registered additive preservation excludes only its selected version and function, while retaining every legacy function", async () => {
  const kind = "registered_session_borrow_v1";
  const value = installationSnapshotFixture(kind);
  const before = await value.snapshot({
    appendInstallation: true,
    preserveComponentFunctions: false,
  });
  const component = bootstrapFunctionContract(kind);

  assert.deepEqual(value.excludedFunctions(), component.signatures);
  const declaration = value.state.queries.find((query) => query.text.startsWith("DECLARE "));
  assert.deepEqual(declaration.values, [component.version]);
  assert.match(declaration.text, /WHERE t\."version"<>\$1::text/u);
  assert.doesNotMatch(declaration.text, /installed_by|installed_at|generation|command_id/u);
  for (const legacy of [
    "operations_v6",
    "outcome_lookup_v1",
    "operations_v7",
    "outcome_lookup_v2",
  ]) {
    const signature = bootstrapFunctionContract(legacy).signatures[0];
    const definition = value.functions.find((candidate) => candidate.signature === signature);
    assert.ok(definition);
    const original = definition.fact;
    definition.fact = hash(`changed-old-${legacy}`);
    const changed = await value.snapshot({
      appendInstallation: true,
      preserveComponentFunctions: false,
    });
    assert.notEqual(changed.existingFunctionDigest, before.existingFunctionDigest);
    definition.fact = original;
  }
});

test("an additive component never excludes rows from another component's installation ledger", async () => {
  const value = installationSnapshotFixture(
    "operations_v7",
    "pqe_control.outcome_lookup_installations",
  );

  const snapshot = await value.snapshot({ appendInstallation: true });

  assert.equal(snapshot.tables[0].rows, "2");
  const declaration = value.state.queries.find((query) => query.text.startsWith("DECLARE "));
  assert.deepEqual(declaration.values, []);
  assert.doesNotMatch(declaration.text, /WHERE/u);
});

test("legacy bootstrap components cannot request a shared-ledger installation exclusion", async () => {
  for (const component of ["operations_v6", "outcome_lookup_v1"]) {
    const value = fixture();

    await assert.rejects(
      protectedState(value.client, [], { component, roleNames: [], appendInstallation: true }),
      /CONTROL_V6_INSTALLATION_EXCLUSION_COMPONENT/u,
    );
    assert.equal(value.state.queries.length, 0);
  }
});

test("owned unscoped outcome commands do not require or imply a generation exclusion", async () => {
  const value = fixture(1);
  value.state.filterParameters = 1;

  await fingerprintOwnedRows(value.client, "pqe_control.outcomes", {
    excludeCommands: [ownedCommand],
  });

  const page = value.state.queries.find((query) => query.text.includes("AS cursor_key"));
  assert.match(page.text, /WHERE t\.command_id<>ALL\(\$1::uuid\[\]\)/u);
  assert.doesNotMatch(page.text, /scope_generation/u);
  assert.deepEqual(page.values, [[ownedCommand]]);
});

for (const [name, relation, exclusions] of [
  ["unregistered generation relation", "catalog.products", { excludeGeneration: ownedGeneration }],
  ["commands on another relation", "pqe_control.operations", { excludeCommands: [ownedCommand] }],
  ["invalid UUID", "pqe_control.generations", { excludeGeneration: "foreign" }],
  ["unknown filter", "pqe_control.generations", { predicate: "false" }],
  [
    "unknown installation version",
    "pqe_control.operation_function_installations",
    { excludeInstallationVersion: "future-v8" },
  ],
  [
    "legacy operation installation",
    "pqe_control.operation_function_installations",
    { excludeInstallationVersion: "pro-control-operation-functions-v6" },
  ],
  [
    "legacy lookup installation",
    "pqe_control.outcome_lookup_installations",
    { excludeInstallationVersion: "pro-control-outcome-lookup-v1" },
  ],
  [
    "operation version in lookup ledger",
    "pqe_control.outcome_lookup_installations",
    { excludeInstallationVersion: "pro-control-operation-functions-v7" },
  ],
  [
    "lookup version in operation ledger",
    "pqe_control.operation_function_installations",
    { excludeInstallationVersion: "pro-control-outcome-lookup-v2" },
  ],
  [
    "registered version in lookup ledger",
    "pqe_control.outcome_lookup_installations",
    { excludeInstallationVersion: "pro-control-registered-session-borrow-v1" },
  ],
  [
    "registered version with generation exclusion",
    "pqe_control.operation_function_installations",
    {
      excludeInstallationVersion: "pro-control-registered-session-borrow-v1",
      excludeGeneration: ownedGeneration,
    },
  ],
  [
    "registered version with command exclusion",
    "pqe_control.operation_function_installations",
    {
      excludeInstallationVersion: "pro-control-registered-session-borrow-v1",
      excludeCommands: [ownedCommand],
    },
  ],
  [
    "installation version in business relation",
    "catalog.products",
    { excludeInstallationVersion: "pro-control-operation-functions-v7" },
  ],
  [
    "installation version with generation exclusion",
    "pqe_control.operation_function_installations",
    {
      excludeInstallationVersion: "pro-control-operation-functions-v7",
      excludeGeneration: ownedGeneration,
    },
  ],
  [
    "installation version with command exclusion",
    "pqe_control.outcome_lookup_installations",
    {
      excludeInstallationVersion: "pro-control-outcome-lookup-v2",
      excludeCommands: [ownedCommand],
    },
  ],
  ["duplicate commands", "pqe_control.outcomes", { excludeCommands: [ownedCommand, ownedCommand] }],
  [
    "case-equivalent UUID commands",
    "pqe_control.outcomes",
    {
      excludeCommands: [
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
      ],
    },
  ],
  [
    "excessive command exclusions",
    "pqe_control.outcomes",
    { excludeCommands: Array.from({ length: 65 }, () => ownedCommand) },
  ],
]) {
  test(`owned row fingerprint refuses ${name} before any SQL`, async () => {
    const value = fixture(1);

    await assert.rejects(fingerprintOwnedRows(value.client, relation, exclusions));
    assert.equal(value.state.queries.length, 0);
  });
}

for (const corruptLast of [false, true]) {
  test(`owned fingerprint streams beyond the former 200,000-row aggregate with late corruption ${corruptLast}`, async () => {
    const total = 200001;
    let pageCount = 0;
    let maximumBatch = 0;
    const value = fixture();
    value.state.columns = [{ name: "id" }];
    value.state.counts = [String(total), String(total)];
    const originalQuery = value.client.query;
    value.client.query = async (query) => {
      assert.doesNotMatch(query.text, /string_agg|OFFSET/u);
      if (!query.text.startsWith("FETCH FORWARD 512 FROM ")) {
        return originalQuery(query);
      }
      const start = pageCount * 512;
      const size = Math.max(0, Math.min(512, total - start));
      const rows = Array.from({ length: size }, (_value, offset) => {
        const id = start + offset;
        return {
          row_hash: corruptLast && id === total - 1 ? "corrupt" : hash(`row-with-xmin-${id}`),
          tuple_id: tupleId(id),
          cursor_key: [String(id)],
        };
      });
      pageCount++;
      maximumBatch = Math.max(maximumBatch, rows.length);
      return { rows };
    };
    const client = value.client;

    if (corruptLast) {
      await assert.rejects(fingerprintOwnedRows(client, "pqe_control.operations"));
    } else {
      const result = await fingerprintOwnedRows(client, "pqe_control.operations");
      assert.equal(result.rows, String(total));
      assert.equal(result.rowOrder, "heap_tuple_binary_xmin_v3");
    }

    assert.equal(pageCount, Math.ceil(total / 512) + (corruptLast ? 0 : 1));
    assert.equal(maximumBatch, 512);
  });
}

test("fingerprint read boundaries await already owned renewal without overlap or a longer lease", async () => {
  const value = fixture(515);
  let now = 0;
  let leaseUntil = 2000;
  let inSql = false;
  let cancel = () => {};
  const clock = new NativeRenewalClock({ now: () => now });
  const query = value.client.query;
  value.client.query = async (request) => {
    inSql = true;
    const result = await query(request);
    now += 600;
    inSql = false;

    return result;
  };
  function schedule() {
    cancel = clock.schedule(() => {
      void clock
        .ownRenewal(async () => {
          assert.equal(inSql, false);
          assert.ok(now < leaseUntil, "Expired authority must never be renewed");
          leaseUntil = now + 2000;
        })
        .then(schedule);
    }, 1000);
  }
  schedule();

  await fingerprintOwnedRows(value.client, "pqe_control.operations", {}, async () => {
    assert.equal(inSql, false);
    await clock.runDueAtBoundary();
  });

  assert.equal(now, value.state.queries.length * 600);
  assert.ok(leaseUntil > now);
  assert.equal(clock.snapshot().requestedIntervalMs, 1000);
  assert.ok(clock.snapshot().scheduledRenewals >= 2);
  cancel();
  clock.assertIdle();
});

test("fingerprint boundary awaits its original promise before issuing any read", async () => {
  const value = fixture(1);
  let release;
  const original = new Promise((accept) => {
    release = accept;
  });
  const work = fingerprintOwnedRows(value.client, "pqe_control.operations", {}, async () => {
    await original;
  });
  await Promise.resolve();
  assert.equal(value.state.queries.length, 0);
  release();
  assert.equal((await work).rows, "1");
});

test("fingerprint propagates a failed original boundary without another read or retry", async () => {
  const value = fixture(1);
  const failure = new Error("EXPIRED_NATIVE_AUTHORITY");
  let calls = 0;

  await assert.rejects(
    fingerprintOwnedRows(value.client, "pqe_control.operations", {}, async () => {
      calls++;
      throw failure;
    }),
    (error) => {
      assert.equal(error, failure);

      return true;
    },
  );
  assert.equal(calls, 1);
  assert.equal(value.state.queries.length, 0);
});

for (const tuple of ["(0,0)", "(01,1)", "(0,-1)", "(4294967296,1)", "(0,65536)", "foreign", null]) {
  test(`fingerprint rejects corrupt or out-of-range physical tuple identity ${JSON.stringify(tuple)}`, async () => {
    const value = fixture(1);
    value.state.rows[0].tuple_id = tuple;
    await assert.rejects(fingerprintOwnedRows(value.client, "catalog.products"));
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
    assert.equal(value.state.cursorOpen, false);
  });
}

test("fingerprint refuses out-of-order tuples inside a page", async () => {
  const value = fixture(2);
  [value.state.rows[0].tuple_id, value.state.rows[1].tuple_id] = [
    value.state.rows[1].tuple_id,
    value.state.rows[0].tuple_id,
  ];
  await assert.rejects(
    fingerprintOwnedRows(value.client, "catalog.products"),
    /TUPLE_NOT_FORWARD/u,
  );
});

test("fingerprint reads EOF and refuses an extra row after its declared cardinality", async () => {
  const value = fixture(2);
  value.state.counts = ["1", "1"];
  value.state.pages = [[value.state.rows[0]], [value.state.rows[1]]];
  await assert.rejects(
    fingerprintOwnedRows(value.client, "catalog.products"),
    /ROW_COUNT_CHANGED/u,
  );
  assert.equal(value.state.pageReads, 2);
});

for (const key of Object.keys(scanSettings)) {
  test(`fingerprint rejects an unconfirmed deterministic scan setting ${key}`, async () => {
    const value = fixture(1);
    value.state.settings[key] = "unconfirmed";
    await assert.rejects(fingerprintOwnedRows(value.client, "catalog.products"));
    assert.equal(value.state.pageReads, 0);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}

test("caller-owned transaction uses a savepoint and never commits or rolls back earlier work", async () => {
  const value = fixture(1);
  value.state.parentOpen = true;
  await fingerprintOwnedRows(value.client, "catalog.products", {}, undefined, "caller");
  assert.equal(value.state.parentOpen, true);
  assert.equal(value.state.cursorOpen, false);
  assert.equal(
    value.state.queries.some((query) =>
      ["BEGIN READ ONLY", "ROLLBACK", "COMMIT"].includes(query.text),
    ),
    false,
  );
  const savepoint = value.state.queries
    .find((query) => query.text.startsWith("SAVEPOINT "))
    .text.slice(10);
  assert.ok(
    value.state.queries.some((query) => query.text === `ROLLBACK TO SAVEPOINT ${savepoint}`),
  );
  assert.ok(value.state.queries.some((query) => query.text === `RELEASE SAVEPOINT ${savepoint}`));
});

test("caller-owned failed scan restores its savepoint and preserves the parent transaction", async () => {
  const value = fixture(1);
  value.state.parentOpen = true;
  value.state.rows[0].row_hash = "corrupt";
  await assert.rejects(
    fingerprintOwnedRows(value.client, "catalog.products", {}, undefined, "caller"),
  );
  assert.equal(value.state.parentOpen, true);
  assert.equal(value.state.cursorOpen, false);
  assert.ok(value.state.queries.at(-2).text.startsWith("ROLLBACK TO SAVEPOINT "));
  assert.ok(value.state.queries.at(-1).text.startsWith("RELEASE SAVEPOINT "));
});

test("unknown transaction scope fails before any SQL", async () => {
  const value = fixture(1);
  await assert.rejects(
    fingerprintOwnedRows(value.client, "catalog.products", {}, undefined, "automatic"),
  );
  assert.equal(value.state.queries.length, 0);
});

test("failed renewal after scope entry cannot suppress physical rollback", async () => {
  const value = fixture(1);
  const failure = new Error("NATIVE_RENEWAL_FAILED");
  await assert.rejects(
    fingerprintOwnedRows(value.client, "catalog.products", {}, async () => {
      if (value.state.cursorOpen) {
        throw failure;
      }
    }),
    (error) => error === failure,
  );
  assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  assert.equal(value.state.cursorOpen, false);
  assert.equal(value.state.pageReads, 0);
});

test("pending original fetch retains cursor ownership until it settles", async () => {
  const value = fixture(1);
  let release;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const original = value.client.query;
  value.client.query = async (request) => {
    if (request.text.startsWith("FETCH FORWARD ") && value.state.pageReads === 0) {
      started();
      await pending;
    }
    return original(request);
  };
  const work = fingerprintOwnedRows(value.client, "catalog.products");
  await entered;
  assert.equal(value.state.cursorOpen, true);
  assert.equal(
    value.state.queries.some((query) => query.text === "ROLLBACK"),
    false,
  );
  release();
  assert.equal((await work).rows, "1");
  assert.equal(value.state.cursorOpen, false);
});

test("unconfirmed rollback reports both the failed scan and cleanup cause", async () => {
  const value = fixture(1);
  const cleanup = new Error("PHYSICAL_ROLLBACK_UNCONFIRMED");
  value.state.rows[0].row_hash = "corrupt";
  value.state.throwOn = (text) => {
    if (text === "ROLLBACK") {
      throw cleanup;
    }
  };
  await assert.rejects(fingerprintOwnedRows(value.client, "catalog.products"), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, "CONTROL_V6_FINGERPRINT_CLEANUP_UNCONFIRMED");
    assert.equal(error.cause, cleanup);
    assert.equal(error.errors.length, 2);
    return true;
  });
});

for (const width of [2, 4]) {
  test(`composite keys of width ${width} preserve delimiter, empty and Unicode identities`, async () => {
    const parts = ["", "0:", "1:a", "a:0", "🧭", "NULL", "a\nb", '"\\'];
    let keys = [[]];
    for (let position = 0; position < width; position += 1) {
      keys = keys.flatMap((prefix) => parts.map((part) => [...prefix, part]));
    }
    assert.equal(new Set(keys.map((key) => JSON.stringify(key))).size, keys.length);
    const value = fixture(keys.length);
    value.state.columns = Array.from({ length: width }, (_entry, index) => ({
      name: `key_${index}`,
    }));
    value.state.rows = value.state.rows.map((row, index) => ({ ...row, cursor_key: keys[index] }));
    const expectedDigest = hash(value.state.rows.map((row) => row.row_hash).join(""));
    const result = await fingerprintOwnedRows(value.client, "pqe_control.outcomes");
    assert.equal(result.rows, String(keys.length));
    assert.equal(result.digest, expectedDigest);
  });

  test(`composite duplicate keys of width ${width} reject before publishing a digest`, async () => {
    const value = fixture(2);
    value.state.columns = Array.from({ length: width }, (_entry, index) => ({
      name: `key_${index}`,
    }));
    const key = Array.from({ length: width }, (_entry, index) => `🧭:${index}:`);
    value.state.rows[0].cursor_key = [...key];
    value.state.rows[1].cursor_key = [...key];
    await assert.rejects(
      fingerprintOwnedRows(value.client, "pqe_control.outcomes"),
      /DUPLICATE_ROW/u,
    );
    assert.equal(value.state.cursorOpen, false);
    assert.equal(value.state.queries.at(-1).text, "ROLLBACK");
  });
}
