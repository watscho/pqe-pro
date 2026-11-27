import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { Client } from "pg";
import { z } from "zod";
import {
  controlOperationV8AttestationSql,
  controlOperationV8Definitions,
  controlOperationV8Digest,
  controlOperationV8Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  controlOutcomeLookupV2AttestationSql,
  controlOutcomeLookupV2Definitions,
  controlOutcomeLookupV2Digest,
  controlOutcomeLookupV2Version,
} from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import {
  registeredSessionBorrowV2AttestationSql,
  registeredSessionBorrowV2Definitions,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2Version,
} from "../../src/execution/infrastructure/coordination/registered-session-function.ts";

const writerRoleSchema = z.enum([
  "pqe_control_writer_1",
  "pqe_control_writer_2",
  "pqe_control_writer_3",
]);
const scopedRoleCommands = Object.freeze({
  pqe_control_writer_1: "SET LOCAL ROLE pqe_control_writer_1",
  pqe_control_writer_2: "SET LOCAL ROLE pqe_control_writer_2",
  pqe_control_writer_3: "SET LOCAL ROLE pqe_control_writer_3",
});
const contracts = [
  {
    name: "operations_v8",
    sql: controlOperationV8AttestationSql,
    version: controlOperationV8Version,
    digest: controlOperationV8Digest,
    definitions: controlOperationV8Definitions,
  },
  {
    name: "outcome_lookup_v2",
    sql: controlOutcomeLookupV2AttestationSql,
    version: controlOutcomeLookupV2Version,
    digest: controlOutcomeLookupV2Digest,
    definitions: controlOutcomeLookupV2Definitions,
  },
  {
    name: "registered_session_borrow_v2",
    sql: registeredSessionBorrowV2AttestationSql,
    version: registeredSessionBorrowV2Version,
    digest: registeredSessionBorrowV2Digest,
    definitions: registeredSessionBorrowV2Definitions,
  },
];

/** Use one already owned connection; all authority/catalog facts remain read-only. */
export async function runFunctionAttestationNative(actor: Client, rawRole: unknown) {
  const role = writerRoleSchema.parse(rawRole);
  let assertions = 0;
  let maximumQueryMs = 0;
  await actor.query("BEGIN READ ONLY");

  try {
    await actor.query("SET LOCAL statement_timeout='250ms'");
    await actor.query(scopedRoleCommands[role]);

    for (const contract of contracts) {
      const first = contract.definitions[0];
      assert.ok(first);
      const cases = [
        { name: "valid", definitions: contract.definitions, qualified: true },
        { name: "missing", definitions: contract.definitions.slice(0, -1), qualified: false },
        { name: "overflow", definitions: [...contract.definitions, first], qualified: false },
        {
          name: "deep_overflow",
          definitions: [...contract.definitions, ...contract.definitions, ...contract.definitions],
          qualified: false,
        },
        {
          name: "bad_body",
          definitions: [
            { ...first, body: first.body + "\n-- deliberately different attestation body" },
            ...contract.definitions.slice(1),
          ],
          qualified: false,
        },
      ];

      for (const scenario of cases) {
        const started = performance.now();
        const result = await actor.query<Record<string, unknown>>({
          text: contract.sql,
          values: [contract.version, contract.digest, JSON.stringify(scenario.definitions)],
        });
        maximumQueryMs = Math.max(maximumQueryMs, performance.now() - started);
        assert.deepEqual(
          result.rows,
          [{ qualified: scenario.qualified }],
          `${contract.name}:${scenario.name}`,
        );
        assertions++;
      }
    }
  } finally {
    await actor.query("ROLLBACK");
  }

  return { contracts: contracts.length, assertions, maximumQueryMs, statementDeadlineMs: 250 };
}
