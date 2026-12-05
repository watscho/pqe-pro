import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { controlInstallationSteps } from "../../src/exports/coordination.ts";
import { guardProfile, connectionConfig, type ProfileName } from "./profiles.mjs";

// The exported installation steps must build exactly the control schema of the qualified fixture
// chain (control schema, v2, v3, provider v4, v5, then the seven function installations). Both
// chains run as the owner of a source component profile inside a transaction that is rolled back,
// so the profile keeps no role, schema or row. Provider objects and grants to provider roles are
// out of scope: the coordination package does not ship the provider ledger.

const fixtureChain = [
  "tests/pro/control-schema.sql",
  "tests/pro/control-v2.sql",
  "tests/pro/control-v3.sql",
  "tests/pro/provider-v4.sql",
  "tests/pro/control-v5.sql",
];
const fixtureRoles = [
  "pqe_control_writer",
  "pqe_provider_writer",
  "pqe_control_writer_1",
  "pqe_control_writer_2",
  "pqe_control_writer_3",
  "pqe_provider_writer_1",
  "pqe_provider_writer_2",
];

const acl = (column: string, kind: string, owner: string) =>
  `(SELECT coalesce(string_agg(format('%s:%s:%s',
      CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
      a.privilege_type, a.is_grantable), ',' ORDER BY 1),'')
    FROM aclexplode(coalesce(${column},acldefault('${kind}',${owner}))) AS a
    WHERE a.grantee=0 OR pg_get_userbyid(a.grantee) NOT LIKE 'pqe\\_provider\\_writer%')`;

const fingerprintQueries: Readonly<Record<string, string>> = {
  schema: `SELECT n.nspname, pg_get_userbyid(n.nspowner) AS owner, ${acl("n.nspacl", "n", "n.nspowner")} AS acl
    FROM pg_namespace AS n WHERE n.nspname='pqe_control'`,
  identityGrants: `SELECT ${acl("c.relacl", "r", "c.relowner")} AS acl
    FROM pg_class AS c WHERE c.oid='pqe_meta.identity'::regclass`,
  relations: `SELECT c.relname, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity,
      pg_get_userbyid(c.relowner) AS owner,
      ${acl("c.relacl", "r", "c.relowner")} AS acl
    FROM pg_class AS c JOIN pg_namespace AS n ON n.oid=c.relnamespace
    WHERE n.nspname='pqe_control' AND c.relname NOT LIKE 'provider\\_%'
    ORDER BY c.relname`,
  columns: `SELECT c.relname, a.attnum, a.attname, format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull, pg_get_expr(d.adbin,d.adrelid) AS default_value, a.attidentity, a.attgenerated
    FROM pg_attribute AS a JOIN pg_class AS c ON c.oid=a.attrelid
    JOIN pg_namespace AS n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef AS d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE n.nspname='pqe_control' AND c.relkind='r' AND c.relname NOT LIKE 'provider\\_%'
      AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY c.relname, a.attnum`,
  constraints: `SELECT c.relname, k.conname, k.contype, pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint AS k JOIN pg_class AS c ON c.oid=k.conrelid
    JOIN pg_namespace AS n ON n.oid=c.relnamespace
    WHERE n.nspname='pqe_control' AND c.relname NOT LIKE 'provider\\_%'
    ORDER BY c.relname, k.conname`,
  indexes: `SELECT i.indexname, i.indexdef FROM pg_indexes AS i
    WHERE i.schemaname='pqe_control' AND i.tablename NOT LIKE 'provider\\_%'
    ORDER BY i.indexname`,
  triggers: `SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger AS t JOIN pg_class AS c ON c.oid=t.tgrelid
    JOIN pg_namespace AS n ON n.oid=c.relnamespace
    WHERE n.nspname='pqe_control' AND NOT t.tgisinternal
    ORDER BY c.relname, t.tgname`,
  functions: `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
      pg_get_function_result(p.oid) AS result, md5(p.prosrc) AS body, p.provolatile, p.prosecdef,
      p.proparallel, p.proconfig, l.lanname, pg_get_userbyid(p.proowner) AS owner,
      ${acl("p.proacl", "f", "p.proowner")} AS acl
    FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid=p.pronamespace
    JOIN pg_language AS l ON l.oid=p.prolang
    WHERE n.nspname='pqe_control' AND p.proname NOT LIKE 'provider\\_%'
    ORDER BY p.proname, 2`,
  authority: `SELECT singleton, epoch, owner, lease_until::text FROM pqe_control.authority`,
};

async function fingerprint(client: Client) {
  const result: Record<string, unknown> = {};
  for (const [name, text] of Object.entries(fingerprintQueries)) {
    result[name] = (await client.query(text)).rows;
  }
  const tables = (
    await client.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class AS c JOIN pg_namespace AS n ON n.oid=c.relnamespace
        WHERE n.nspname='pqe_control' AND c.relkind='r' AND c.relname NOT LIKE 'provider\\_%'
        ORDER BY c.relname`,
    )
  ).rows.map((row) => row.relname);
  const contents: Record<string, unknown> = {};
  for (const table of tables) {
    contents[table] = table.endsWith("_installations")
      ? (
          await client.query(
            `SELECT version, digest, installed_by FROM pqe_control.${table} ORDER BY version`,
          )
        ).rows
      : (await client.query(`SELECT count(*)::integer AS rows FROM pqe_control.${table}`)).rows;
  }
  result.contents = contents;
  return result;
}

async function inRolledBackTransaction<T>(
  client: Client,
  roles: readonly string[],
  install: () => Promise<void>,
  observe: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    for (const role of roles) {
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
    }
    await install();
    return await observe();
  } finally {
    await client.query("ROLLBACK");
  }
}

for (const profile of ["pg17", "pg18"] satisfies readonly ProfileName[]) {
  void test(`${profile}: the exported control installation steps build the qualified control schema`, async () => {
    await guardProfile(profile);
    const owner = new Client({
      ...(await connectionConfig(profile, "pqe_pro_owner")),
      statement_timeout: 10000,
      query_timeout: 12000,
      application_name: "pqe.pro.control-ledger",
    });
    await owner.connect();
    try {
      const absent = (
        await owner.query<{ schema: string | null; roles: number }>(
          `SELECT to_regnamespace('pqe_control')::text AS schema,
            (SELECT count(*)::integer FROM pg_roles WHERE rolname LIKE 'pqe\\_control\\_writer%'
              OR rolname LIKE 'pqe\\_provider\\_writer%') AS roles`,
        )
      ).rows[0];
      assert.deepEqual(
        absent,
        { schema: null, roles: 0 },
        "the source profile has no control objects",
      );
      assert.equal(
        (
          await owner.query<{ identity: string | null }>(
            "SELECT to_regclass('pqe_meta.identity')::text AS identity",
          )
        ).rows[0]?.identity,
        "pqe_meta.identity",
      );

      const qualified = await inRolledBackTransaction(
        owner,
        fixtureRoles,
        async () => {
          for (const path of fixtureChain) {
            await owner.query(await readFile(path, "utf8"));
          }
          for (const step of controlInstallationSteps.slice(1)) {
            await owner.query(step.installSql);
          }
        },
        () => fingerprint(owner),
      );
      const exported = await inRolledBackTransaction(
        owner,
        ["pqe_control_writer"],
        async () => {
          for (const step of controlInstallationSteps) {
            await owner.query(step.installSql);
          }
        },
        () => fingerprint(owner),
      );

      for (const name of Object.keys(qualified)) {
        assert.deepEqual(exported[name], qualified[name], `${profile}: ${name} differs`);
      }
      assert.ok(
        (qualified.functions as unknown[]).length > 0 &&
          (qualified.relations as unknown[]).length > 0,
      );
      assert.deepEqual(
        (await owner.query("SELECT to_regnamespace('pqe_control')::text AS schema")).rows[0],
        { schema: null },
        "both installations were rolled back",
      );
    } finally {
      await owner.end();
    }
  });
}
