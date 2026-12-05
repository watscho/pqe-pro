import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  controlCommandSchema,
  operationReceiptSchema,
} from "../../src/execution/domain/control-contracts.ts";
import {
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV1Digest,
  registeredSessionBorrowV1Signature,
  registeredSessionBorrowV1InstallSql,
  registeredSessionBorrowV1Definitions,
  registeredSessionBorrowV1AttestationSql,
  registeredSessionBorrowV1Query,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";
import {
  controlOperationV7InstallSql,
  controlOperationV7Definitions,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import { bootstrapFunctionContract } from "../pro/control-v6-bootstrap-state.mjs";
import { skipWithoutReferenceEvidence } from "./reference-evidence.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const component = bootstrapFunctionContract("registered_session_borrow_v1");
const body = registeredSessionBorrowV1Definitions[0].body;

test("RSC1 historical source binding and immutable legacy V7 contracts remain exact", async (t) => {
  // Hashes are from the completed 56aff control witness manifest, not regenerated expectations.
  const manifest = new URL(
    "../../docs/evidence/pro/2026-10-30T08-24-14.451Z-performance-pg17-control-witness/manifest.json",
    import.meta.url,
  );
  const expected = [
    [
      "src/execution/infrastructure/coordination/operation-functions.ts",
      "76f3d33b9d42b950985f25d5832641f51290b09981a528c6e52eb4c3ddb4cf40",
    ],
    [
      "src/execution/infrastructure/coordination/outcome-lookup-function.ts",
      "94adf589eaa007e259f59901c6b7f13fc6e87547b1cae6a8daef0567e2151180",
    ],
  ];
  for (const [path, digest] of expected) {
    if (path.endsWith("outcome-lookup-function.ts")) {
      assert.equal(hash(await readFile(new URL(`../../${path}`, import.meta.url))), digest);
    }
  }
  assert.equal(
    hash(controlOperationV7InstallSql),
    "52389d5c000d6431be994d6e6929033f6c07241c55ed22b31a13f2295a5daa37",
  );
  assert.equal(
    hash(JSON.stringify(controlOperationV7Definitions)),
    "c5e0fa02d8b4245359c1a6f4de86285c497a813ee61a67fa9abda851a02de163",
  );
  // The checks above need no evidence; only the binding to the witness manifest is skipped without it.
  if (skipWithoutReferenceEvidence(t, manifest)) {
    return;
  }
  const frozen = JSON.parse(await readFile(manifest, "utf8"));
  for (const [path, digest] of expected) {
    assert.equal(frozen.sourceHashesFrozenBeforeRun[path], digest);
  }
});

test("RSC2 one additive invoker function and one shared-ledger row grant no new resource or legacy DDL", () => {
  assert.equal(registeredSessionBorrowV1Version, "pro-control-registered-session-borrow-v1");
  assert.equal(registeredSessionBorrowV1Definitions.length, 1);
  assert.equal(component.ledger, "pqe_control.operation_function_installations");
  assert.equal(component.existingOnly, true);
  assert.deepEqual(component.prerequisites, [
    "operations_v6",
    "outcome_lookup_v1",
    "operations_v7",
    "outcome_lookup_v2",
  ]);
  assert.deepEqual(component.names, ["operation_begin_registered_v1"]);
  assert.deepEqual(component.signatures, [registeredSessionBorrowV1Signature]);
  assert.equal(component.installSql, registeredSessionBorrowV1InstallSql);
  assert.equal(registeredSessionBorrowV1InstallSql.split(body).length, 2);
  const ddl = registeredSessionBorrowV1InstallSql.replace(body, "");
  const record = `\nINSERT INTO pqe_control.operation_function_installations(version,digest)\nVALUES('${registeredSessionBorrowV1Version}','${registeredSessionBorrowV1Digest}');\n`;
  assert.ok(registeredSessionBorrowV1InstallSql.endsWith(record));
  assert.equal(
    hash(registeredSessionBorrowV1InstallSql.slice(0, -record.length)),
    registeredSessionBorrowV1Digest,
  );
  assert.equal([...ddl.matchAll(/\bCREATE FUNCTION\b/gu)].length, 1);
  assert.equal([...ddl.matchAll(/\bINSERT INTO\b/gu)].length, 1);
  assert.doesNotMatch(
    ddl,
    /\b(?:CREATE OR REPLACE|CREATE TABLE|CREATE SCHEMA|CREATE ROLE|ALTER|UPDATE|DELETE|TRUNCATE|DROP)\b/u,
  );
  assert.match(ddl, /LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE/u);
  assert.ok(
    ddl.includes(`REVOKE ALL ON FUNCTION ${registeredSessionBorrowV1Signature} FROM PUBLIC;`),
  );
  assert.ok(
    ddl.includes(
      `GRANT EXECUTE ON FUNCTION ${registeredSessionBorrowV1Signature} TO pqe_control_writer;`,
    ),
  );
  assert.equal([...ddl.matchAll(/\bGRANT\b/gu)].length, 1);
  for (const kind of component.prerequisites) {
    for (const name of bootstrapFunctionContract(kind).names) {
      assert.equal(
        ddl.includes(`pqe_control.${name}(`),
        false,
        "No old function is recreated or regranted",
      );
    }
  }
  assert.equal(registeredSessionBorrowV1Query.name, "pqe_control_operation_begin_registered_v1");
  assert.equal([...registeredSessionBorrowV1Query.text.matchAll(/\$\d+/gu)].length, 12);
});

test("RSC3 lock direction and fresh post-wait fencing precede exact resource membership, replay and writes", () => {
  const boundaries = [
    body.indexOf("pqe_control.command_lock_v1(p_command_id)"),
    body.indexOf("FOR SHARE;"),
    body.indexOf("FOR NO KEY UPDATE;"),
    body.indexOf("ORDER BY b.server_id FOR SHARE OF b;"),
    body.indexOf("FROM pqe_control.allocations AS a"),
    body.indexOf("FROM pqe_control.resources AS r"),
    body.indexOf("FROM pqe_control.outcomes AS o"),
    body.indexOf("INSERT INTO pqe_control.operations"),
  ];
  assert.ok(boundaries.every((position) => position >= 0));
  assert.deepEqual(
    [...boundaries].sort((left, right) => left - right),
    boundaries,
  );
  for (const segment of [
    body.slice(boundaries[2], boundaries[3]),
    body.slice(boundaries[3], boundaries[4]),
  ]) {
    assert.match(segment, /SELECT g\.state,g\.token_hash,g\.operation_count,g\.boot_id/u);
    assert.match(segment, /SELECT a\.owner,a\.epoch::text,a\.lease_until/u);
    assert.match(segment, /v_lease <= pg_catalog\.clock_timestamp\(\)/u);
    assert.match(segment, /v_generation\.state <> 'active'/u);
    assert.match(segment, /v_generation\.token_hash IS DISTINCT FROM p_credential_hash/u);
  }
  const membership = body.slice(boundaries[4], boundaries[6]);
  assert.match(
    membership,
    /a\.generation=p_generation AND a\.server_id=\(p_identity->>'serverId'\)::uuid/u,
  );
  assert.match(
    membership,
    /r\.generation=p_generation AND r\.resource_hash=p_resource_hash AND r\.identity=p_identity/u,
  );
  const replay = body.slice(boundaries[6], boundaries[7]);
  assert.match(replay, /v_previous\.command_hash IS DISTINCT FROM p_command_hash/u);
  assert.match(
    replay,
    /v_previous\.scope_generation IS DISTINCT FROM p_generation OR v_previous\.outcome IS DISTINCT FROM p_expected/u,
  );
  assert.match(replay, /true,v_previous\.outcome,0,0/u);
});

test("RSC4 one running identity, source cap, monotonic counter and one scoped outcome form the only mutation path", () => {
  const mutations = [
    ...body.matchAll(/\b(INSERT INTO|UPDATE|DELETE FROM)\s+(pqe_control\.[a-z_]+)/gu),
  ].map((match) => `${match[1]} ${match[2]}`);
  assert.deepEqual(mutations, [
    "INSERT INTO pqe_control.operations",
    "UPDATE pqe_control.generations",
    "INSERT INTO pqe_control.outcomes",
  ]);
  assert.match(body, /p_max_operations NOT BETWEEN 1 AND 6/u);
  assert.match(body, /v_generation\.operation_count >= 1000000/u);
  assert.match(
    body,
    /o\.generation=p_generation AND o\.source_id=p_source_id AND o\.phase <> 'settled'/u,
  );
  assert.match(body, /IF v_count >= p_max_operations THEN/u);
  assert.match(
    body,
    /VALUES\(p_generation,p_operation_id,p_source_id,'running',p_epoch::bigint,p_identity\)/u,
  );
  assert.match(body, /operation_count=g\.operation_count\+1/u);
  assert.match(body, /v_count IS DISTINCT FROM v_generation\.operation_count\+1/u);
  assert.match(
    body,
    /VALUES\(p_command_id,p_command_hash,p_expected,p_epoch::bigint,p_generation\)/u,
  );
  assert.match(body, /v_saved\.scope_generation IS DISTINCT FROM p_generation/u);
  assert.match(body, /false,v_saved\.outcome,1,1/u);
  assert.doesNotMatch(
    body,
    /INSERT INTO pqe_control\.(?:resources|allocations|budgets)|operation_acquired_/u,
  );
});

test("RSC5 exact six-field PostgreSQL identity and bounded strict command envelope keep receipt scope private", () => {
  const generation = "11111111-1111-4111-8111-111111111111";
  const receipt = { generation, operationId: "registered:root", sourceId: "data" };
  const identity = {
    generation,
    serverId: "22222222-2222-4222-8222-222222222222",
    database: "owned_source",
    role: "owned_reader",
    pid: 100,
    backendStart: "2026-10-30 00:00:00+00",
  };
  const command = {
    kind: "begin_registered",
    commandId: "33333333-3333-4333-8333-333333333333",
    body: { ...receipt, identity },
  };
  assert.deepEqual(controlCommandSchema.parse(command), command);
  assert.equal(controlCommandSchema.safeParse({ ...command, identity }).success, false);
  assert.equal(
    controlCommandSchema.safeParse({ ...command, body: { ...command.body, grant: true } }).success,
    false,
  );
  assert.equal(operationReceiptSchema.safeParse({ ...receipt, identity }).success, false);
  assert.match(body, /pg_catalog\.octet_length\(p_identity::text\) > 4096/u);
  assert.match(body, /p_identity IS DISTINCT FROM pg_catalog\.jsonb_build_object\(/u);
  for (const key of ["serverId", "database", "role", "pid", "backendStart", "generation"]) {
    assert.ok(body.includes(`p_identity->'${key}'`));
  }
  assert.match(body, /pg_input_is_valid\(p_identity->>'pid','integer'\)/u);
  assert.match(body, /pg_catalog\.isfinite\(\(p_identity->>'backendStart'\)::timestamptz\)/u);
  assert.match(body, /FOREIGN_RESOURCE_GENERATION/u);
});

test("RSC6 startup attestation binds one exact definition, owner, ACL and immutable ledger version", () => {
  assert.equal(component.attestationSql, registeredSessionBorrowV1AttestationSql);
  assert.equal(component.digest, registeredSessionBorrowV1Digest);
  assert.deepEqual(component.definitions, registeredSessionBorrowV1Definitions);
  assert.match(component.attestationSql, /pqe_control\.operation_function_installations/u);
  assert.match(component.attestationSql, /f\.prosrc IS DISTINCT FROM f\.body/u);
  assert.match(component.attestationSql, /f\.proowner IS DISTINCT FROM f\.nspowner/u);
  assert.match(component.attestationSql, /aclexplode/u);
  assert.match(component.attestationSql, /\(SELECT count\(\*\) FROM expected\)=1/u);
});
