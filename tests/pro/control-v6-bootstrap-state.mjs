import assert from "node:assert/strict";
import { z } from "zod";
import { DatabaseError } from "pg";
import { fingerprintOwnedRows } from "./control-v6-row-fingerprint.mjs";
import {
  controlOperationV6AttestationSql,
  controlOperationV6Definitions,
  controlOperationV6Digest,
  controlOperationV6InstallSql,
  controlOperationV6Version,
  controlOperationV7AttestationSql,
  controlOperationV7Definitions,
  controlOperationV7Digest,
  controlOperationV7InstallSql,
  controlOperationV7Version,
  controlOperationV8AttestationSql,
  controlOperationV8Definitions,
  controlOperationV8Digest,
  controlOperationV8InstallSql,
  controlOperationV8Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";

import {
  controlOutcomeLookupAttestationSql,
  controlOutcomeLookupDefinitions,
  controlOutcomeLookupDigest,
  controlOutcomeLookupInstallSql,
  controlOutcomeLookupLedger,
  controlOutcomeLookupVersion,
  controlOutcomeLookupV2AttestationSql,
  controlOutcomeLookupV2Definitions,
  controlOutcomeLookupV2Digest,
  controlOutcomeLookupV2InstallSql,
  controlOutcomeLookupV2Version,
} from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import {
  registeredSessionBorrowV1AttestationSql,
  registeredSessionBorrowV1Definitions,
  registeredSessionBorrowV1Digest,
  registeredSessionBorrowV1InstallSql,
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV2AttestationSql,
  registeredSessionBorrowV2Definitions,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2InstallSql,
  registeredSessionBorrowV2Version,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";

import { authorityEpochFenceQualification } from "../../src/execution/infrastructure/coordination/authority-epoch-fence.ts";

export const controlTables = Object.freeze(
  ["authority", "budgets", "generations", "allocations", "operations", "outcomes", "resources"].map(
    (name) => `pqe_control.${name}`,
  ),
);
export const providerTables = Object.freeze([
  "pqe_control.provider_identity",
  "pqe_control.provider_operations",
  "pqe_control.provider_generations",
]);
export const businessTables = Object.freeze([
  "catalog.products",
  "catalog.memberships",
  "catalog.delivery_contexts",
  "catalog.reviews",
  "work_items.items",
  "work_items.memberships",
  "work_items.enrichment",
]);
export const ledger = "pqe_control.operation_function_installations";
const operationSignatures = Object.freeze(
  controlOperationV6Definitions.map((definition) => definition.signature),
);
const operationNames = Object.freeze([
  "operation_context_v6",
  "operation_begin_v6",
  "operation_acquired_v6",
  "operation_settle_v6",
]);
const components = Object.freeze({
  operations_v6: Object.freeze({
    kind: "operations_v6",
    ledger,
    version: controlOperationV6Version,
    digest: controlOperationV6Digest,
    installSql: controlOperationV6InstallSql,
    definitions: controlOperationV6Definitions,
    attestationSql: controlOperationV6AttestationSql,
    signatures: operationSignatures,
    names: operationNames,
    prerequisites: Object.freeze([]),
    existingOnly: false,
    evidenceName: "control-v6",
    scope: "guarded_local_v6_installation_or_exact_verification",
  }),
  outcome_lookup_v1: Object.freeze({
    kind: "outcome_lookup_v1",
    ledger: controlOutcomeLookupLedger,
    version: controlOutcomeLookupVersion,
    digest: controlOutcomeLookupDigest,
    installSql: controlOutcomeLookupInstallSql,
    definitions: controlOutcomeLookupDefinitions,
    attestationSql: controlOutcomeLookupAttestationSql,
    signatures: Object.freeze(
      controlOutcomeLookupDefinitions.map((definition) => definition.signature),
    ),
    names: Object.freeze(["outcome_lookup_v1"]),
    prerequisites: Object.freeze(["operations_v6"]),
    existingOnly: false,
    evidenceName: "control-outcome-lookup",
    scope: "guarded_local_outcome_lookup_installation_or_exact_verification",
  }),
  operations_v7: Object.freeze({
    kind: "operations_v7",
    ledger,
    version: controlOperationV7Version,
    digest: controlOperationV7Digest,
    installSql: controlOperationV7InstallSql,
    definitions: controlOperationV7Definitions,
    attestationSql: controlOperationV7AttestationSql,
    signatures: Object.freeze(
      controlOperationV7Definitions.map((definition) => definition.signature),
    ),
    names: Object.freeze([
      "command_lock_v1",
      "operation_context_v7",
      "operation_begin_v7",
      "operation_acquired_v7",
      "operation_settle_v7",
    ]),
    prerequisites: Object.freeze(["operations_v6", "outcome_lookup_v1"]),
    existingOnly: true,
    evidenceName: "control-v7",
    scope: "guarded_local_v7_installation_or_exact_verification",
  }),
  outcome_lookup_v2: Object.freeze({
    kind: "outcome_lookup_v2",
    ledger: controlOutcomeLookupLedger,
    version: controlOutcomeLookupV2Version,
    digest: controlOutcomeLookupV2Digest,
    installSql: controlOutcomeLookupV2InstallSql,
    definitions: controlOutcomeLookupV2Definitions,
    attestationSql: controlOutcomeLookupV2AttestationSql,
    signatures: Object.freeze(
      controlOutcomeLookupV2Definitions.map((definition) => definition.signature),
    ),
    names: Object.freeze(["outcome_lookup_v2"]),
    prerequisites: Object.freeze(["operations_v6", "outcome_lookup_v1", "operations_v7"]),
    existingOnly: true,
    evidenceName: "control-outcome-lookup-v2",
    scope: "guarded_local_outcome_lookup_v2_installation_or_exact_verification",
  }),
  registered_session_borrow_v1: Object.freeze({
    kind: "registered_session_borrow_v1",
    ledger,
    version: registeredSessionBorrowV1Version,
    digest: registeredSessionBorrowV1Digest,
    installSql: registeredSessionBorrowV1InstallSql,
    definitions: registeredSessionBorrowV1Definitions,
    attestationSql: registeredSessionBorrowV1AttestationSql,
    signatures: Object.freeze(
      registeredSessionBorrowV1Definitions.map((definition) => definition.signature),
    ),
    names: Object.freeze(["operation_begin_registered_v1"]),
    prerequisites: Object.freeze([
      "operations_v6",
      "outcome_lookup_v1",
      "operations_v7",
      "outcome_lookup_v2",
    ]),
    existingOnly: true,
    evidenceName: "registered-session-v1",
    scope: "guarded_local_registered_session_v1_installation_or_exact_verification",
  }),
  operations_v8: Object.freeze({
    kind: "operations_v8",
    ledger,
    version: controlOperationV8Version,
    digest: controlOperationV8Digest,
    installSql: controlOperationV8InstallSql,
    definitions: controlOperationV8Definitions,
    attestationSql: controlOperationV8AttestationSql,
    // The existing command mutex is attested, but remains protected as a prerequisite function.
    signatures: Object.freeze(
      controlOperationV8Definitions
        .filter((definition) => !definition.signature.startsWith("pqe_control.command_lock_v1("))
        .map((definition) => definition.signature),
    ),
    names: Object.freeze([
      "operation_context_v8",
      "operation_begin_v8",
      "operation_acquired_v8",
      "operation_settle_v8",
    ]),
    prerequisites: Object.freeze([
      "operations_v6",
      "outcome_lookup_v1",
      "operations_v7",
      "outcome_lookup_v2",
      "registered_session_borrow_v1",
    ]),
    existingOnly: true,
    evidenceName: "control-v8",
    scope: "guarded_local_v8_installation_or_exact_verification",
  }),
  registered_session_borrow_v2: Object.freeze({
    kind: "registered_session_borrow_v2",
    ledger,
    version: registeredSessionBorrowV2Version,
    digest: registeredSessionBorrowV2Digest,
    installSql: registeredSessionBorrowV2InstallSql,
    definitions: registeredSessionBorrowV2Definitions,
    attestationSql: registeredSessionBorrowV2AttestationSql,
    signatures: Object.freeze(
      registeredSessionBorrowV2Definitions.map((definition) => definition.signature),
    ),
    names: Object.freeze(["operation_begin_registered_v2"]),
    prerequisites: Object.freeze([
      "operations_v6",
      "outcome_lookup_v1",
      "operations_v7",
      "outcome_lookup_v2",
      "registered_session_borrow_v1",
      "operations_v8",
    ]),
    existingOnly: true,
    evidenceName: "registered-session-v2",
    scope: "guarded_local_registered_session_v2_installation_or_exact_verification",
  }),
});
export function bootstrapFunctionContract(raw = "operations_v6") {
  const component = z
    .enum([
      "operations_v6",
      "outcome_lookup_v1",
      "operations_v7",
      "outcome_lookup_v2",
      "registered_session_borrow_v1",
      "operations_v8",
      "registered_session_borrow_v2",
    ])
    .parse(raw);

  return components[component];
}
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const pg18Columns = Object.freeze({
  authority: [
    ["singleton", "boolean", true],
    ["epoch", "bigint", true],
    ["owner", "uuid", false],
    ["lease_until", "timestamp with time zone", true],
  ],
  budgets: [
    ["server_id", "uuid", true],
    ["max_units", "integer", true],
    ["operations_reserve", "integer", true],
    ["controller_units", "integer", true],
    ["generation_units", "integer", true],
  ],
  generations: [
    ["id", "uuid", true],
    ["token_hash", "text", true],
    ["artifact_hash", "text", true],
    ["runtime_id", "text", true],
    ["container_id", "text", true],
    ["state", "text", true],
    ["created_epoch", "bigint", true],
    ["created_at", "timestamp with time zone", true],
    ["fencing_evidence", "jsonb", false],
    ["operation_count", "integer", true],
    ["boot_id", "uuid", false],
  ],
  allocations: [
    ["generation", "uuid", true],
    ["server_id", "uuid", true],
    ["units", "integer", true],
  ],
  operations: [
    ["generation", "uuid", true],
    ["operation_id", "text", true],
    ["source_id", "text", true],
    ["phase", "text", true],
    ["resource_identity", "jsonb", false],
    ["unknown_remote_outcomes", "integer", true],
    ["created_epoch", "bigint", true],
    ["created_at", "timestamp with time zone", true],
  ],
  outcomes: [
    ["command_id", "uuid", true],
    ["command_hash", "text", true],
    ["outcome", "jsonb", true],
    ["epoch", "bigint", true],
    ["created_at", "timestamp with time zone", true],
    ["scope_generation", "uuid", false],
  ],
  resources: [
    ["generation", "uuid", true],
    ["resource_hash", "text", true],
    ["identity", "jsonb", true],
  ],
});

/** Confirm transaction-local logging suppression before any password-bearing role DDL. */
export async function protectCredentialCreation(client) {
  const settings = [
    ["debug_print_parse", "off"],
    ["debug_print_plan", "off"],
    ["debug_print_rewritten", "off"],
    ["log_duration", "off"],
    ["log_min_duration_sample", "-1"],
    ["log_min_duration_statement", "-1"],
    ["log_min_error_statement", "panic"],
    ["log_parameter_max_length_on_error", "0"],
    ["log_statement", "none"],
    ["password_encryption", "scram-sha-256"],
  ];
  const result = await client.query({
    text: "SELECT name,set_config(name,value,true) AS value FROM unnest($1::text[],$2::text[]) AS settings(name,value) ORDER BY name",
    values: [settings.map(([name]) => name), settings.map(([, value]) => value)],
  });
  assert.deepEqual(
    result.rows,
    settings.map(([name, value]) => ({ name, value })),
    "CONTROL_V6_CREDENTIAL_LOGGING_OR_ENCRYPTION_UNCONFIRMED",
  );
}

export function quotedRelation(relation) {
  assert.ok(
    [
      "pqe_meta.identity",
      "pqe_meta.bootstrap_migrations",
      ledger,
      controlOutcomeLookupLedger,
      ...controlTables,
      ...providerTables,
      ...businessTables,
    ].includes(relation),
    "CONTROL_V6_UNREGISTERED_RELATION",
  );
  return relation
    .split(".")
    .map((part) => `"${part}"`)
    .join(".");
}

/** Only bounded cursor keys/digests enter the owner process; evidence contains counts/hashes. */
export async function protectedState(client, relations, options = {}) {
  const freshPg18 = options.freshPg18 === true;
  const component = bootstrapFunctionContract(options.component);
  const quiescent = options.transactionScope === "quiescent";

  if (quiescent) {
    assert.equal(
      typeof options.assertQuiescent,
      "function",
      "CONTROL_V6_QUIESCENT_FINGERPRINT_OWNER_REQUIRED",
    );
    await options.assertQuiescent(client);
  }

  if (options.appendInstallation === true) {
    assert.equal(component.existingOnly, true, "CONTROL_V6_INSTALLATION_EXCLUSION_COMPONENT");
  }

  const roleNames =
    options.roleNames ??
    z
      .array(z.strictObject({ rolname: z.string().min(1).max(63) }))
      .max(32)
      .parse(
        (
          await client.query(
            "SELECT rolname FROM pg_roles WHERE left(rolname,4)='pqe_' ORDER BY rolname LIMIT 33",
          )
        ).rows,
      )
      .map((role) => role.rolname);
  const tables = [];
  const indexExclusion =
    options.appendInstallation === true && component.kind === "operations_v8"
      ? " AND i.indexrelid IS DISTINCT FROM to_regclass('pqe_control.authority_epoch_fence_v1')"
      : "";

  for (const relation of relations) {
    quotedRelation(relation);
    const data = await fingerprintOwnedRows(
      client,
      relation,
      options.appendInstallation === true && relation === component.ledger
        ? { excludeInstallationVersion: component.version }
        : {},
      quiescent ? () => options.assertQuiescent(client) : undefined,
      options.transactionScope ?? "helper",
    );
    const catalog = (
      await client.query({
        text: `SELECT encode(sha256(convert_to(jsonb_build_object(
        'owner',c.relowner,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
        'columns',(SELECT jsonb_agg(jsonb_build_array(a.attname,a.atttypid,a.atttypmod,a.attnotnull,pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
        'constraints',(SELECT jsonb_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname) FROM pg_constraint k WHERE k.conrelid=c.oid),
        'indexes',(SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text) FROM pg_index i WHERE i.indrelid=c.oid${indexExclusion}),
        'policies',(SELECT jsonb_agg(row_to_json(p) ORDER BY p.policyname) FROM pg_policies p WHERE p.schemaname=split_part($1,'.',1) AND p.tablename=split_part($1,'.',2)),
        'acl',(SELECT jsonb_agg(jsonb_build_array(a.grantee,a.grantor,a.privilege_type,a.is_grantable) ORDER BY a.grantee,a.privilege_type) FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE NOT($2::boolean AND $1='pqe_meta.identity' AND a.grantee IS NOT DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname='pqe_control_writer') AND a.grantor=c.relowner AND a.privilege_type='SELECT' AND NOT a.is_grantable))
      )::text,'UTF8')),'hex') AS digest FROM pg_class c WHERE c.oid=to_regclass($1)`,
        values: [relation, freshPg18],
      })
    ).rows[0];
    tables.push({ relation, ...data, catalogDigest: fingerprint.parse(catalog?.digest) });
  }

  const roles = (
    await client.query({
      text: "SELECT rolname,encode(sha256(convert_to(jsonb_build_object('attributes',row_to_json(r),'memberships',(SELECT jsonb_agg(row_to_json(m) ORDER BY m.roleid) FROM pg_auth_members m WHERE m.member=r.oid))::text,'UTF8')),'hex') AS digest FROM (SELECT oid,rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolconnlimit,rolbypassrls,rolconfig FROM pg_roles WHERE rolname=ANY($1::text[]))r ORDER BY rolname",
      values: [roleNames],
    })
  ).rows;
  const namespaces = (
    await client.query({
      text: `SELECT encode(sha256(convert_to(jsonb_build_object(
      'namespaces',(SELECT jsonb_agg(jsonb_build_object('schema',n.nspname,'owner',n.nspowner,'acl',(SELECT jsonb_agg(jsonb_build_array(a.grantee,a.grantor,a.privilege_type,a.is_grantable) ORDER BY a.grantee,a.privilege_type) FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE NOT($1::boolean AND n.nspname='pqe_meta' AND a.grantee IS NOT DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname='pqe_control_writer') AND a.grantor=n.nspowner AND a.privilege_type='USAGE' AND NOT a.is_grantable))) ORDER BY n.nspname) FROM pg_namespace n WHERE n.nspname IN('pqe_control','pqe_meta','catalog','work_items','public') AND NOT($1::boolean AND n.nspname='pqe_control')),
      'database',(SELECT datacl FROM pg_database WHERE datname=current_database()),
      'defaults',(SELECT jsonb_agg(row_to_json(d) ORDER BY d.oid) FROM pg_default_acl d)
    )::text,'UTF8')),'hex') AS digest`,
      values: [freshPg18],
    })
  ).rows[0];
  const functions = (
    await client.query({
      text: "SELECT encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(n.nspname,p.proname,p.proargtypes::text,p.prosrc,p.proowner,p.proacl,p.proconfig,p.prosecdef,p.provolatile,p.proparallel) ORDER BY n.nspname,p.proname,p.proargtypes::text),'[]'::jsonb)::text,'UTF8')),'hex') AS digest FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('pqe_control','pqe_meta','catalog','work_items','public') AND NOT EXISTS(SELECT 1 FROM unnest($1::text[]) e(signature) WHERE to_regprocedure(e.signature)=p.oid)",
      values: [options.preserveComponentFunctions === true ? [] : component.signatures],
    })
  ).rows[0];
  return {
    tables,
    roleNames,
    roles,
    namespaceDigest: fingerprint.parse(namespaces?.digest),
    existingFunctionDigest: fingerprint.parse(functions?.digest),
  };
}

export async function functionSetGuard(client, installed, kind = "operations_v6") {
  const component = bootstrapFunctionContract(kind);

  if (kind === "operations_v8") {
    const sql = installed
      ? `SELECT ${authorityEpochFenceQualification} AS qualified`
      : "SELECT to_regclass('pqe_control.authority_epoch_fence_v1') IS NULL AS qualified";
    assert.deepEqual(
      (await client.query(sql)).rows,
      [{ qualified: true }],
      "CONTROL_AUTHORITY_EPOCH_INDEX_CONTRACT",
    );
  }

  const row = (
    await client.query({
      text: "SELECT count(*)::integer AS total,count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM unnest($1::text[]) e(signature) WHERE to_regprocedure(e.signature)=p.oid))::integer AS unexpected FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='pqe_control' AND p.proname=ANY($2::text[])",
      values: [component.signatures, component.names],
    })
  ).rows[0];
  assert.deepEqual(
    row,
    { total: installed ? component.names.length : 0, unexpected: 0 },
    "CONTROL_V6_FUNCTION_COLLISION",
  );
}

export async function roleGuard(client, fresh) {
  const rows = (
    await client.query(
      "SELECT rolname,rolcanlogin,rolinherit,rolconnlimit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname IN('pqe_control_writer','pqe_control_writer_1') ORDER BY rolname",
    )
  ).rows;
  if (fresh) {
    assert.deepEqual(rows, [], "CONTROL_V6_ROLE_COLLISION");
    return;
  }
  assert.equal(rows.length, 2, "CONTROL_V6_WRITER_ROLE_MISSING");
  for (const role of rows) {
    assert.equal(
      role.rolsuper ||
        role.rolcreatedb ||
        role.rolcreaterole ||
        role.rolreplication ||
        role.rolbypassrls,
      false,
      "CONTROL_V6_WRITER_PRIVILEGE",
    );
    assert.equal(role.rolinherit, true, "CONTROL_V6_WRITER_INHERIT");
    assert.equal(
      role.rolcanlogin,
      role.rolname === "pqe_control_writer_1",
      "CONTROL_V6_WRITER_LOGIN",
    );
    if (role.rolcanlogin) {
      assert.equal(role.rolconnlimit, 2, "CONTROL_V6_WRITER_CONNECTION_LIMIT");
    }
  }
}

export async function installationGuard(client, kind = "operations_v6") {
  const component = bootstrapFunctionContract(kind);
  const ledgerComponents = Object.values(components).filter(
    (candidate) => candidate.ledger === component.ledger,
  );

  await functionSetGuard(client, true, kind);
  const rows = (
    await client.query(
      `SELECT version,digest FROM ${component.ledger} ORDER BY version LIMIT ${ledgerComponents.length + 1}`,
    )
  ).rows;
  const expectedRows = ledgerComponents
    .filter((candidate) => rows.some((row) => row.version === candidate.version))
    .map((candidate) => ({ version: candidate.version, digest: candidate.digest }))
    .sort((left, right) => left.version.localeCompare(right.version));

  assert.deepEqual(rows, expectedRows, "CONTROL_V6_INSTALLATION_CONFLICT");
  assert.ok(
    rows.some((row) => row.version === component.version),
    "CONTROL_V6_INSTALLATION_CONFLICT",
  );
  for (const candidate of ledgerComponents) {
    const installed = rows.some((row) => row.version === candidate.version);

    if (candidate.kind !== component.kind) {
      await functionSetGuard(client, installed, candidate.kind);
    }

    if (!installed) {
      continue;
    }

    for (const prerequisite of candidate.prerequisites) {
      assert.equal(
        await installationRow(client, prerequisite),
        true,
        "CONTROL_V6_INSTALLATION_PREREQUISITE_MISSING",
      );
    }
  }
  assert.deepEqual(
    (
      await client.query(
        `SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required FROM pg_attribute a WHERE a.attrelid='${component.ledger}'::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
      )
    ).rows,
    [
      { attname: "version", type: "text", required: true },
      { attname: "digest", type: "text", required: true },
      { attname: "installed_by", type: "name", required: true },
      { attname: "installed_at", type: "timestamp with time zone", required: true },
    ],
    "CONTROL_V6_INSTALLATION_LAYOUT",
  );
  assert.equal(
    (
      await client.query(
        `SELECT c.relowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner') AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0 OR a.grantee NOT IN(c.relowner,'pqe_control_writer'::regrole) OR (a.grantee='pqe_control_writer'::regrole AND (a.privilege_type<>'SELECT' OR a.is_grantable OR a.grantor<>c.relowner))) AS qualified FROM pg_class c WHERE c.oid='${component.ledger}'::regclass`,
      )
    ).rows[0]?.qualified,
    true,
    "CONTROL_V6_INSTALLATION_ACL",
  );
}

/** A shared ledger's presence never proves that this exact version is installed. */
export async function installationRow(client, kind = "operations_v6") {
  const component = bootstrapFunctionContract(kind);
  const present = (
    await client.query({
      text: "SELECT to_regclass($1) IS NOT NULL AS present",
      values: [component.ledger],
    })
  ).rows[0]?.present;
  assert.equal(typeof present, "boolean", "CONTROL_V6_INSTALLATION_PRESENCE_UNCONFIRMED");

  if (!present) {
    return false;
  }

  const rows = (
    await client.query({
      text: `SELECT version,digest FROM ${component.ledger} WHERE version=$1 LIMIT 2`,
      values: [component.version],
    })
  ).rows;

  if (rows.length === 0) {
    return false;
  }

  assert.deepEqual(
    rows,
    [{ version: component.version, digest: component.digest }],
    "CONTROL_V6_INSTALLATION_CONFLICT",
  );

  return true;
}

/** Owner DDL and the one ledger INSERT must not invoke database-installed side effects. */
export async function installationTriggerGuard(client) {
  assert.deepEqual(
    (
      await client.query({
        text: `SELECT
          NOT EXISTS(SELECT 1 FROM pg_event_trigger) AS event_triggers_absent,
          NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid IN(to_regclass($1)::oid,to_regclass($2)::oid)) AS ledger_triggers_absent,
          NOT EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class IN(to_regclass($1)::oid,to_regclass($2)::oid)) AS ledger_rules_absent`,
        values: [ledger, controlOutcomeLookupLedger],
      })
    ).rows,
    [{ event_triggers_absent: true, ledger_triggers_absent: true, ledger_rules_absent: true }],
    "CONTROL_V6_INSTALLATION_HOOKS_PRESENT",
  );
}

/** Seal only the selected tuple and fixed function set; complete history scans stay outside DDL. */
export async function installationSeal(client, kind = "operations_v6") {
  const component = bootstrapFunctionContract(kind);
  const installation = z
    .array(
      z.strictObject({
        version: z.literal(component.version),
        digest: z.literal(component.digest),
        tuple_digest: fingerprint,
      }),
    )
    .length(1)
    .parse(
      (
        await client.query({
          text: `SELECT t.version,t.digest,
            encode(sha256(pg_catalog.record_send(ROW(t.xmin,t.ctid,t))),'hex') AS tuple_digest
            FROM ${component.ledger} t WHERE t.version=$1 AND t.digest=$2 LIMIT 2`,
          values: [component.version, component.digest],
        })
      ).rows,
    );
  const functions = z
    .array(z.strictObject({ signature: z.string().min(1).max(1024), digest: fingerprint }))
    .length(component.signatures.length)
    .parse(
      (
        await client.query({
          text: `SELECT e.signature,
            encode(sha256(convert_to(jsonb_build_object('xmin',p.xmin::text,'ctid',p.ctid::text,'row',row_to_json(p))::text,'UTF8')),'hex') AS digest
            FROM unnest($1::text[]) AS e(signature)
            JOIN pg_proc p ON p.oid=to_regprocedure(e.signature) ORDER BY e.signature`,
          values: [component.signatures],
        })
      ).rows,
    );

  assert.deepEqual(
    functions.map((definition) => definition.signature),
    [...component.signatures].sort((left, right) => left.localeCompare(right)),
    "CONTROL_V6_INSTALLATION_SEAL_FUNCTION_SET",
  );

  if (kind === "operations_v8") {
    const index = (
      await client.query(`SELECT
      encode(sha256(record_send(ROW(c.xmin,c.ctid,c,i.xmin,i.ctid,i))),'hex') AS digest
      FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid
      WHERE c.oid=to_regclass('pqe_control.authority_epoch_fence_v1')`)
    ).rows;
    assert.equal(index.length, 1, "CONTROL_AUTHORITY_EPOCH_INDEX_SEAL");
    return {
      installation: installation[0],
      functions,
      authorityIndex: fingerprint.parse(index[0].digest),
    };
  }

  return { installation: installation[0], functions };
}

/** Use the actual writer login or SET LOCAL ROLE writer; owner privileges must not satisfy this check. */
export async function writerAttestation(client, kind = "operations_v6") {
  const component = bootstrapFunctionContract(kind);

  assert.equal(
    (await client.query("SELECT current_user AS role")).rows[0]?.role,
    "pqe_control_writer_1",
    "CONTROL_V6_ATTESTATION_ROLE",
  );
  assert.deepEqual(
    (
      await client.query({
        text: component.attestationSql,
        values: [component.version, component.digest, JSON.stringify(component.definitions)],
      })
    ).rows,
    [{ qualified: true }],
    "CONTROL_V6_WRITER_ATTESTATION_FAILED",
  );
}

export async function pg18IsolationGuard(client) {
  assert.equal(
    (
      await client.query(
        "SELECT NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN('pqe_provider_writer','pqe_provider_writer_1','pqe_provider_writer_2')) AND to_regclass('pqe_control.provider_identity') IS NULL AND to_regclass('pqe_control.provider_operations') IS NULL AND to_regclass('pqe_control.provider_generations') IS NULL AND to_regclass('pqe_meta.bootstrap_migrations') IS NULL AS qualified",
      )
    ).rows[0]?.qualified,
    true,
    "CONTROL_V6_PG18_PROVIDER_COLLISION",
  );
}

export async function pg18BaselineGuard(client) {
  await pg18IsolationGuard(client);
  await roleGuard(client, false);
  await installationGuard(client);
  const lookupPresent = (
    await client.query(
      "SELECT to_regclass('pqe_control.outcome_lookup_installations') IS NOT NULL AS present",
    )
  ).rows[0]?.present;
  assert.equal(typeof lookupPresent, "boolean", "CONTROL_V6_LOOKUP_PRESENCE_UNCONFIRMED");
  const lookup = bootstrapFunctionContract("outcome_lookup_v1");
  if (lookupPresent) {
    await installationGuard(client, lookup.kind);
  }
  const allowedSignatures = [];
  for (const component of Object.values(components)) {
    if (!(await installationRow(client, component.kind))) {
      continue;
    }

    await installationGuard(client, component.kind);
    for (const prerequisite of component.prerequisites) {
      await installationGuard(client, prerequisite);
    }
    allowedSignatures.push(...component.signatures);
  }
  const allowedRelations = lookupPresent
    ? [...controlTables, ledger, lookup.ledger]
    : [...controlTables, ledger];
  const relations = (
    await client.query(
      "SELECT relname,relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='pqe_control' AND c.relkind IN('r','p','v','m','S','f') ORDER BY relname",
    )
  ).rows;
  assert.deepEqual(
    relations,
    allowedRelations
      .map((relation) => ({ relname: relation.split(".")[1], relkind: "r" }))
      .sort((left, right) => left.relname.localeCompare(right.relname)),
    "CONTROL_V6_PG18_OBJECT_SET",
  );
  assert.equal(
    (
      await client.query({
        text: "SELECT count(*)::integer AS count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='pqe_control' AND NOT EXISTS(SELECT 1 FROM unnest($1::text[]) e(signature) WHERE to_regprocedure(e.signature)=p.oid)",
        values: [allowedSignatures],
      })
    ).rows[0]?.count,
    0,
    "CONTROL_V6_PG18_EXTRA_FUNCTION",
  );
  assert.equal(
    (
      await client.query(
        "SELECT NOT has_schema_privilege('pqe_pro_reader','pqe_control','USAGE') AND NOT pg_has_role('pqe_pro_reader','pqe_control_writer','MEMBER') AND has_schema_privilege('pqe_control_writer','pqe_control','USAGE') AND has_schema_privilege('pqe_control_writer','pqe_meta','USAGE') AND NOT has_schema_privilege('pqe_control_writer','pqe_control','CREATE') AND NOT has_schema_privilege('pqe_control_writer','pqe_meta','CREATE') AND has_table_privilege('pqe_control_writer','pqe_meta.identity','SELECT') AND NOT has_table_privilege('pqe_control_writer','pqe_meta.identity','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS qualified",
      )
    ).rows[0]?.qualified,
    true,
    "CONTROL_V6_PG18_READER_OR_META_PRIVILEGE",
  );
  for (const relation of controlTables) {
    const columns = (
      await client.query({
        text: "SELECT attname AS name,format_type(atttypid,atttypmod) AS type,attnotnull AS required FROM pg_attribute WHERE attrelid=to_regclass($1) AND attnum>0 AND NOT attisdropped ORDER BY attnum",
        values: [relation],
      })
    ).rows;
    assert.deepEqual(
      columns,
      pg18Columns[relation.split(".")[1]].map(([name, type, required]) => ({
        name,
        type,
        required,
      })),
      "CONTROL_V6_PG18_COLUMN_LAYOUT",
    );
    const allowed =
      relation === "pqe_control.resources" ? ["INSERT", "SELECT"] : ["INSERT", "SELECT", "UPDATE"];
    const row = (
      await client.query({
        text: "SELECT c.relowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner') AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee NOT IN(c.relowner,'pqe_control_writer'::regrole) OR (a.grantee='pqe_control_writer'::regrole AND (NOT a.privilege_type=ANY($2::text[]) OR a.is_grantable OR a.grantor<>c.relowner))) AND ARRAY(SELECT a.privilege_type FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee='pqe_control_writer'::regrole ORDER BY a.privilege_type)=$2::text[] AS qualified FROM pg_class c WHERE c.oid=to_regclass($1)",
        values: [relation, allowed],
      })
    ).rows[0];
    assert.equal(row?.qualified, true, "CONTROL_V6_PG18_CONTROL_ACL");
  }
  const indexes = (
    await client.query(
      "SELECT c.relname AS name,pg_get_indexdef(i.indexrelid) AS definition,i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='pqe_control' AND c.relname IN('operations_unsettled','outcomes_scope','operations_recent','generations_recent') ORDER BY c.relname",
    )
  ).rows;
  assert.deepEqual(
    indexes,
    [
      {
        name: "generations_recent",
        definition:
          "CREATE INDEX generations_recent ON pqe_control.generations USING btree (created_at DESC, id)",
        valid: true,
      },
      {
        name: "operations_recent",
        definition:
          "CREATE INDEX operations_recent ON pqe_control.operations USING btree (created_at DESC, generation, operation_id)",
        valid: true,
      },
      {
        name: "operations_unsettled",
        definition:
          "CREATE INDEX operations_unsettled ON pqe_control.operations USING btree (generation, source_id) WHERE (phase <> 'settled'::text)",
        valid: true,
      },
      {
        name: "outcomes_scope",
        definition:
          "CREATE INDEX outcomes_scope ON pqe_control.outcomes USING btree (scope_generation, command_id)",
        valid: true,
      },
    ],
    "CONTROL_V6_PG18_INDEX_SET",
  );
  assert.deepEqual(
    (
      await client.query(
        "SELECT r.rolname AS role,m.rolname AS member,a.admin_option,a.inherit_option,a.set_option FROM pg_auth_members a JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles m ON m.oid=a.member WHERE a.member IN('pqe_control_writer'::regrole,'pqe_control_writer_1'::regrole) ORDER BY r.rolname,m.rolname",
      )
    ).rows,
    [
      {
        role: "pqe_control_writer",
        member: "pqe_control_writer_1",
        admin_option: false,
        inherit_option: true,
        set_option: true,
      },
    ],
    "CONTROL_V6_PG18_MEMBERSHIP",
  );
  assert.equal(
    (
      await client.query(
        "SELECT n.nspowner=(SELECT oid FROM pg_roles WHERE rolname='pqe_pro_owner') AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee NOT IN(n.nspowner,'pqe_control_writer'::regrole) OR (a.grantee='pqe_control_writer'::regrole AND (a.privilege_type<>'USAGE' OR a.is_grantable OR a.grantor<>n.nspowner))) AS qualified FROM pg_namespace n WHERE n.nspname='pqe_control'",
      )
    ).rows[0]?.qualified,
    true,
    "CONTROL_V6_PG18_SCHEMA_ACL",
  );
}

const executionOwnershipSql =
  "SELECT (SELECT count(*)::integer FROM pqe_control.generations WHERE state<>'retired') AS generations,(SELECT count(*)::integer FROM pqe_control.operations WHERE phase<>'settled') AS operations";
const providerOwnershipSql =
  "SELECT (SELECT count(*)::integer FROM pqe_control.provider_generations WHERE state<>'retired') AS generations,(SELECT count(*)::integer FROM pqe_control.provider_operations WHERE state<>'settled') AS operations";

export async function existingOwnershipQuiescent(client, profile) {
  assert.deepEqual(
    (await client.query(executionOwnershipSql)).rows,
    [{ generations: 0, operations: 0 }],
    "CONTROL_V6_EXISTING_OWNERSHIP_NOT_QUIESCENT",
  );

  if (profile === "control") {
    assert.deepEqual(
      (await client.query(providerOwnershipSql)).rows,
      [{ generations: 0, operations: 0 }],
      "CONTROL_V6_EXISTING_PROVIDER_OWNERSHIP_NOT_QUIESCENT",
    );
  }
}

export const quiescenceFactsSchema = z
  .strictObject({
    mutex: z.boolean(),
    clients: z.number().int().nonnegative().max(2147483647),
    transactions: z.number().int().nonnegative().max(2147483647),
    prepared: z.number().int().nonnegative().max(2147483647),
    maintenance: z.number().int().nonnegative().max(2147483647),
    maintenanceKinds: z
      .array(
        z.strictObject({
          kind: z.enum(["autovacuum", "parallel", "io", "logical", "other"]),
          databaseScope: z.enum(["current", "other", "none"]),
          count: z.number().int().positive().max(2147483647),
        }),
      )
      .max(15),
    generations: z.boolean(),
    operations: z.boolean(),
  })
  .refine(
    (value) =>
      value.maintenanceKinds.reduce((total, entry) => total + entry.count, 0) === value.maintenance,
    "Maintenance kind counts must match the maintenance total",
  );
const quiescenceOwnershipRowsSchema = z
  .array(
    z.strictObject({
      generations: z.number().int().nonnegative().max(2147483647),
      operations: z.number().int().nonnegative().max(2147483647),
    }),
  )
  .length(1);

/** Fixed SQL variants; all registered session identities remain bound parameters. */
export function fingerprintQuiescenceFactsSql(registeredReaders = false) {
  z.boolean().parse(registeredReaders);
  const prefix = registeredReaders
    ? `WITH native_activity AS MATERIALIZED (
        SELECT pid,backend_start,application_name,datname,usename,backend_type,xact_start,
          datid,usesysid,client_addr,client_hostname,client_port,backend_xid,backend_xmin
        FROM pg_stat_activity
      ), native_ssl AS MATERIALIZED (SELECT pid,ssl FROM pg_stat_ssl), native_expected AS (
        SELECT * FROM unnest($1::integer[],$2::bigint[],$3::text[])
          AS e(pid,started_us,application_name)
      ), native_bindings AS MATERIALIZED (
        SELECT e.pid,coalesce(a.backend_type='client backend'
          AND a.datname=$6::text AND a.usename=$5::text
          AND a.application_name=e.application_name
          AND floor(extract(epoch FROM a.backend_start)*1000000)::bigint=e.started_us
          AND s.ssl,false) AS verified
        FROM native_expected e LEFT JOIN native_activity a ON a.pid=e.pid
        LEFT JOIN native_ssl s ON s.pid=a.pid
      ) `
    : "";
  const activityTable = registeredReaders ? "native_activity" : "pg_stat_activity";
  const ownerPid = registeredReaders ? "$4::integer" : "pg_backend_pid()";
  const foreignClient = registeredReaders
    ? "NOT EXISTS(SELECT 1 FROM native_bindings own WHERE own.pid=native_activity.pid AND own.verified)"
    : "pid<>pg_backend_pid()";
  const additionalFields = registeredReaders
    ? `,
      (SELECT count(*)::integer FROM native_bindings) AS registered_clients,
      (SELECT count(*)::integer FROM native_bindings WHERE verified) AS verified_clients,
      pg_backend_pid() AS audit_pid,
      (current_user=$5::text AND current_database()=$6::text
        AND (SELECT server_id::text FROM pqe_meta.identity WHERE singleton)=$7::text
        AND current_setting('default_transaction_read_only')='on'
        AND current_setting('transaction_read_only')='on'
        AND current_setting('max_parallel_workers_per_gather')='0') AS audit_context,
      (SELECT count(*)::integer FROM pqe_control.generations WHERE state<>'retired') AS execution_generations,
      (SELECT count(*)::integer FROM pqe_control.operations WHERE phase<>'settled') AS execution_operations,
      (SELECT count(*)::integer FROM pqe_control.provider_generations WHERE state<>'retired') AS provider_generations,
      (SELECT count(*)::integer FROM pqe_control.provider_operations WHERE state<>'settled') AS provider_operations`
    : "";

  return `${prefix}SELECT
      EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=${ownerPid}
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND classid=1347503414::oid AND objid=6::oid AND objsubid=2
        AND mode='ExclusiveLock' AND granted) AS mutex,
      (SELECT count(*)::integer FROM ${activityTable} WHERE backend_type='client backend' AND ${foreignClient}) AS clients,
      (SELECT count(*)::integer FROM ${activityTable} WHERE backend_type='client backend' AND ${foreignClient} AND xact_start IS NOT NULL) AS transactions,
      (SELECT count(*)::integer FROM pg_prepared_xacts) AS prepared,
      maintenance.total AS maintenance,
      maintenance.kinds AS "maintenanceKinds",
      to_regclass('pqe_control.generations') IS NOT NULL AS generations,
      to_regclass('pqe_control.operations') IS NOT NULL AS operations${additionalFields}
      FROM (
        SELECT coalesce(sum(grouped.count),0)::integer AS total,
          coalesce(jsonb_agg(jsonb_build_object(
            'kind',grouped.kind,'databaseScope',grouped.database_scope,'count',grouped.count
          ) ORDER BY grouped.kind,grouped.database_scope),'[]'::jsonb) AS kinds
        FROM (
          SELECT CASE
            WHEN backend_type='autovacuum worker' THEN 'autovacuum'
            WHEN backend_type='parallel worker' THEN 'parallel'
            WHEN backend_type='io worker' THEN 'io'
            WHEN backend_type IN('logical replication worker','logical replication parallel worker') THEN 'logical'
            ELSE 'other'
          END AS kind,
          CASE
            WHEN datid IS NULL THEN 'none'
            WHEN datid=(SELECT oid FROM pg_database WHERE datname=current_database()) THEN 'current'
            ELSE 'other'
          END AS database_scope,
          count(*)::integer AS count
          FROM ${activityTable} WHERE pid<>pg_backend_pid() AND backend_type NOT IN(
            'client backend','autovacuum launcher','background writer','checkpointer','walwriter',
            'archiver','walsummarizer','logical replication launcher')
          AND NOT COALESCE(backend_type='io worker'
            AND current_setting('server_version_num')::integer BETWEEN 180000 AND 189999
            AND current_setting('io_method',true)='worker'
            AND current_setting('io_workers',true)='3'
            AND (SELECT count(*) FROM ${activityTable} WHERE backend_type='io worker')<=3
            AND datid IS NULL AND usesysid IS NULL AND xact_start IS NULL
            AND client_addr IS NULL AND client_hostname IS NULL AND client_port IS NULL
            AND backend_xid IS NULL AND backend_xmin IS NULL,false)
          GROUP BY kind,database_scope
        ) AS grouped
      ) AS maintenance`;
}

export function assertFingerprintQuiescenceCensus(facts) {
  assert.equal(facts.mutex, true, "CONTROL_V6_QUIESCENCE_MUTEX_LOST");
  assert.equal(facts.clients, 0, "CONTROL_V6_QUIESCENCE_OTHER_CLIENTS");
  assert.equal(facts.transactions, 0, "CONTROL_V6_QUIESCENCE_OTHER_TRANSACTIONS");
  assert.equal(facts.prepared, 0, "CONTROL_V6_QUIESCENCE_PREPARED_TRANSACTIONS");

  try {
    assert.equal(facts.maintenance, 0, "CONTROL_V6_QUIESCENCE_MAINTENANCE_ACTIVE");
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      for (const entry of facts.maintenanceKinds) {
        Object.freeze(entry);
      }

      Object.defineProperty(error, "maintenanceKinds", {
        value: Object.freeze(facts.maintenanceKinds),
        enumerable: true,
      });
    }

    throw error;
  }
}

/** Multi-transaction fingerprints require the guarded operator's continuous writer exclusion. */
export async function fingerprintQuiescenceGuard(
  client,
  profile,
  verifyOwnership,
  allowEmptyControl = false,
) {
  z.enum(["control", "pg18"]).parse(profile);
  z.boolean().parse(allowEmptyControl);
  assert.equal(
    typeof verifyOwnership,
    "function",
    "CONTROL_V6_QUIESCENT_FINGERPRINT_OWNER_REQUIRED",
  );
  await verifyOwnership();

  // The pinned PG18 profile has three asynchronous I/O helpers, with no session or transaction.
  // Keep unexpected counts, identities and all other non-allowlisted workers blocking.
  // Count and diagnostic groups share one filtered activity scan in the same statement.
  const statements = ["SELECT pg_stat_clear_snapshot()", fingerprintQuiescenceFactsSql()];

  if (!allowEmptyControl) {
    statements.push(executionOwnershipSql);

    if (profile === "control") {
      statements.push(providerOwnershipSql);
    }
  }

  // Fixed simple-query statements finish their implicit transaction before post-custody I/O.
  // Empty-schema qualification keeps ownership reads conditional on the complete census.
  const results = await client.query(statements.join(";\n"));

  assert.equal(Array.isArray(results), true, "CONTROL_V6_QUIESCENCE_BATCH_RESULTS");
  assert.equal(results.length, statements.length, "CONTROL_V6_QUIESCENCE_BATCH_RESULT_COUNT");

  for (const result of results) {
    assert.equal(result?.command, "SELECT", "CONTROL_V6_QUIESCENCE_BATCH_COMMAND");
    assert.equal(result.rowCount, 1, "CONTROL_V6_QUIESCENCE_BATCH_ROW_COUNT");
    assert.equal(Array.isArray(result.rows), true, "CONTROL_V6_QUIESCENCE_BATCH_ROWS");
    assert.equal(result.rows.length, 1, "CONTROL_V6_QUIESCENCE_BATCH_ROWS_LENGTH");
  }

  z.array(z.strictObject({ pg_stat_clear_snapshot: z.literal("") }))
    .length(1)
    .parse(results[0].rows);
  const facts = quiescenceFactsSchema.parse(results[1].rows[0]);
  let executionRows = null;
  let providerRows = null;

  if (!allowEmptyControl) {
    executionRows = quiescenceOwnershipRowsSchema.parse(results[2].rows);

    if (profile === "control") {
      providerRows = quiescenceOwnershipRowsSchema.parse(results[3].rows);
    }
  }

  assertFingerprintQuiescenceCensus(facts);

  if (!facts.generations || !facts.operations) {
    assert.equal(facts.generations, false, "CONTROL_V6_QUIESCENT_PARTIAL_CONTROL_SCHEMA");
    assert.equal(facts.operations, false, "CONTROL_V6_QUIESCENT_PARTIAL_CONTROL_SCHEMA");
    assert.equal(profile, "pg18", "CONTROL_V6_QUIESCENT_CONTROL_SCHEMA_MISSING");
    assert.equal(allowEmptyControl, true, "CONTROL_V6_QUIESCENT_CONTROL_SCHEMA_MISSING");
  } else if (allowEmptyControl) {
    await existingOwnershipQuiescent(client, profile);
  } else {
    assert.deepEqual(
      executionRows,
      [{ generations: 0, operations: 0 }],
      "CONTROL_V6_EXISTING_OWNERSHIP_NOT_QUIESCENT",
    );

    if (profile === "control") {
      assert.deepEqual(
        providerRows,
        [{ generations: 0, operations: 0 }],
        "CONTROL_V6_EXISTING_PROVIDER_OWNERSHIP_NOT_QUIESCENT",
      );
    }
  }

  await verifyOwnership();
}

const diagnosticIssueCodes = new Set([
  "invalid_type",
  "too_big",
  "too_small",
  "invalid_format",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "invalid_value",
  "custom",
]);
const diagnosticFields = new Set([
  "mutex",
  "clients",
  "transactions",
  "prepared",
  "maintenance",
  "generations",
  "operations",
  "relation_oid",
  "filenode",
  "main_bytes",
  "block_size",
  "relation_kind",
  "access_method",
  "has_descendants",
  "row_hash",
  "tuple_id",
  "cursor_key",
  "rows",
  "name",
  "rolname",
  "digest",
  "sequential_scan",
  "tid_scan",
  "index_scan",
  "index_only_scan",
  "bitmap_scan",
  "parallel_workers",
  "synchronized_scan",
]);

function diagnosticPath(path) {
  if (!Array.isArray(path)) {
    return [];
  }

  return path.slice(0, 8).map((part) => {
    if (typeof part === "number" && Number.isSafeInteger(part) && part >= 0 && part <= 512) {
      return part;
    }
    if (diagnosticFields.has(part)) {
      return part;
    }

    return "field";
  });
}

/** Retain only finite error categories and schema locations; never messages, rows or parameters. */
export function bootstrapFailureFacts(error) {
  if (error instanceof DatabaseError) {
    const sqlState = Object.getOwnPropertyDescriptor(error, "code")?.value;

    return {
      category: "postgresql",
      sqlState: typeof sqlState === "string" && /^[0-9A-Z]{5}$/u.test(sqlState) ? sqlState : null,
    };
  }

  if (error instanceof z.ZodError) {
    const issues = Object.getOwnPropertyDescriptor(error, "issues")?.value;

    if (!Array.isArray(issues)) {
      return { category: "schema", issues: [], overflow: false };
    }

    return {
      category: "schema",
      issues: issues.slice(0, 8).map((issue) => {
        if (issue === null || typeof issue !== "object") {
          return { code: "unclassified", path: [] };
        }

        const code = Object.getOwnPropertyDescriptor(issue, "code")?.value;
        const path = Object.getOwnPropertyDescriptor(issue, "path")?.value;

        return {
          code: diagnosticIssueCodes.has(code) ? code : "unclassified",
          path: diagnosticPath(path),
        };
      }),
      overflow: issues.length > 8,
    };
  }

  return { category: error instanceof assert.AssertionError ? "assertion" : "unclassified" };
}
