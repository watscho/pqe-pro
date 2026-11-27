import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseError } from "pg";
import { z } from "zod";
import {
  fingerprintQuiescenceGuard,
  protectedState,
  bootstrapFailureFacts,
} from "../pro/control-v6-bootstrap-state.mjs";
import { main } from "../pro/bootstrap-control-v6.mjs";

function fixture() {
  const state = {
    facts: {
      mutex: true,
      clients: 0,
      transactions: 0,
      prepared: 0,
      maintenance: 0,
      maintenanceKinds: [],
      generations: true,
      operations: true,
    },
    execution: { generations: 0, operations: 0 },
    provider: { generations: 0, operations: 0 },
    queries: [],
    statements: [],
    transformBatch: (results) => results,
    ownershipChecks: 0,
    failOwnershipAt: 0,
    ownershipFailure: new Error("FILE_GUARD_LOST"),
  };

  function statementResult(text) {
    state.statements.push(text);

    if (text === "SELECT pg_stat_clear_snapshot()") {
      return { command: "SELECT", rowCount: 1, rows: [{ pg_stat_clear_snapshot: "" }] };
    }
    if (text.includes("FROM pg_locks")) {
      assert.match(text, /pid=pg_backend_pid\(\)/u);
      assert.match(text, /classid=1347503414::oid AND objid=6::oid AND objsubid=2/u);
      assert.match(text, /mode='ExclusiveLock' AND granted/u);
      assert.match(text, /pg_prepared_xacts/u);
      assert.match(text, /backend_type NOT IN/u);

      return { command: "SELECT", rowCount: 1, rows: [structuredClone(state.facts)] };
    }
    if (!state.facts.generations || !state.facts.operations) {
      const error = new DatabaseError("Missing control ownership table", 0, "error");
      error.code = "42P01";
      throw error;
    }
    if (text.includes("FROM pqe_control.provider_generations")) {
      assert.match(text, /FROM pqe_control\.provider_generations WHERE state<>'retired'/u);
      assert.match(text, /FROM pqe_control\.provider_operations WHERE state<>'settled'/u);

      return { command: "SELECT", rowCount: 1, rows: [structuredClone(state.provider)] };
    }
    if (text.includes("FROM pqe_control.generations")) {
      assert.match(text, /FROM pqe_control\.generations WHERE state<>'retired'/u);
      assert.match(text, /FROM pqe_control\.operations WHERE phase<>'settled'/u);

      return { command: "SELECT", rowCount: 1, rows: [structuredClone(state.execution)] };
    }

    assert.fail("Unexpected quiescence query");
  }

  const client = {
    async query(text) {
      assert.equal(typeof text, "string");
      state.queries.push(text);

      const results = text.split(";").map((statement) => statementResult(statement.trim()));

      if (results.length === 1) {
        return results[0];
      }

      return state.transformBatch(results);
    },
  };

  async function verifyOwnership() {
    state.ownershipChecks += 1;

    if (state.ownershipChecks === state.failOwnershipAt) {
      throw state.ownershipFailure;
    }
  }

  return { client, state, verifyOwnership };
}

function hasErrorCode(expected) {
  return (error) => error instanceof Error && error.message.split("\n")[0] === expected;
}

for (const profile of ["control", "pg18"]) {
  test(`${profile} quiescent capability verifies exact mutex and empty physical/semantic ownership`, async () => {
    const value = fixture();
    await fingerprintQuiescenceGuard(value.client, profile, value.verifyOwnership);
    assert.equal(value.state.ownershipChecks, 2);
    assert.equal(value.state.queries.length, 1);
    assert.equal(value.state.statements.length, profile === "control" ? 4 : 3);
    assert.equal(value.state.statements[0], "SELECT pg_stat_clear_snapshot()");
    assert.match(value.state.statements[1], /FROM pg_locks/u);
    assert.match(value.state.statements[2], /FROM pqe_control\.generations/u);
    assert.equal(
      value.state.statements.some((sql) => sql.includes("FROM pqe_control.provider_generations")),
      profile === "control",
    );
    assert.ok(value.state.statements.every((sql) => sql.startsWith("SELECT")));

    if (profile === "control") {
      assert.match(value.state.statements[3], /FROM pqe_control\.provider_generations/u);
    }
  });
}

for (const [name, transform, expected] of [
  [
    "non-array result",
    (results) => results[0],
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_RESULTS"),
  ],
  [
    "missing result",
    (results) => results.slice(0, -1),
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_RESULT_COUNT"),
  ],
  [
    "extra result",
    (results) => [...results, results[0]],
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_RESULT_COUNT"),
  ],
  [
    "clear and census reordered",
    (results) => [results[1], results[0], ...results.slice(2)],
    z.ZodError,
  ],
  [
    "census and execution reordered",
    (results) => [results[0], results[2], results[1], results[3]],
    z.ZodError,
  ],
  [
    "wrong command",
    (results) => {
      results[3].command = "UPDATE";
      return results;
    },
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_COMMAND"),
  ],
  [
    "wrong row count",
    (results) => {
      results[2].rowCount = 0;
      return results;
    },
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_ROW_COUNT"),
  ],
  [
    "coerced row count",
    (results) => {
      results[3].rowCount = "1";
      return results;
    },
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_ROW_COUNT"),
  ],
  [
    "non-array rows",
    (results) => {
      results[1].rows = results[1].rows[0];
      return results;
    },
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_ROWS"),
  ],
  [
    "missing row",
    (results) => {
      results[1].rows = [];
      return results;
    },
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_ROWS_LENGTH"),
  ],
  [
    "extra row",
    (results) => {
      results[3].rows.push(structuredClone(results[3].rows[0]));
      return results;
    },
    hasErrorCode("CONTROL_V6_QUIESCENCE_BATCH_ROWS_LENGTH"),
  ],
  [
    "void clear mismatch",
    (results) => {
      results[0].rows[0].pg_stat_clear_snapshot = null;
      return results;
    },
    z.ZodError,
  ],
]) {
  test(`quiescent capability rejects ${name} before the final custody check`, async () => {
    const value = fixture();
    value.state.transformBatch = transform;

    await assert.rejects(
      fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
      expected,
    );
    assert.equal(value.state.queries.length, 1);
    assert.equal(value.state.ownershipChecks, 1);
  });
}

for (const [field, badValue] of [
  ["mutex", false],
  ["clients", 1],
  ["transactions", 1],
  ["prepared", 1],
  ["maintenance", 1],
  ["clients", "0"],
  ["clients", 2147483648],
  ["mutex", "true"],
  ["untrusted", true],
]) {
  test(`quiescent audit refuses unsafe or malformed ${field}: ${JSON.stringify(badValue)}`, async () => {
    const value = fixture();
    value.state.facts[field] = badValue;
    if (field === "maintenance" && badValue === 1) {
      value.state.facts.maintenanceKinds = [
        { kind: "autovacuum", databaseScope: "current", count: 1 },
      ];
    }

    await assert.rejects(
      fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
      (error) => {
        const conditions = {
          mutex: "CONTROL_V6_QUIESCENCE_MUTEX_LOST",
          clients: "CONTROL_V6_QUIESCENCE_OTHER_CLIENTS",
          transactions: "CONTROL_V6_QUIESCENCE_OTHER_TRANSACTIONS",
          prepared: "CONTROL_V6_QUIESCENCE_PREPARED_TRANSACTIONS",
          maintenance: "CONTROL_V6_QUIESCENCE_MAINTENANCE_ACTIVE",
        };

        if (badValue === false || badValue === 1) {
          assert.equal(error.message.split("\n")[0], conditions[field]);
        } else {
          assert.ok(error instanceof z.ZodError);
        }

        return true;
      },
    );
    assert.equal(value.state.queries.length, 1);
    assert.equal(value.state.ownershipChecks, 1);
  });
}

test("maintenance rejection retains immutable bounded facts without a failure-time query", async () => {
  const value = fixture();
  const groups = [
    { kind: "autovacuum", databaseScope: "current", count: 1 },
    { kind: "parallel", databaseScope: "other", count: 2 },
  ];
  value.state.facts.maintenance = 3;
  value.state.facts.maintenanceKinds = groups;

  await assert.rejects(
    fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
    (error) => {
      assert.ok(error instanceof assert.AssertionError);
      assert.equal(error.message.split("\n")[0], "CONTROL_V6_QUIESCENCE_MAINTENANCE_ACTIVE");
      assert.equal(error.actual, 3);
      assert.equal(error.expected, 0);
      assert.deepEqual(error.maintenanceKinds, groups);
      assert.ok(Object.isFrozen(error.maintenanceKinds));
      assert.ok(error.maintenanceKinds.every(Object.isFrozen));
      assert.equal(Reflect.set(error.maintenanceKinds[0], "count", 0), false);
      return true;
    },
  );

  assert.equal(value.state.queries.length, 1);
  assert.equal(value.state.ownershipChecks, 1);
});

for (const [name, maintenance, groups] of [
  ["mismatched count", 1, []],
  ["unknown worker kind", 1, [{ kind: "private-worker", databaseScope: "current", count: 1 }]],
  ["raw database name", 1, [{ kind: "other", databaseScope: "private-database", count: 1 }]],
  ["zero count", 0, [{ kind: "other", databaseScope: "none", count: 0 }]],
  ["raw query field", 1, [{ kind: "other", databaseScope: "none", count: 1, query: "private" }]],
  [
    "unbounded groups",
    16,
    Array.from({ length: 16 }, () => ({ kind: "other", databaseScope: "none", count: 1 })),
  ],
]) {
  test(`maintenance facts reject ${name}`, async () => {
    const value = fixture();
    value.state.facts.maintenance = maintenance;
    value.state.facts.maintenanceKinds = groups;
    await assert.rejects(
      fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
      z.ZodError,
    );
    assert.equal(value.state.queries.length, 1);
    assert.equal(value.state.ownershipChecks, 1);
  });
}

for (const owner of ["execution", "provider"]) {
  for (const field of ["generations", "operations"]) {
    test(`quiescent audit refuses retained ${owner} ${field}`, async () => {
      const value = fixture();
      value.state[owner][field] = 1;
      await assert.rejects(
        fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
        (error) => {
          const expected =
            owner === "execution"
              ? "CONTROL_V6_EXISTING_OWNERSHIP_NOT_QUIESCENT"
              : "CONTROL_V6_EXISTING_PROVIDER_OWNERSHIP_NOT_QUIESCENT";
          assert.equal(error.message.split("\n")[0], expected);
          return true;
        },
      );
      assert.equal(value.state.queries.length, 1);
      assert.equal(value.state.ownershipChecks, 1);
    });
  }

  test(`empty-schema opt-in refuses retained existing ${owner} ownership`, async () => {
    const value = fixture();
    value.state[owner].operations = 1;

    await assert.rejects(
      fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership, true),
      (error) => {
        const expected =
          owner === "execution"
            ? "CONTROL_V6_EXISTING_OWNERSHIP_NOT_QUIESCENT"
            : "CONTROL_V6_EXISTING_PROVIDER_OWNERSHIP_NOT_QUIESCENT";
        assert.equal(error.message.split("\n")[0], expected);
        return true;
      },
    );
    assert.equal(value.state.queries.length, owner === "execution" ? 2 : 3);
    assert.equal(value.state.queries[0].split(";").length, 2);
    assert.equal(value.state.ownershipChecks, 1);
  });

  for (const [name, row] of [
    ["coerced count", { generations: "0", operations: 0 }],
    ["overflow", { generations: 0, operations: 2147483648 }],
    ["unknown field", { generations: 0, operations: 0, secret: "fixture-only" }],
  ]) {
    test(`quiescent capability rejects ${owner} ownership ${name}`, async () => {
      const value = fixture();
      value.state[owner] = row;

      await assert.rejects(
        fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
        z.ZodError,
      );
      assert.equal(value.state.queries.length, 1);
      assert.equal(value.state.ownershipChecks, 1);
    });
  }
}

test("a malformed later ownership row cannot be hidden by an unsafe census", async () => {
  const value = fixture();
  value.state.facts.mutex = false;
  value.state.provider.secret = "fixture-only";

  await assert.rejects(
    fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
    z.ZodError,
  );
  assert.equal(value.state.queries.length, 1);
  assert.equal(value.state.ownershipChecks, 1);
});

test("only explicitly fresh PG18 permits absence of both control ownership tables", async () => {
  const value = fixture();
  value.state.facts.generations = false;
  value.state.facts.operations = false;
  await fingerprintQuiescenceGuard(value.client, "pg18", value.verifyOwnership, true);
  assert.equal(value.state.queries.length, 1);
  assert.equal(value.state.statements.length, 2);
  assert.equal(value.state.ownershipChecks, 2);

  const installedOnly = fixture();
  installedOnly.state.facts.generations = false;
  installedOnly.state.facts.operations = false;
  await assert.rejects(
    fingerprintQuiescenceGuard(installedOnly.client, "pg18", installedOnly.verifyOwnership),
    { code: "42P01" },
  );
  assert.equal(installedOnly.state.queries.length, 1);
  assert.equal(installedOnly.state.ownershipChecks, 1);

  const control = fixture();
  control.state.facts.generations = false;
  control.state.facts.operations = false;
  await assert.rejects(
    fingerprintQuiescenceGuard(control.client, "control", control.verifyOwnership, true),
    hasErrorCode("CONTROL_V6_QUIESCENT_CONTROL_SCHEMA_MISSING"),
  );
  assert.equal(control.state.queries.length, 1);
  assert.equal(control.state.statements.length, 2);
  assert.equal(control.state.ownershipChecks, 1);

  for (const field of ["generations", "operations"]) {
    const partial = fixture();
    partial.state.facts[field] = false;
    await assert.rejects(
      fingerprintQuiescenceGuard(partial.client, "pg18", partial.verifyOwnership, true),
      hasErrorCode("CONTROL_V6_QUIESCENT_PARTIAL_CONTROL_SCHEMA"),
    );
    assert.equal(partial.state.queries.length, 1);
    assert.equal(partial.state.statements.length, 2);
    assert.equal(partial.state.ownershipChecks, 1);
  }
});

for (const profile of ["control", "pg18"]) {
  test(`${profile} empty-schema opt-in still checks existing ownership after the census`, async () => {
    const value = fixture();
    await fingerprintQuiescenceGuard(value.client, profile, value.verifyOwnership, true);

    assert.equal(value.state.ownershipChecks, 2);
    assert.equal(value.state.queries.length, profile === "control" ? 3 : 2);
    assert.equal(value.state.queries[0].split(";").length, 2);
    assert.equal(value.state.statements.length, profile === "control" ? 4 : 3);
    assert.match(value.state.queries[1], /FROM pqe_control\.generations/u);
    assert.ok(value.state.queries.slice(1).every((sql) => !sql.includes(";")));

    if (profile === "control") {
      assert.match(value.state.queries[2], /FROM pqe_control\.provider_generations/u);
    }
  });
}

test("empty-schema opt-in does not issue conditional ownership reads after an unsafe census", async () => {
  const value = fixture();
  value.state.facts.mutex = false;

  await assert.rejects(
    fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership, true),
    hasErrorCode("CONTROL_V6_QUIESCENCE_MUTEX_LOST"),
  );
  assert.equal(value.state.queries.length, 1);
  assert.equal(value.state.statements.length, 2);
  assert.equal(value.state.ownershipChecks, 1);
});

for (const lostAt of [1, 2]) {
  test(`file guard loss at capability check ${lostAt} preserves the failure`, async () => {
    const value = fixture();
    value.state.failOwnershipAt = lostAt;
    await assert.rejects(
      fingerprintQuiescenceGuard(value.client, "control", value.verifyOwnership),
      (error) => {
        assert.equal(error, value.state.ownershipFailure);
        return true;
      },
    );
    assert.equal(value.state.ownershipChecks, lostAt);
    assert.equal(value.state.queries.length, lostAt === 1 ? 0 : 1);

    if (lostAt === 1) {
      assert.deepEqual(value.state.queries, []);
    }
  });
}

test("missing capability and unknown target fail before query or role/catalog reads", async () => {
  const value = fixture();
  await assert.rejects(fingerprintQuiescenceGuard(value.client, "control", undefined));
  await assert.rejects(fingerprintQuiescenceGuard(value.client, "foreign", value.verifyOwnership));
  await assert.rejects(protectedState(value.client, [], { transactionScope: "quiescent" }));
  assert.deepEqual(value.state.queries, []);
  assert.equal(value.state.ownershipChecks, 0);
});

test("bootstrap final audit reacquires the mutex and binds capability to its fresh client", () => {
  const source = main.toString();
  const start = source.indexOf('stage = "independent_final_absence_state_and_freeze"');
  const final = source.slice(start, source.indexOf('await evidence("final-inventory.json"', start));
  assert.ok(start > 0);
  assert.match(final, /await acquireDatabaseMutex\(connection\.client\)/u);
  assert.match(final, /\.\.\.snapshot\.options/u);
  assert.match(
    final,
    /assertQuiescent: \(client\) =>\s*assertAuditQuiescent\(client, profile, snapshot\.options\.freshPg18\)/u,
  );
  assert.ok(final.indexOf("await acquireDatabaseMutex") < final.indexOf("await protectedState"));
  assert.doesNotMatch(final, /owner\.client/u);
  assert.match(source, /transactionScope: "quiescent"/u);
  assert.match(
    source,
    /if \(!freshPg18\) \{\s*await existingOwnershipQuiescent\(owner\.client, profile\)/u,
  );
});

test("bootstrap diagnostics retain SQLSTATE without messages or statement data", () => {
  const error = new DatabaseError("private SQL and credential payload", 0, "error");
  error.code = "57014";
  error.detail = "secret statement parameters";
  assert.deepEqual(bootstrapFailureFacts(error), { category: "postgresql", sqlState: "57014" });
  assert.equal(JSON.stringify(bootstrapFailureFacts(error)).includes("private"), false);
  assert.deepEqual(bootstrapFailureFacts(new Error("secret upstream body")), {
    category: "unclassified",
  });
});

test("bootstrap schema diagnostics expose bounded allowlisted locations and redact unknown paths", () => {
  const error = new z.ZodError(
    Array.from({ length: 12 }, () => ({
      code: "custom",
      path: ["credential-secret", "row_hash", 3, ...Array(12).fill("secret-value")],
      message: "private provider or database content",
    })),
  );
  const facts = bootstrapFailureFacts(error);
  assert.equal(facts.category, "schema");
  assert.equal(facts.overflow, true);
  assert.equal(facts.issues.length, 8);
  assert.equal(facts.issues[0].path.length, 8);
  assert.deepEqual(facts.issues[0].path.slice(0, 3), ["field", "row_hash", 3]);
  assert.equal(JSON.stringify(facts).includes("secret"), false);
  assert.equal(JSON.stringify(facts).includes("private"), false);
});
