import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { connectionConfig, guardProfile, qualificationSet } from "./profiles.mjs";

// Fixed SQL literals for otherwise valid rows. Never copy a delivery context into an error.
const relations = [
  ["catalog.memberships", "'principal', 'v1'"],
  ["catalog.products", "gen_random_uuid(), 'Product', 100, 'GEL', 1"],
  ["catalog.reviews", "gen_random_uuid(), NULL, 0"],
  ["catalog.delivery_contexts", "'principal', 'context', 'v1', 'unused'"],
  ["work_items.memberships", "'principal', 'v1', 'board'"],
  ["work_items.items", "'WK-000001', 'board', 'Item', 1, 1"],
  ["work_items.enrichment", "'WK-000001', 1, 'Owner', ARRAY['label'], 1"],
] as const;

async function checkVisibility(reader: Client, tenant: string | null): Promise<void> {
  // Omit tenant predicates so the only filter here is the installed reader policy.
  for (const [relation] of relations) {
    const { rows } = await reader.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM ${relation} ORDER BY tenant_id`,
    );
    assert.deepEqual(rows, tenant === null ? [] : [{ tenant_id: tenant }], relation);
  }
}

for (const profile of ["pg17", "pg18"] as const) {
  void test(`${profile}: all source tables reject an empty tenant ID`, async () => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const owner = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    try {
      await owner.connect();
      for (const [relation, values] of relations) {
        await owner.query("BEGIN");
        try {
          await assert.rejects(
            owner.query(`INSERT INTO ${relation} VALUES ('', ${values})`),
            { code: "23514", constraint: "tenant_id_nonempty" },
            relation,
          );
        } finally {
          await owner.query("ROLLBACK");
        }
      }
    } finally {
      await owner.end();
    }
  });

  void test(`${profile}: source RLS denies missing, empty and reset scopes on one reader session`, async () => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const reader = new Client(await connectionConfig(profile, "pqe_pro_reader"));
    try {
      await reader.connect();
      // The CHECK prevents empty rows, so visibility alone cannot detect removal
      // of the independent empty-setting guard from an installed policy.
      const policies = await reader.query<{ relation: string; qual: string }>(
        "SELECT schemaname || '.' || tablename AS relation, qual FROM pg_policies WHERE schemaname IN ('catalog','work_items') AND policyname = 'tenant_scope'",
      );
      assert.deepEqual(
        policies.rows.map((row) => row.relation).sort(),
        relations.map(([name]) => name).sort(),
      );
      for (const { relation, qual } of policies.rows) {
        assert.match(
          qual,
          /NULLIF\(current_setting\('pqe\.tenant_id'::text, true\), ''::text\)/iu,
          relation,
        );
      }
      await checkVisibility(reader, null);
      for (const [scope, finish] of [
        ["tenant-1", "ROLLBACK"],
        ["tenant-2", "COMMIT"],
        ["", "ROLLBACK"],
      ] as const) {
        await reader.query("BEGIN READ ONLY");
        try {
          await reader.query("SELECT set_config('pqe.tenant_id', $1, true)", [scope]);
          await checkVisibility(reader, scope === "" ? null : scope);
        } finally {
          await reader.query(finish);
        }
        await checkVisibility(reader, null);
      }
    } finally {
      await reader.end();
    }
  });
}
