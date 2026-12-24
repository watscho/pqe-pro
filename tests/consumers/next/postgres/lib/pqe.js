import { defineContract, defineQuery } from "@pqe-pro/core";
import { sharedPqe } from "@pqe-pro/next";
import { createPqe } from "@pqe-pro/node";
import { PostgresSource } from "@pqe-pro/source-postgres";
import { cookies } from "next/headers";
import { z } from "zod";

export const contract = defineContract({
  id: "product.v1",
  mode: "card",
  input: z.strictObject({ id: z.uuid() }),
  base: z.strictObject({ id: z.uuid(), image: z.string().nullable() }),
  groups: {
    price: z.strictObject({ minor: z.string() }),
    broken: z.strictObject({ minor: z.string() }),
  },
});

const oneProduct = { parameters: z.tuple([z.uuid()]), maxRows: 1, maxBytes: 2048 };
// No statement names the tenant: only the row-level security of the database separates them.
const variants = [
  {
    ...oneProduct,
    id: "product",
    text: "SELECT id, image_url AS image FROM catalog.products WHERE id = $1",
    row: contract.base,
  },
  {
    ...oneProduct,
    id: "price",
    text: "SELECT price_minor::text AS minor FROM catalog.products WHERE id = $1",
    row: contract.groups.price,
  },
  {
    ...oneProduct,
    id: "broken",
    text: "SELECT prise AS minor FROM catalog.products WHERE id = $1",
    row: contract.groups.broken,
  },
];

const group = (variant) => ({
  source: "catalog",
  async load({ ids }, context) {
    const [id] = ids;
    const rows = await context.call(
      "catalog",
      { variant, parameters: [id] },
      z.array(contract.groups[variant]),
    );
    return [{ id, result: { status: "ready", value: rows[0] } }];
  },
});
const product = defineQuery({
  contract,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
  root: {
    source: "catalog",
    async load({ id }, context) {
      const items = await context.call(
        "catalog",
        { variant: "product", parameters: [id] },
        z.array(contract.base),
      );
      return { items, pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: { price: group("price"), broken: group("broken") },
});

export async function currentUser() {
  const tenant = (await cookies()).get("tenant")?.value;
  return tenant === undefined
    ? null
    : { tenantId: tenant, principalId: "ann", authScopeVersion: "1", context: null };
}

export const pqe = sharedPqe(() =>
  createPqe({
    queries: [product],
    sources: (host) => [new PostgresSource(JSON.parse(process.env.TEST_DATABASE), variants, host)],
    memoryBytes: 256 * 1024 * 1024,
    identity: (_request) => currentUser(),
    onError({ error, group }) {
      process.stdout.write(`[test] ${group}: ${error.message}: ${error.cause?.message}\n`);
    },
  }),
);
