import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import {
  assertControlV6NativeRunner,
  acquireControlV6NativeGuards,
  controlV6NativeArtifactHash,
  isSupportedControlV6NativeRecipe,
} from "../pro/control-v6-native-guards.ts";
import {
  controlOperationV6AttestationSql,
  controlOperationV6Digest,
  controlOperationV6Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import { main, parseControlV6BootstrapOptions } from "../pro/bootstrap-control-v6.mjs";
import {
  bootstrapFunctionContract,
  functionSetGuard,
  installationGuard,
  installationRow,
  installationSeal,
  installationTriggerGuard,
  protectCredentialCreation,
  writerAttestation,
} from "../pro/control-v6-bootstrap-state.mjs";

const componentKinds = [
  "operations_v6",
  "outcome_lookup_v1",
  "operations_v7",
  "outcome_lookup_v2",
  "registered_session_borrow_v1",
  "operations_v8",
  "registered_session_borrow_v2",
];
const additiveKinds = ["operations_v7", "outcome_lookup_v2", "registered_session_borrow_v1"];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const requiredComponents = {
  operations_v7: ["operations_v6", "outcome_lookup_v1"],
  outcome_lookup_v2: ["operations_v6", "outcome_lookup_v1", "operations_v7"],
  registered_session_borrow_v1: [
    "operations_v6",
    "outcome_lookup_v1",
    "operations_v7",
    "outcome_lookup_v2",
  ],
};
const installationLayout = [
  { attname: "version", type: "text", required: true },
  { attname: "digest", type: "text", required: true },
  { attname: "installed_by", type: "name", required: true },
  { attname: "installed_at", type: "timestamp with time zone", required: true },
];

function installationFixture(installedKinds = componentKinds) {
  const contracts = componentKinds.map((kind) => bootstrapFunctionContract(kind));
  const ledgers = {};
  const functions = {};
  const queries = [];

  for (const contract of contracts) {
    const installed = installedKinds.includes(contract.kind);
    functions[contract.kind] = { total: installed ? contract.names.length : 0, unexpected: 0 };

    if (installed) {
      ledgers[contract.ledger] ??= [];
      ledgers[contract.ledger].push({ version: contract.version, digest: contract.digest });
    }
  }

  for (const rows of Object.values(ledgers)) {
    rows.sort((left, right) => left.version.localeCompare(right.version));
  }

  const client = {
    async query(request) {
      const text = typeof request === "string" ? request : request.text;
      const values = typeof request === "string" ? [] : request.values;
      queries.push({ text, values });
      assert.match(text, /^SELECT /u, "INSTALLATION_GUARD_MUST_BE_READ_ONLY");

      if (text.includes("authority_epoch_fence_v1")) {
        const present = functions.operations_v8.total > 0;
        return {
          rows: [{ qualified: text.includes("IS NULL AS qualified") ? !present : present }],
        };
      }
      if (text.includes("FROM pg_proc")) {
        const contract = contracts.find(
          (candidate) => JSON.stringify(candidate.names) === JSON.stringify(values[1]),
        );
        assert.ok(contract, "UNREGISTERED_FUNCTION_SET");

        return { rows: [functions[contract.kind]] };
      }
      if (text === "SELECT to_regclass($1) IS NOT NULL AS present") {
        return { rows: [{ present: Object.hasOwn(ledgers, values[0]) }] };
      }
      if (text.startsWith("SELECT version,digest FROM ")) {
        const ledger = Object.keys(ledgers).find((relation) => text.includes(relation));
        const rows = ledger === undefined ? [] : ledgers[ledger];

        return {
          rows: structuredClone(
            text.includes("WHERE version=$1")
              ? rows.filter((row) => row.version === values[0])
              : rows,
          ),
        };
      }
      if (text.startsWith("SELECT a.attname")) {
        return { rows: installationLayout };
      }
      if (text.startsWith("SELECT c.relowner=")) {
        return { rows: [{ qualified: true }] };
      }

      throw new Error("UNEXPECTED_INSTALLATION_GUARD_QUERY");
    },
  };

  return { client, ledgers, functions, queries };
}

function sealFixture(kind) {
  const component = bootstrapFunctionContract(kind);
  const state = {
    installation: [
      {
        version: component.version,
        digest: component.digest,
        tuple_digest: hash("complete-ledger-tuple-xmin-ctid"),
      },
    ],
    functions: [...component.signatures]
      .sort((left, right) => left.localeCompare(right))
      .map((signature) => ({ signature, digest: hash(signature) })),
    queries: [],
  };
  const client = {
    async query(request) {
      state.queries.push(request);
      assert.match(request.text, /^SELECT /u);

      if (request.text.includes("pg_catalog.record_send")) {
        assert.ok(request.text.includes(`FROM ${component.ledger} t`));
        assert.match(request.text, /record_send\(ROW\(t\.xmin,t\.ctid,t\)\)/u);
        assert.match(request.text, /WHERE t\.version=\$1 AND t\.digest=\$2 LIMIT 2/u);
        assert.deepEqual(request.values, [component.version, component.digest]);

        return { rows: structuredClone(state.installation) };
      }

      assert.match(request.text, /FROM unnest\(\$1::text\[\]\)/u);
      assert.match(request.text, /JOIN pg_proc p ON p\.oid=to_regprocedure\(e\.signature\)/u);
      assert.match(
        request.text,
        /'xmin',p\.xmin::text,'ctid',p\.ctid::text,'row',row_to_json\(p\)/u,
      );
      assert.deepEqual(request.values, [component.signatures]);

      return { rows: structuredClone(state.functions) };
    },
  };

  return { client, state };
}

test("installation hook guard rejects event triggers and triggers or rules on either fixed ledger", async () => {
  const ledgers = [
    "pqe_control.operation_function_installations",
    "pqe_control.outcome_lookup_installations",
  ];
  const scenarios = [
    { name: "empty hook catalogs", events: [], triggers: [], rules: [], accepted: true },
    {
      name: "unrelated table hooks",
      events: [],
      triggers: ["catalog.products"],
      rules: ["pqe_control.generations"],
      accepted: true,
    },
    {
      name: "disabled event trigger",
      events: [{ enabled: "D" }],
      triggers: [],
      rules: [],
      accepted: false,
    },
    ...ledgers.flatMap((ledger) => [
      { name: `trigger on ${ledger}`, events: [], triggers: [ledger], rules: [], accepted: false },
      { name: `rule on ${ledger}`, events: [], triggers: [], rules: [ledger], accepted: false },
    ]),
  ];

  for (const scenario of scenarios) {
    const client = {
      async query(request) {
        assert.deepEqual(request.values, ledgers);
        assert.match(request.text, /NOT EXISTS\(SELECT 1 FROM pg_event_trigger\)/u);
        assert.match(
          request.text,
          /pg_trigger WHERE tgrelid IN\(to_regclass\(\$1\)::oid,to_regclass\(\$2\)::oid\)/u,
        );
        assert.match(
          request.text,
          /pg_rewrite WHERE ev_class IN\(to_regclass\(\$1\)::oid,to_regclass\(\$2\)::oid\)/u,
        );
        assert.doesNotMatch(request.text, /tgenabled|evtenabled|tgisinternal/u);

        return {
          rows: [
            {
              event_triggers_absent: scenario.events.length === 0,
              ledger_triggers_absent: !scenario.triggers.some((relation) =>
                ledgers.includes(relation),
              ),
              ledger_rules_absent: !scenario.rules.some((relation) => ledgers.includes(relation)),
            },
          ],
        };
      },
    };

    if (scenario.accepted) {
      await installationTriggerGuard(client);
    } else {
      await assert.rejects(
        installationTriggerGuard(client),
        /CONTROL_V6_INSTALLATION_HOOKS_PRESENT/u,
        scenario.name,
      );
    }
  }

  await assert.rejects(
    installationTriggerGuard({
      query: async () => ({
        rows: [
          { event_triggers_absent: true, ledger_triggers_absent: null, ledger_rules_absent: true },
        ],
      }),
    }),
    /CONTROL_V6_INSTALLATION_HOOKS_PRESENT/u,
  );
});

for (const [kind, functionCount] of [
  ["operations_v7", 5],
  ["outcome_lookup_v2", 1],
  ["registered_session_borrow_v1", 1],
]) {
  test(`${kind} seal reads exactly one version tuple and its bounded complete function facts`, async () => {
    const value = sealFixture(kind);
    assert.equal(value.state.functions.length, functionCount);

    const first = await installationSeal(value.client, kind);
    const second = await installationSeal(value.client, kind);

    assert.deepEqual(first, {
      installation: value.state.installation[0],
      functions: value.state.functions,
    });
    assert.deepEqual(second, first);
    assert.equal(value.state.queries.length, 4);
    assert.ok(value.state.queries.every((query) => query.text.startsWith("SELECT ")));

    value.state.installation[0].tuple_digest = hash("different-server-row-xmin-or-ctid");
    const changedTuple = await installationSeal(value.client, kind);
    assert.notDeepEqual(changedTuple.installation, first.installation);
    assert.deepEqual(changedTuple.functions, first.functions);

    value.state.functions[0].digest = hash("different-proc-row-xmin-ctid-body-or-acl");
    const changedFunction = await installationSeal(value.client, kind);
    assert.notDeepEqual(changedFunction.functions, first.functions);
  });

  test(`${kind} seal rejects missing, duplicate, wrong-version and malformed installation tuples before function reads`, async () => {
    const valid = sealFixture(kind).state.installation[0];

    for (const rows of [
      [],
      [valid, valid],
      [{ ...valid, version: "unrecognized-version" }],
      [{ ...valid, digest: "0".repeat(64) }],
      [{ ...valid, tuple_digest: null }],
      [{ ...valid, tuple_digest: "f".repeat(63) }],
      [{ ...valid, raw_tuple: "must-not-be-returned" }],
    ]) {
      const value = sealFixture(kind);
      value.state.installation = rows;

      await assert.rejects(installationSeal(value.client, kind));
      assert.equal(value.state.queries.length, 1);
    }
  });

  test(`${kind} seal rejects missing, extra, foreign or malformed function facts`, async () => {
    const valid = sealFixture(kind).state.functions;
    const foreign = { signature: "pqe_control.foreign_function(uuid)", digest: hash("foreign") };
    const cases = [
      valid.slice(1),
      [...valid, foreign],
      [foreign, ...valid.slice(1)],
      [{ ...valid[0], digest: null }, ...valid.slice(1)],
      [{ ...valid[0], digest: "invalid" }, ...valid.slice(1)],
      [{ ...valid[0], prosrc: "must-not-be-returned" }, ...valid.slice(1)],
    ];

    if (functionCount > 1) {
      cases.push([valid[0], valid[0], ...valid.slice(2)]);
    }

    for (const rows of cases) {
      const value = sealFixture(kind);
      value.state.functions = rows;

      await assert.rejects(installationSeal(value.client, kind));
    }
  });
}

test("bootstrap keeps full preservation scans outside its unchanged bounded write transaction", () => {
  const source = main.toString();
  const begins = [...source.matchAll(/await owner\.client\.query\("BEGIN"\)/gu)];
  const commits = [...source.matchAll(/await owner\.client\.query\("COMMIT"\)/gu)];
  assert.equal(begins.length, 1);
  assert.equal(commits.length, 1);
  assert.ok(begins[0].index < commits[0].index);
  const before = source.slice(0, begins[0].index);
  const transaction = source.slice(begins[0].index, commits[0].index);
  const after = source.slice(commits[0].index);

  assert.doesNotMatch(
    transaction,
    /\b(?:protectedState|pg18BaselineGuard|sourceManifest|targetGuard|noPeers|verifyGuards|evidence)\s*\(/u,
  );
  assert.match(transaction, /installationSeal\(owner\.client, component\.kind\)/u);
  assert.match(transaction, /IN SHARE MODE/u);
  assert.match(transaction, /installationTriggerGuard\(owner\.client\)/u);
  assert.match(before, /const before = await protectedState\(owner\.client, relations,/u);
  assert.match(
    after,
    /assert\.deepEqual\(\s*await protectedState\(owner\.client, relations, \{\s*\.\.\.snapshotOptions,\s*assertQuiescent: \(client\) => assertAuditQuiescent\(client, profile, freshPg18\),\s*\}\),\s*before,\s*"CONTROL_V6_POST_COMMIT_PROTECTED_STATE_CHANGED"/u,
  );
  assert.match(
    after,
    /assert\.deepEqual\(\s*await protectedState\(connection\.client, snapshot\.relations, \{\s*\.\.\.snapshot\.options,\s*assertQuiescent: \(client\) =>\s*assertAuditQuiescent\(client, profile, snapshot\.options\.freshPg18\),\s*\}\),\s*snapshot\.before,\s*"CONTROL_V6_FINAL_PROTECTED_STATE_CHANGED"/u,
  );
  assert.match(
    after,
    /assert\.deepEqual\(\s*await installationSeal\(owner\.client, component\.kind\),\s*sealedInstallation,/u,
  );
  assert.match(
    after,
    /assert\.deepEqual\(\s*await installationSeal\(connection\.client, component\.kind\),\s*snapshot\.seal,/u,
  );
  for (const [pattern, expected] of [
    [/\bstatement_timeout:\s*(\d+)\b/gu, "2000"],
    [/\bquery_timeout:\s*(\d+)\b/gu, "3000"],
    [/\block_timeout=(\d+)\b/gu, "500"],
    [/\bidle_in_transaction_session_timeout=(\d+)\b/gu, "2000"],
    [/\btransaction_timeout=(\d+)\b/gu, "10000"],
  ]) {
    assert.deepEqual(
      [...source.matchAll(pattern)].map((match) => match[1]),
      [expected],
    );
  }
  assert.doesNotMatch(
    transaction,
    /(?:SET(?:\s+LOCAL)?\s+|set_config\(['"])(?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout)/iu,
  );
});

test("native completed history accepts the canonical recipe and only the exact retained lookup receipt", () => {
  assert.equal(
    controlV6NativeArtifactHash,
    "bd2b85bd6887e89031e5429846d589f7f70c018f5cda4f9f521007c20ad82bc2",
  );
  const retained = {
    target: "control-pg17",
    artifactHash: "49cb61217d9e768d5602aee4f3ecf5111a86a6d9998bee6176b3d96728b25048",
    receiptSha256: "6f7304c47d27cf68fa8ab2b5a658358c603ef52d64a73d33039d75a52c511cd4",
  };
  assert.equal(isSupportedControlV6NativeRecipe(retained), true);

  for (const target of ["control-pg17", "pg18-control-only"]) {
    assert.equal(
      isSupportedControlV6NativeRecipe({
        target,
        artifactHash: controlV6NativeArtifactHash,
        receiptSha256: "a".repeat(64),
      }),
      true,
    );
  }

  for (const changed of [
    { ...retained, target: "pg18-control-only" },
    { ...retained, artifactHash: "a".repeat(64) },
    { ...retained, receiptSha256: "a".repeat(64) },
    { ...retained, receiptSha256: retained.receiptSha256.slice(1) },
    { ...retained, receiptSha256: retained.receiptSha256.toUpperCase() },
  ]) {
    assert.equal(isSupportedControlV6NativeRecipe(changed), false);
  }
});

test("v6 bootstrap modes keep default verification and scoped provisioning separate", () => {
  assert.deepEqual(parseControlV6BootstrapOptions([]), { install: false, provisionPg18: false });
  assert.deepEqual(parseControlV6BootstrapOptions(["--install"]), {
    install: true,
    provisionPg18: false,
  });
  assert.deepEqual(parseControlV6BootstrapOptions(["--install", "--provision-pg18-control-only"]), {
    install: true,
    provisionPg18: true,
  });
  for (const args of [
    ["--provision-pg18-control-only"],
    ["--install", "--force"],
    ["--install", "--target", "rc4"],
    ["--install", "--target", "rc5"],
    ["--install", "--install"],
    ["--reset"],
  ]) {
    assert.throws(() => parseControlV6BootstrapOptions(args), /CONTROL_V6_EXPLICIT_MODE_REQUIRED/u);
  }
});

test("v6 bootstrap rejects a foreign overload or partial function installation", async () => {
  for (const row of [
    { total: 5, unexpected: 1 },
    { total: 3, unexpected: 0 },
    { total: 4, unexpected: 1 },
  ]) {
    const client = { query: async () => ({ rows: [row] }) };
    await assert.rejects(functionSetGuard(client, true), /CONTROL_V6_FUNCTION_COLLISION/u);
  }
  await functionSetGuard({ query: async () => ({ rows: [{ total: 4, unexpected: 0 }] }) }, true);
  await assert.rejects(
    functionSetGuard({ query: async () => ({ rows: [{ total: 1, unexpected: 1 }] }) }, false),
    /CONTROL_V6_FUNCTION_COLLISION/u,
  );
});

test("v6 bootstrap cannot accept an installed ledger with a conflicting digest", async () => {
  let calls = 0;
  const client = {
    async query() {
      calls++;
      if (calls === 1) {
        return { rows: [{ total: 4, unexpected: 0 }] };
      }
      return { rows: [{ version: controlOperationV6Version, digest: "0".repeat(64) }] };
    },
  };
  assert.notEqual(controlOperationV6Digest, "0".repeat(64));
  await assert.rejects(installationGuard(client), /CONTROL_V6_INSTALLATION_CONFLICT/u);
  assert.equal(calls, 2);
});

for (const kind of additiveKinds) {
  test(`${kind} never queries a missing ledger or accepts unconfirmed ledger presence`, async () => {
    const value = installationFixture([]);

    assert.equal(await installationRow(value.client, kind), false);
    assert.equal(value.queries.length, 1);

    await assert.rejects(
      installationRow({ query: async () => ({ rows: [{ present: null }] }) }, kind),
      /CONTROL_V6_INSTALLATION_PRESENCE_UNCONFIRMED/u,
    );
  });

  test(`${kind} installation presence requires its exact version rather than a shared ledger`, async () => {
    const value = installationFixture(["operations_v6", "outcome_lookup_v1"]);
    const component = bootstrapFunctionContract(kind);

    assert.ok(Object.hasOwn(value.ledgers, component.ledger));
    assert.equal(await installationRow(value.client, kind), false);
    const selected = value.queries.find((query) => query.text.includes("WHERE version=$1"));
    assert.deepEqual(selected.values, [component.version]);

    value.ledgers[component.ledger].push({ version: component.version, digest: component.digest });
    assert.equal(await installationRow(value.client, kind), true);
    const inserted = value.ledgers[component.ledger].at(-1);
    assert.ok(inserted);
    inserted.digest = "0".repeat(64);
    await assert.rejects(installationRow(value.client, kind), /CONTROL_V6_INSTALLATION_CONFLICT/u);
  });

  test(`${kind} installation is repeatable without writing or rewriting shared history`, async () => {
    const value = installationFixture();
    const before = structuredClone(value.ledgers);

    await installationGuard(value.client, kind);
    await installationGuard(value.client, kind);

    assert.deepEqual(value.ledgers, before);
    assert.ok(value.queries.every((query) => query.text.startsWith("SELECT ")));
  });

  test(`${kind} rejects a partial installation, overload and leftover unregistered function`, async () => {
    const component = bootstrapFunctionContract(kind);

    for (const result of [
      { total: component.names.length - 1, unexpected: 0 },
      { total: component.names.length + 1, unexpected: 1 },
      { total: component.names.length, unexpected: 1 },
    ]) {
      await assert.rejects(
        functionSetGuard({ query: async () => ({ rows: [result] }) }, true, kind),
        /CONTROL_V6_FUNCTION_COLLISION/u,
      );
    }

    await assert.rejects(
      functionSetGuard(
        { query: async () => ({ rows: [{ total: 1, unexpected: 0 }] }) },
        false,
        kind,
      ),
      /CONTROL_V6_FUNCTION_COLLISION/u,
    );
  });

  for (const prerequisite of requiredComponents[kind]) {
    test(`${kind} rejects missing prerequisite ${prerequisite}`, async () => {
      const value = installationFixture(
        componentKinds.filter((candidate) => candidate !== prerequisite),
      );

      await assert.rejects(
        installationGuard(value.client, kind),
        /CONTROL_V6_INSTALLATION_PREREQUISITE_MISSING/u,
      );
    });
  }

  test(`${kind} rejects unknown, duplicate and conflicting shared-ledger rows`, async () => {
    const component = bootstrapFunctionContract(kind);

    for (const extra of [
      { version: "unrecognized-installation", digest: "1".repeat(64) },
      { version: component.version, digest: component.digest },
      { version: component.version, digest: "0".repeat(64) },
    ]) {
      const value = installationFixture();
      value.ledgers[component.ledger].push(extra);
      value.ledgers[component.ledger].sort((left, right) =>
        left.version.localeCompare(right.version),
      );

      await assert.rejects(
        installationGuard(value.client, kind),
        /CONTROL_V6_INSTALLATION_CONFLICT/u,
      );
    }
  });

  test(`${kind} rejects provisioning and target overrides before native bootstrap I/O`, async () => {
    await assert.rejects(
      main(["--install", "--provision-pg18-control-only"], kind),
      /CONTROL_OUTCOME_LOOKUP_REQUIRES_EXISTING_V6/u,
    );

    for (const args of [
      ["--install", "--target", "candidate-20261029-rc8"],
      ["--install", "--database-url", "postgres://127.0.0.1/foreign"],
      ["--install", "--adopt-credentials"],
    ]) {
      await assert.rejects(main(args, kind), /CONTROL_V6_EXPLICIT_MODE_REQUIRED/u);
    }
  });
}

test("additive installation rejects a mismatched prerequisite digest", async () => {
  for (const [kind, prerequisite] of [
    ["operations_v7", "outcome_lookup_v1"],
    ["outcome_lookup_v2", "operations_v7"],
  ]) {
    const value = installationFixture();
    const required = bootstrapFunctionContract(prerequisite);
    const installation = value.ledgers[required.ledger].find(
      (row) => row.version === required.version,
    );
    assert.ok(installation);
    installation.digest = "0".repeat(64);

    await assert.rejects(
      installationGuard(value.client, kind),
      /CONTROL_V6_INSTALLATION_CONFLICT/u,
    );
  }
});

test("bootstrap rejects every non-rc7 selection before entering native preflight", async () => {
  const previous = process.env.PQE_PRO_QUALIFICATION_SET;

  try {
    for (const selection of [
      undefined,
      "component",
      "candidate-20261029-rc6",
      "candidate-20261029-rc8",
    ]) {
      if (selection === undefined) {
        delete process.env.PQE_PRO_QUALIFICATION_SET;
      } else {
        process.env.PQE_PRO_QUALIFICATION_SET = selection;
      }

      for (const kind of additiveKinds) {
        await assert.rejects(main(["--install"], kind), /CONTROL_V6_EXACT_RC7_REQUIRED/u);
      }
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PQE_PRO_QUALIFICATION_SET;
    } else {
      process.env.PQE_PRO_QUALIFICATION_SET = previous;
    }
  }
});

test("rc7 profile factory retains the exact existing cluster, port and private root bindings", async () => {
  const previous = process.env.PQE_PRO_QUALIFICATION_SET;

  try {
    process.env.PQE_PRO_QUALIFICATION_SET = "candidate-20261029-rc7";
    const { profileTarget } = await import("../pro/profiles.mjs?bootstrap-v7-target-contract");

    for (const [name, id, port] of [
      ["control", "24dc324b-e641-4987-94a5-f220604f3967", 59332],
      ["pg18", "f7874d79-8f65-41a8-ba36-ddc0347fb9a8", 58332],
      ["pg17", "b057b18b-12c4-4628-b5a5-f52eea8019ac", 57332],
    ]) {
      const target = profileTarget(name);
      assert.equal(target.qualificationSet, "candidate-20261029-rc7");
      assert.equal(target.id, id);
      assert.equal(target.port, port);
      assert.equal(target.directory, resolve(".runtime/candidate-20261029-rc7/profiles", name));
      assert.match(target.image, /^postgres@sha256:[a-f0-9]{64}$/u);
      assert.ok(Object.isFrozen(target));
    }

    for (const name of ["rc8", "foreign", "../control"]) {
      assert.throws(() => profileTarget(name), /UNKNOWN_PRO_PROFILE/u);
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PQE_PRO_QUALIFICATION_SET;
    } else {
      process.env.PQE_PRO_QUALIFICATION_SET = previous;
    }
  }
});

test("v6 bootstrap requires the actual writer identity before executing canonical attestation", async () => {
  const queries = [];
  const client = {
    async query(input) {
      queries.push(input);
      return { rows: [{ role: "pqe_pro_owner" }] };
    },
  };
  await assert.rejects(writerAttestation(client), /CONTROL_V6_ATTESTATION_ROLE/u);
  assert.equal(queries.length, 1);
});

test("v6 writer attestation uses the canonical SQL and rejects a NULL qualification result", async () => {
  for (const qualified of [null, false]) {
    let calls = 0;
    const client = {
      async query(input) {
        calls++;
        if (calls === 1) {
          return { rows: [{ role: "pqe_control_writer_1" }] };
        }
        assert.equal(input.text, controlOperationV6AttestationSql);
        assert.equal(input.values[0], controlOperationV6Version);
        assert.equal(input.values[1], controlOperationV6Digest);
        return { rows: [{ qualified }] };
      },
    };
    await assert.rejects(writerAttestation(client), /CONTROL_V6_WRITER_ATTESTATION_FAILED/u);
  }
});

test("v6 credential creation requires confirmed local logging suppression and SCRAM", async () => {
  for (const confirmed of [false, true]) {
    const client = {
      async query(input) {
        assert.match(input.text, /set_config\(name,value,true\)/u);
        const [names, values] = input.values;
        const settings = names.map((name, index) => ({ name, value: values[index] }));
        assert.ok(settings.some(({ name, value }) => name === "log_statement" && value === "none"));
        assert.ok(
          settings.some(
            ({ name, value }) => name === "log_min_error_statement" && value === "panic",
          ),
        );
        assert.ok(
          settings.some(
            ({ name, value }) => name === "log_parameter_max_length_on_error" && value === "0",
          ),
        );
        assert.ok(
          settings.some(
            ({ name, value }) => name === "password_encryption" && value === "scram-sha-256",
          ),
        );
        return { rows: confirmed ? settings : settings.slice(0, -1) };
      },
    };
    if (confirmed) {
      await protectCredentialCreation(client);
    } else {
      await assert.rejects(
        protectCredentialCreation(client),
        /CONTROL_V6_CREDENTIAL_LOGGING_OR_ENCRYPTION_UNCONFIRMED/u,
      );
    }
  }
});

for (const suite of ["foreign", "control", "control-lookup", "../control-lookup-settlement"]) {
  test(`native ownership guards reject an unregistered suite before any I/O: ${suite}`, async () => {
    await assert.rejects(assertControlV6NativeRunner(suite));
    await assert.rejects(
      acquireControlV6NativeGuards("11111111-1111-4111-8111-111111111111", suite),
    );
  });
}
