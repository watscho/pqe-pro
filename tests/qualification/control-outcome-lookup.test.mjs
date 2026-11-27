import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { controlFunctionAttestationSql } from "../../src/execution/infrastructure/coordination/function-attestation.ts";
import {
  controlOperationV6Digest,
  controlOperationV6InstallSql,
  controlOperationV6Definitions,
  controlOperationV6AttestationSql,
  controlOperationV6Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  controlOutcomeLookupVersion,
  controlOutcomeLookupDigest,
  controlOutcomeLookupDefinitions,
  controlOutcomeLookupAttestationSql,
  controlOutcomeLookupLedger,
  controlOutcomeLookupInstallSql,
} from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import {
  bootstrapFunctionContract,
  functionSetGuard,
  installationGuard,
  writerAttestation,
} from "../pro/control-v6-bootstrap-state.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

test("lookup composition preserves the frozen v6 DDL, definitions and attestation byte-for-byte", () => {
  assert.equal(
    controlOperationV6Digest,
    "2de19c36191ef29d00acd82fc8b51cd83d982adacd5996cefa21d0a7418fe219",
  );
  assert.equal(
    hash(controlOperationV6InstallSql),
    "1577f0947b9d88bbeaaea93ab990193aed575e75d854fbd01452cc8868efeafd",
  );
  assert.equal(
    hash(controlOperationV6AttestationSql),
    "642805f076c766d97dd30b00e45eb7170308107fe5d090a1a5672aa92e1dfb50",
  );
  assert.equal(
    hash(JSON.stringify(controlOperationV6Definitions)),
    "2bbd1219c89f568235989ecbb413ed4950c26668e8afc93083ffc140fa5a3e94",
  );
});

test("lookup v1 retains its frozen DDL digest and exact installation record", () => {
  const frozenDigest = "4bbba5424bb4ba0f95741b1fb6869ba89b77ff3b48db8e8afb2ff29861d89681";
  const record = `\nINSERT INTO pqe_control.outcome_lookup_installations(version,digest)\nVALUES('pro-control-outcome-lookup-v1','${frozenDigest}');\n`;

  assert.equal(controlOutcomeLookupDigest, frozenDigest);
  assert.ok(controlOutcomeLookupInstallSql.endsWith(record));
  assert.equal(hash(controlOutcomeLookupInstallSql.slice(0, -record.length)), frozenDigest);
});

test("bootstrap selects five fixed immutable components without accepting arbitrary tables or functions", () => {
  for (const name of [
    "operations_v6",
    "outcome_lookup_v1",
    "operations_v7",
    "outcome_lookup_v2",
    "registered_session_borrow_v1",
  ]) {
    const contract = bootstrapFunctionContract(name);
    assert.ok(Object.isFrozen(contract));
    assert.ok(Object.isFrozen(contract.names));
    assert.ok(Object.isFrozen(contract.signatures));
    assert.ok(Object.isFrozen(contract.prerequisites));
    assert.equal(contract.kind, name);
  }
  for (const invalid of [
    "foreign",
    "pqe_control.other",
    {},
    null,
    "outcome_lookup_v1; DROP SCHEMA public",
  ]) {
    assert.throws(() => bootstrapFunctionContract(invalid));
    assert.throws(() => controlFunctionAttestationSql(invalid));
  }
  assert.equal(bootstrapFunctionContract().ledger, "pqe_control.operation_function_installations");
});

for (const [kind, prerequisites, names, ledger] of [
  [
    "operations_v7",
    ["operations_v6", "outcome_lookup_v1"],
    [
      "command_lock_v1",
      "operation_context_v7",
      "operation_begin_v7",
      "operation_acquired_v7",
      "operation_settle_v7",
    ],
    "pqe_control.operation_function_installations",
  ],
  [
    "outcome_lookup_v2",
    ["operations_v6", "outcome_lookup_v1", "operations_v7"],
    ["outcome_lookup_v2"],
    "pqe_control.outcome_lookup_installations",
  ],
  [
    "registered_session_borrow_v1",
    ["operations_v6", "outcome_lookup_v1", "operations_v7", "outcome_lookup_v2"],
    ["operation_begin_registered_v1"],
    "pqe_control.operation_function_installations",
  ],
]) {
  test(`${kind} installs only its additive functions and one version in the existing ledger`, () => {
    const component = bootstrapFunctionContract(kind);
    let ddl = component.installSql;

    assert.equal(component.existingOnly, true);
    assert.equal(component.ledger, ledger);
    assert.deepEqual(component.prerequisites, prerequisites);
    assert.deepEqual(component.names, names);
    assert.deepEqual(
      component.definitions.map((definition) => definition.signature.split("(", 1)[0]).sort(),
      names.map((name) => `pqe_control.${name}`).sort(),
    );
    const installationSignatures = names.map((name) =>
      component.signatures.find((signature) => signature.startsWith(`pqe_control.${name}(`)),
    );

    // Inspect owner-level DDL without treating the function bodies' business SQL as DDL.
    for (const definition of component.definitions) {
      assert.ok(ddl.includes(definition.body));
      ddl = ddl.replace(definition.body, "");
    }

    const createdFunctions = Array.from(
      ddl.matchAll(/CREATE FUNCTION (pqe_control\.[a-z0-9_]+)\(/gu),
      (match) => match[1],
    );
    assert.deepEqual(
      createdFunctions,
      names.map((name) => `pqe_control.${name}`),
    );
    assert.doesNotMatch(
      ddl,
      /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|SCHEMA|ROLE|USER|DATABASE)\b|\bPASSWORD\b|\b(?:UPDATE|DELETE|TRUNCATE)\b/u,
    );
    assert.deepEqual(
      Array.from(ddl.matchAll(/INSERT INTO ([a-z_]+\.[a-z_]+)/gu), (match) => match[1]),
      [ledger],
    );
    assert.ok(ddl.includes(`VALUES('${component.version}','${component.digest}')`));
    assert.deepEqual(
      Array.from(ddl.matchAll(/GRANT ([A-Z]+) ON FUNCTION ([^;]+) TO ([a-z_]+);/gu), (match) => [
        match[1],
        match[2],
        match[3],
      ]),
      installationSignatures.map((signature) => ["EXECUTE", signature, "pqe_control_writer"]),
    );
    assert.deepEqual(
      Array.from(
        ddl.matchAll(/REVOKE ALL ON FUNCTION ([^;]+) FROM PUBLIC;/gu),
        (match) => match[1],
      ),
      installationSignatures,
    );

    for (const legacyKind of ["operations_v6", "outcome_lookup_v1"]) {
      for (const legacyName of bootstrapFunctionContract(legacyKind).names) {
        assert.equal(ddl.includes(`pqe_control.${legacyName}(`), false);
      }
    }
  });
}

test("lookup function collision and overload fail the same bounded guard as v6", async () => {
  for (const row of [
    { total: 2, unexpected: 1 },
    { total: 0, unexpected: 0 },
    { total: 1, unexpected: 1 },
  ]) {
    await assert.rejects(
      functionSetGuard({ query: async () => ({ rows: [row] }) }, true, "outcome_lookup_v1"),
      /CONTROL_V6_FUNCTION_COLLISION/u,
    );
  }
  await functionSetGuard(
    {
      query: async (query) => {
        assert.deepEqual(query.values[1], ["outcome_lookup_v1"]);
        assert.equal(query.values[0].length, 1);

        return { rows: [{ total: 1, unexpected: 0 }] };
      },
    },
    true,
    "outcome_lookup_v1",
  );
});

test("lookup installation rejects conflicting ledger history without adopting or rewriting it", async () => {
  let calls = 0;
  const client = {
    query: async () => {
      calls++;

      return {
        rows:
          calls === 1
            ? [{ total: 1, unexpected: 0 }]
            : [{ version: controlOutcomeLookupVersion, digest: "0".repeat(64) }],
      };
    },
  };
  await assert.rejects(
    installationGuard(client, "outcome_lookup_v1"),
    /CONTROL_V6_INSTALLATION_CONFLICT/u,
  );
  assert.equal(calls, 2);
});

test("lookup installation checks its exact ledger columns and least-privilege ACL", async () => {
  const layout = [
    { attname: "version", type: "text", required: true },
    { attname: "digest", type: "text", required: true },
    { attname: "installed_by", type: "name", required: true },
    { attname: "installed_at", type: "timestamp with time zone", required: true },
  ];
  const client = {
    query: async (input) => {
      if (typeof input !== "string") {
        if (input.text === "SELECT to_regclass($1) IS NOT NULL AS present") {
          assert.deepEqual(input.values, ["pqe_control.operation_function_installations"]);

          return { rows: [{ present: true }] };
        }
        if (input.text.includes("WHERE version=$1")) {
          assert.deepEqual(input.values, [controlOperationV6Version]);

          return {
            rows: [{ version: controlOperationV6Version, digest: controlOperationV6Digest }],
          };
        }

        return {
          rows: [{ total: input.values[1][0] === "outcome_lookup_v1" ? 1 : 0, unexpected: 0 }],
        };
      }
      assert.ok(input.includes(controlOutcomeLookupLedger));
      if (input.startsWith("SELECT version,digest")) {
        return {
          rows: [{ version: controlOutcomeLookupVersion, digest: controlOutcomeLookupDigest }],
        };
      }
      if (input.startsWith("SELECT a.attname")) {
        return { rows: layout };
      }

      return { rows: [{ qualified: true }] };
    },
  };
  await installationGuard(client, "outcome_lookup_v1");
});

test("lookup attestation uses the writer role and its own exact SQL and definitions", async () => {
  let calls = 0;
  const client = {
    query: async (input) => {
      calls++;
      if (typeof input === "string") {
        return { rows: [{ role: "pqe_control_writer_1" }] };
      }
      assert.equal(input.text, controlOutcomeLookupAttestationSql);
      assert.deepEqual(input.values, [
        controlOutcomeLookupVersion,
        controlOutcomeLookupDigest,
        JSON.stringify(controlOutcomeLookupDefinitions),
      ]);

      return { rows: [{ qualified: true }] };
    },
  };
  await writerAttestation(client, "outcome_lookup_v1");
  assert.equal(calls, 2);
  await assert.rejects(
    writerAttestation(
      { query: async () => ({ rows: [{ role: "pqe_pro_owner" }] }) },
      "outcome_lookup_v1",
    ),
    /CONTROL_V6_ATTESTATION_ROLE/u,
  );
});

test("lookup attestation cannot treat a NULL qualification as a successful installation", async () => {
  const client = {
    query: async (input) => ({
      rows: typeof input === "string" ? [{ role: "pqe_control_writer_1" }] : [{ qualified: null }],
    }),
  };
  await assert.rejects(
    writerAttestation(client, "outcome_lookup_v1"),
    /CONTROL_V6_WRITER_ATTESTATION_FAILED/u,
  );
});

for (const kind of ["operations_v7", "outcome_lookup_v2", "registered_session_borrow_v1"]) {
  test(`${kind} writer attestation binds its exact digest and complete registered definitions`, async () => {
    const component = bootstrapFunctionContract(kind);
    const expectedCount = kind === "operations_v7" ? 5 : 1;

    assert.equal(component.definitions.length, expectedCount);

    for (const qualified of [true, false, null]) {
      const client = {
        async query(input) {
          if (typeof input === "string") {
            return { rows: [{ role: "pqe_control_writer_1" }] };
          }

          assert.equal(input.text, controlFunctionAttestationSql(kind));
          assert.deepEqual(input.values, [
            component.version,
            component.digest,
            JSON.stringify(component.definitions),
          ]);

          return { rows: [{ qualified }] };
        },
      };

      if (qualified === true) {
        await writerAttestation(client, kind);
      } else {
        await assert.rejects(
          writerAttestation(client, kind),
          /CONTROL_V6_WRITER_ATTESTATION_FAILED/u,
        );
      }
    }

    await assert.rejects(
      writerAttestation({ query: async () => ({ rows: [{ role: "pqe_pro_owner" }] }) }, kind),
      /CONTROL_V6_ATTESTATION_ROLE/u,
    );
  });
}
