import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { assertNativeAuditIdle } from "../pro/native-audit-idle.ts";
import { nativeAuditReaderObservation } from "../pro/native-audit-readers.ts";
import {
  assertNativeAuditQuiescenceObservation,
  nativeAuditQuiescence,
} from "../pro/native-audit-quiescence.ts";
import {
  assembleControlV6LedgerFingerprint,
  controlV6LedgerRelations,
} from "../pro/control-v6-native-guards.ts";

function observation() {
  return [
    {
      mutex: true,
      clients: 0,
      transactions: 0,
      prepared: 0,
      maintenance: 0,
      maintenanceKinds: [],
      generations: true,
      operations: true,
      registered_clients: 3,
      verified_clients: 3,
      audit_pid: 134,
      audit_context: true,
      execution_generations: 0,
      execution_operations: 0,
      provider_generations: 0,
      provider_operations: 0,
    },
  ];
}

test("three positively registered readers retain the complete zero-foreign ownership census", () => {
  assertNativeAuditQuiescenceObservation(observation(), 134);
});

for (const [label, field, value] of [
  ["missing reader", "registered_clients", 2],
  ["extra reader", "registered_clients", 4],
  ["changed reader identity", "verified_clients", 2],
  ["changed current backend", "audit_pid", 135],
  ["lost mutex", "mutex", false],
  ["foreign client", "clients", 1],
  ["foreign transaction", "transactions", 1],
  ["prepared transaction", "prepared", 1],
  ["live execution generation", "execution_generations", 1],
  ["unsettled execution operation", "execution_operations", 1],
  ["live provider generation", "provider_generations", 1],
  ["unsettled provider operation", "provider_operations", 1],
  ["missing generation schema", "generations", false],
  ["missing operation schema", "operations", false],
]) {
  test(`registered audit readers reject ${label}`, () => {
    const rows = observation();
    rows[0][field] = value;
    assert.throws(() => assertNativeAuditQuiescenceObservation(rows, 134));
  });
}

for (const [label, mutate] of [
  [
    "read-write or foreign context",
    (row) => {
      row.audit_context = false;
    },
  ],
  [
    "unknown field",
    (row) => {
      row.untrusted = true;
    },
  ],
  [
    "coerced counter",
    (row) => {
      row.clients = "0";
    },
  ],
  [
    "negative counter",
    (row) => {
      row.transactions = -1;
    },
  ],
  [
    "missing context",
    (row) => {
      delete row.audit_context;
    },
  ],
  [
    "inconsistent maintenance",
    (row) => {
      row.maintenance = 1;
    },
  ],
]) {
  test(`registered audit observations reject ${label} without coercion`, () => {
    const rows = observation();
    mutate(rows[0]);
    assert.throws(() => assertNativeAuditQuiescenceObservation(rows, 134), z.ZodError);
  });
}

test("registered audits preserve sanitized maintenance refusal diagnostics", () => {
  const rows = observation();
  rows[0].maintenance = 1;
  rows[0].maintenanceKinds = [{ kind: "autovacuum", databaseScope: "current", count: 1 }];
  assert.throws(
    () => assertNativeAuditQuiescenceObservation(rows, 134),
    (error) => {
      assert.match(error.message, /CONTROL_V6_QUIESCENCE_MAINTENANCE_ACTIVE/u);
      assert.deepEqual(error.maintenanceKinds, rows[0].maintenanceKinds);
      assert.ok(Object.isFrozen(error.maintenanceKinds));
      assert.ok(Object.isFrozen(error.maintenanceKinds[0]));
      return true;
    },
  );
});

test("a forged audit scope cannot dispatch any database observation", async () => {
  let reads = 0;
  let custodyChecks = 0;
  const client = {
    query() {
      reads += 1;
      assert.fail("Forged scope dispatched I/O");
    },
  };
  const forged = Object.freeze({ owner: client, operations: client, outcomes: client });
  assert.throws(
    () => nativeAuditReaderObservation(forged, client),
    /NATIVE_AUDIT_READERS_NOT_LIVE/u,
  );
  await assert.rejects(
    nativeAuditQuiescence(forged, client, async () => {
      custodyChecks += 1;
    }),
    /NATIVE_AUDIT_READERS_NOT_LIVE/u,
  );
  assert.equal(reads, 0);
  assert.equal(custodyChecks, 1);
});

function ledger() {
  return controlV6LedgerRelations.map((relation, index) => ({
    relation,
    count: index,
    digest: index.toString(16).repeat(64),
    rowOrder: "heap_tuple_binary_xmin_v3",
  }));
}

function* permutations(values) {
  if (values.length === 0) {
    yield [];
    return;
  }
  for (const [index, value] of values.entries()) {
    for (const rest of permutations(values.filter((_candidate, position) => position !== index))) {
      yield [value, ...rest];
    }
  }
}

test("all 720 ledger completion orders retain every original digest in canonical order", () => {
  const expected = ledger();
  let count = 0;
  for (const values of permutations(expected)) {
    assert.deepEqual(assembleControlV6LedgerFingerprint(values), expected);
    count += 1;
  }
  assert.equal(count, 720);
});

for (const [label, mutate] of [
  ["missing relation", (rows) => rows.pop()],
  ["extra relation", (rows) => rows.push(rows[0])],
  [
    "duplicate relation",
    (rows) => {
      rows[1] = rows[0];
    },
  ],
  [
    "foreign relation",
    (rows) => {
      rows[0].relation = "provider_operations";
    },
  ],
  [
    "partial digest",
    (rows) => {
      rows[0].digest = "a";
    },
  ],
  [
    "coerced count",
    (rows) => {
      rows[0].count = "0";
    },
  ],
  [
    "unbounded count",
    (rows) => {
      rows[0].count = 20000001;
    },
  ],
  [
    "different row order",
    (rows) => {
      rows[0].rowOrder = "logical";
    },
  ],
  [
    "unknown result field",
    (rows) => {
      rows[0].partial = false;
    },
  ],
]) {
  test(`atomic ledger assembly rejects ${label}`, () => {
    const rows = ledger();
    mutate(rows);
    assert.throws(() => assembleControlV6LedgerFingerprint(rows));
  });
}

function idleClient() {
  return {
    pipeline: false,
    readyForQuery: true,
    _txStatus: "I",
    _activeQuery: null,
    _queryQueue: [],
    _sentQueryQueue: [],
  };
}

test("the pinned audit port accepts only an idle completed query cycle", () => {
  assertNativeAuditIdle(idleClient());
});

for (const [label, field, value] of [
  ["pipeline mode", "pipeline", true],
  ["driver field drift", "pipeline", undefined],
  ["pending original", "readyForQuery", false],
  ["read-only transaction", "_txStatus", "T"],
  ["failed transaction", "_txStatus", "E"],
  ["unknown protocol state", "_txStatus", null],
  ["active SQL", "_activeQuery", { text: "PRIVATE_QUERY" }],
  ["queued SQL", "_queryQueue", [{ text: "PRIVATE_QUERY" }]],
  ["sent SQL", "_sentQueryQueue", [{ text: "PRIVATE_QUERY" }]],
  ["missing queue", "_queryQueue", undefined],
]) {
  test(`the idle audit port refuses ${label} without exposing query data`, () => {
    const valueToCheck = idleClient();
    valueToCheck[field] = value;
    assert.throws(
      () => assertNativeAuditIdle(valueToCheck),
      (error) => {
        assert.match(error.message, /NATIVE_AUDIT_/u);
        assert.equal(error.message.includes("PRIVATE_QUERY"), false);
        return true;
      },
    );
  });
}
