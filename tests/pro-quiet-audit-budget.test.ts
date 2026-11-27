import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyQuietBudgetBaseline,
  type QuietInitialBudgetBaseline,
} from "./pro/quiet-audit-budget.ts";

const configured = { max: 64, reserve: 8, controller: 3, generation: 13 };
const initial: QuietInitialBudgetBaseline = {
  authorityRows: 1,
  epoch: "0",
  ownerAbsent: true,
  initialLease: true,
  budgets: 0,
  generations: 0,
  allocations: 0,
  operations: 0,
  outcomes: 0,
  resources: 0,
  providerGenerations: 0,
  providerOperations: 0,
};

await test("quiet audit accepts the exact configured budget with existing history", () => {
  assert.equal(classifyQuietBudgetBaseline([configured], undefined), "configured");
});

await test("quiet audit accepts an absent budget only with the complete initial ledger proof", () => {
  assert.equal(classifyQuietBudgetBaseline([], initial), "initial");
});

for (const field of [
  "budgets",
  "generations",
  "allocations",
  "operations",
  "outcomes",
  "resources",
  "providerGenerations",
  "providerOperations",
] as const) {
  await test(`quiet audit rejects an absent budget with any retained ${field} row`, () => {
    assert.throws(
      () => classifyQuietBudgetBaseline([], { ...initial, [field]: 1 }),
      /QUIET_INITIAL_BUDGET_STATE_UNCONFIRMED/u,
    );
  });
}

for (const [name, override] of [
  ["used authority epoch", { epoch: "1" }],
  ["numeric epoch coercion", { epoch: 0 }],
  ["retained owner", { ownerAbsent: false }],
  ["advanced lease", { initialLease: false }],
  ["missing authority", { authorityRows: 0 }],
  ["multiple authority rows", { authorityRows: 2 }],
  ["unknown proof field", { ignoredDebt: 0 }],
  ["missing proof field", { outcomes: undefined }],
] as const) {
  await test(`quiet audit rejects an absent budget with ${name}`, () => {
    assert.throws(
      () => classifyQuietBudgetBaseline([], { ...initial, ...override }),
      /QUIET_INITIAL_BUDGET_STATE_UNCONFIRMED/u,
    );
  });
}

for (const [name, override] of [
  ["maximum", { max: 65 }],
  ["operations reserve", { reserve: 7 }],
  ["controller allocation", { controller: 4 }],
  ["generation allocation", { generation: 12 }],
  ["numeric coercion", { max: "64" }],
  ["unknown configuration", { extraUnits: 1 }],
] as const) {
  await test(`quiet audit never substitutes the initial proof for an invalid configured ${name}`, () => {
    assert.throws(() => classifyQuietBudgetBaseline([{ ...configured, ...override }], initial));
  });
}

await test("quiet audit rejects duplicate configured budget rows before selecting one", () => {
  assert.throws(() => classifyQuietBudgetBaseline([configured, configured], initial));
});

await test("quiet audit rejects missing initial evidence and a malformed budget batch", () => {
  assert.throws(() => classifyQuietBudgetBaseline([], undefined));
  assert.throws(() => classifyQuietBudgetBaseline(configured, initial));
});
