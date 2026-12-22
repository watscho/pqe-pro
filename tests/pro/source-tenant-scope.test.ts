import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { connectionConfig, guardProfile, qualificationSet } from "./profiles.mjs";

// Fixed SQL literals for otherwise valid rows. Never copy a delivery context into an error.
const relations = [
  ["catalog.memberships", "'principal', 'v1'"],
  ["catalog.products", "gen_random_uuid(), 'Product', 100, 'GEL', 1, NULL"],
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
  void test(`${profile}: the catalog stores 512 UTF-8 bytes of image URL and rejects 513`, async () => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const owner = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    const prefix = "https://images.pqe.example/";
    const url = prefix + "x".repeat(512 - Buffer.byteLength(prefix + "青")) + "青";
    const insert = `INSERT INTO catalog.products (tenant_id, id, name, price_minor, currency, created_us, image_url)
      VALUES ('tenant-1', gen_random_uuid(), 'Product', 100, 'GEL', 1, $1) RETURNING image_url`;
    try {
      await owner.connect();
      await owner.query("BEGIN");
      try {
        assert.deepEqual((await owner.query(insert, [url])).rows, [{ image_url: url }]);
        await assert.rejects(owner.query(insert, [url + "x"]), {
          code: "23514",
          constraint: "product_image_bytes",
        });
      } finally {
        await owner.query("ROLLBACK");
      }
    } finally {
      await owner.end();
    }
  });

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

  void test(`${profile}: board memberships are unique per principal and board in each tenant`, async () => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const owner = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    try {
      await owner.connect();
      const { rows } = await owner.query<{ tenant_id: string; total: number; review: number }>(
        `SELECT tenant_id, count(*)::int AS total,
                count(*) FILTER (WHERE board_id LIKE '%-review')::int AS review
           FROM work_items.items GROUP BY tenant_id ORDER BY tenant_id`,
      );
      assert.deepEqual(
        rows,
        [1, 2, 3, 4].map((tenant) => ({ tenant_id: `tenant-${tenant}`, total: 25000, review: 19 })),
      );
      // A new scope version must not create another grant for the same board.
      await owner.query("BEGIN");
      try {
        await assert.rejects(
          owner.query(
            "INSERT INTO work_items.memberships (tenant_id, principal_id, scope_version, board_id) VALUES ('tenant-1', 'principal-1', 'v2', 'board-1-review')",
          ),
          { code: "23505", constraint: "memberships_pkey" },
        );
      } finally {
        await owner.query("ROLLBACK");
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
