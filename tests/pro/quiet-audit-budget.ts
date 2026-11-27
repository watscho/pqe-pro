import assert from "node:assert/strict";
import type { Client } from "pg";
import { z } from "zod";
import type { QuietAuditProfile } from "./quiet-audit-contracts.ts";

const configuredBudgetSchema = z.strictObject({
  max: z.literal(64),
  reserve: z.literal(8),
  controller: z.literal(3),
  generation: z.literal(13),
});

export const quietInitialBudgetBaselineSchema = z.strictObject({
  authorityRows: z.literal(1),
  epoch: z.literal("0"),
  ownerAbsent: z.literal(true),
  initialLease: z.literal(true),
  budgets: z.literal(0),
  generations: z.literal(0),
  allocations: z.literal(0),
  operations: z.literal(0),
  outcomes: z.literal(0),
  resources: z.literal(0),
  providerGenerations: z.literal(0),
  providerOperations: z.literal(0),
});

export type QuietInitialBudgetBaseline = z.infer<typeof quietInitialBudgetBaselineSchema>;

/** An absent budget is valid only before the first coordination mutation. */
export function classifyQuietBudgetBaseline(
  rawBudgets: unknown,
  initialState: unknown,
): "configured" | "initial" {
  const budgets = z.array(configuredBudgetSchema).max(1).parse(rawBudgets);

  if (budgets.length === 1) {
    return "configured";
  }

  assert.equal(
    quietInitialBudgetBaselineSchema.safeParse(initialState).success,
    true,
    "QUIET_INITIAL_BUDGET_STATE_UNCONFIRMED",
  );

  return "initial";
}

/** Reads remain under the caller's database mutex and independent quiescence checks. */
export async function observeQuietBudgetBaseline(
  client: Client,
  profile: QuietAuditProfile,
  serverId: string,
): Promise<"configured" | "initial"> {
  const budgets = await client.query<Record<string, unknown>>({
    text: `SELECT max_units AS max,operations_reserve AS reserve,controller_units AS controller,generation_units AS generation
      FROM pqe_control.budgets WHERE server_id=$1::uuid LIMIT 2`,
    values: [serverId],
  });

  if (budgets.rows.length > 0) {
    return classifyQuietBudgetBaseline(budgets.rows, undefined);
  }

  const providerCounts =
    profile === "control"
      ? `(SELECT count(*)::integer FROM pqe_control.provider_generations) AS "providerGenerations",
         (SELECT count(*)::integer FROM pqe_control.provider_operations) AS "providerOperations"`
      : '0::integer AS "providerGenerations",0::integer AS "providerOperations"';
  const initial = await client.query<Record<string, unknown>>(`SELECT
    (SELECT count(*)::integer FROM pqe_control.authority) AS "authorityRows",
    (SELECT epoch::text FROM pqe_control.authority WHERE singleton) AS epoch,
    (SELECT owner IS NULL FROM pqe_control.authority WHERE singleton) AS "ownerAbsent",
    (SELECT lease_until='-infinity'::timestamptz FROM pqe_control.authority WHERE singleton) AS "initialLease",
    (SELECT count(*)::integer FROM pqe_control.budgets) AS budgets,
    (SELECT count(*)::integer FROM pqe_control.generations) AS generations,
    (SELECT count(*)::integer FROM pqe_control.allocations) AS allocations,
    (SELECT count(*)::integer FROM pqe_control.operations) AS operations,
    (SELECT count(*)::integer FROM pqe_control.outcomes) AS outcomes,
    (SELECT count(*)::integer FROM pqe_control.resources) AS resources,
    ${providerCounts}`);

  assert.equal(initial.rows.length, 1, "QUIET_INITIAL_BUDGET_ROW_COUNT");

  return classifyQuietBudgetBaseline(budgets.rows, initial.rows[0]);
}
