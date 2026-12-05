import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";
import { z } from "zod";
import { catalogContract } from "../../src/catalog/application/public-contract.ts";
import type { CatalogCursor } from "../../src/catalog/domain/registered-model.ts";
import type { ProgressiveEvent } from "../../src/protocol/progressive.ts";
import type { CursorCodec } from "../../src/shared/application/cursor.ts";

const savedRows = z
  .array(z.strictObject({ id: z.string(), price: z.string(), created: z.string() }))
  .length(6);

/** Mutate six owned fixture values atomically and restore their exact saved decimal strings. */
export async function qualifyCatalogPagination(options: {
  readonly admin: Client;
  readonly cursors: CursorCodec<CatalogCursor>;
  readonly profile: "pg17" | "pg18";
  readonly run: (input: unknown) => Promise<readonly ProgressiveEvent[]>;
  readonly rejects: (input: unknown, code: string) => Promise<void>;
}) {
  const select = {
    text: "SELECT id::text,price_minor::text AS price,created_us::text AS created FROM catalog.products WHERE tenant_id='tenant-1' ORDER BY id LIMIT 6",
  };
  const original = savedRows.parse((await options.admin.query(select)).rows);
  const update =
    "UPDATE catalog.products p SET price_minor=v.price,created_us=v.created FROM unnest($1::uuid[],$2::bigint[],$3::bigint[]) v(id,price,created) WHERE p.tenant_id='tenant-1' AND p.id=v.id";
  const ids = original.map((row) => row.id);
  const prices = original.map((_, index) =>
    index < 3 ? "9007199254740993" : "9223372036854775807",
  );
  const timestamps = original.map((_, index) =>
    index < 3 ? "9223372036854775807" : "9223372036854775806",
  );
  const directory = process.env.PQE_EVIDENCE_DIR;
  if (directory) {
    await writeFile(
      join(directory, `${options.profile}-catalog-pagination-backup.json`),
      JSON.stringify({ profile: options.profile, tenant: "tenant-1", original }, null, 2) + "\n",
      { mode: 0o600, flag: "wx" },
    );
  }
  try {
    assert.equal(
      (
        await options.admin.query({
          text: update,
          values: [ids, prices, timestamps],
        })
      ).rowCount,
      6,
    );
    for (const sort of ["newest", "priceAsc"] as const) {
      const binding = JSON.stringify([
        catalogContract.id,
        "tenant-1",
        "principal-1",
        "v1",
        "chairs",
        sort,
        "retail",
        "GEL",
        2,
      ]);
      const firstId = ids[0];
      assert.ok(firstId);
      let cursor =
        sort === "priceAsc"
          ? options.cursors.seal({ id: firstId, key: "9007199254740992" }, binding)
          : undefined;
      const observed: string[] = [];
      for (let page = 0; page < 3; page++) {
        const events = await options.run({
          categoryId: "chairs",
          sort,
          pageSize: 2,
          ...(cursor ? { cursor } : {}),
        });
        const initial = events[0];
        if (initial?.type !== "initial") {
          assert.fail("Catalog pagination requires an accepted initial");
        }
        assert.equal(initial.page.items.length, 2);
        const rows = initial.page.items.map((item) => catalogContract.base.parse(item));
        observed.push(...rows.map((row) => row.id));
        for (const row of rows) {
          const index = ids.indexOf(row.id);
          assert.ok(index >= 0);
          assert.equal(row.priceMinor, prices[index]);
        }
        const last = rows.at(-1);
        assert.ok(last);
        const next = initial.page.pageInfo.endCursor;
        if (sort === "newest" || page < 2) {
          assert.equal(initial.page.pageInfo.hasNextPage, true);
          assert.ok(next);
          const key = sort === "newest" ? timestamps[ids.indexOf(last.id)] : last.priceMinor;
          assert.ok(key);
          assert.deepEqual(options.cursors.open(next, binding), { id: last.id, key });
          if (page === 0) {
            // §18.1: pageSize is bound in the cursor; another pageSize restarts pagination.
            await options.rejects(
              { categoryId: "chairs", sort, pageSize: 3, cursor: next },
              "INVALID_CURSOR",
            );
          }
        } else {
          assert.deepEqual(initial.page.pageInfo, { endCursor: null, hasNextPage: false });
        }
        cursor = next ?? undefined;
      }
      const expected =
        sort === "newest" ? [...ids.slice(0, 3).reverse(), ...ids.slice(3).reverse()] : ids;
      assert.deepEqual(observed, expected);
      assert.equal(new Set(observed).size, 6);
    }
  } finally {
    assert.equal(
      (
        await options.admin.query({
          text: update,
          values: [ids, original.map((row) => row.price), original.map((row) => row.created)],
        })
      ).rowCount,
      6,
    );
    assert.deepEqual(savedRows.parse((await options.admin.query(select)).rows), original);
  }
  if (directory) {
    await writeFile(
      join(directory, `${options.profile}-catalog-pagination.json`),
      JSON.stringify(
        {
          profile: options.profile,
          source: "real owned PostgreSQL with verified TLS",
          rows: 6,
          pageSize: 2,
          pagesPerSort: 3,
          sorts: ["newest", "priceAsc"],
          tiesCrossPageBoundary: true,
          exactKeys: ["9007199254740993", "9223372036854775806", "9223372036854775807"],
          duplicateOrOmittedRows: 0,
          fixtureValuesRestoredExactly: true,
        },
        null,
        2,
      ) + "\n",
    );
  }
}
