import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  controlOutcomeLookupV2Query,
  controlOutcomeLookupV2Signature,
} from "../../src/execution/infrastructure/coordination/outcome-lookup-function.ts";
import type { GuardedControlV6NativeFixture } from "./control-v6-native-scenarios.ts";

const rowsSchema = z
  .array(
    z.strictObject({
      state: z.enum([
        "found",
        "forbidden",
        "missing",
        "conflict",
        "argument_rejected",
        "isolation_unsupported",
      ]),
      value: z.unknown(),
    }),
  )
  .length(1);

/** Uses only the existing owner actor and rolls back changes to this fixture's new generation. */
export async function runControlOutcomeLookupNative(fixture: GuardedControlV6NativeFixture) {
  const client = fixture.lockOwner;
  const generation = fixture.binding.generation;
  const credentialHash = createHash("sha256").update(fixture.credential).digest("hex");
  const commandId = randomUUID();
  const foreignGeneration = randomUUID();
  const hash = "b".repeat(64);
  const expected = { committed: true, generation };
  const evidence: { scenario: string; state: string }[] = [];

  async function scenario(
    name: string,
    options: {
      state?: string;
      active?: boolean;
      credentialHash?: string | null;
      hash?: string;
      missing?: boolean;
      unscoped?: boolean;
      foreignScope?: boolean;
      generation?: string;
      repeatableRead?: boolean;
      commandId?: string | null;
    },
    result: string,
  ) {
    let outcomeScope: string | null = generation;
    if (options.unscoped) {
      outcomeScope = null;
    } else if (options.foreignScope) {
      outcomeScope = foreignGeneration;
    }

    await client.query(options.repeatableRead ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    try {
      await client.query({
        text: "UPDATE pqe_control.generations SET state=$1 WHERE id=$2",
        values: [options.state ?? "active", generation],
      });

      if (!options.missing) {
        await client.query({
          text: "INSERT INTO pqe_control.outcomes(command_id,command_hash,outcome,epoch,scope_generation) VALUES($1,$2,$3::jsonb,$4,$5)",
          values: [commandId, hash, JSON.stringify(expected), fixture.token.epoch, outcomeScope],
        });
      }
      await client.query("SET LOCAL ROLE pqe_control_writer_1");

      const response = rowsSchema.parse(
        (
          await client.query<Record<string, unknown>>({
            ...controlOutcomeLookupV2Query,
            values: [
              options.generation ?? generation,
              options.commandId === undefined ? commandId : options.commandId,
              options.hash ?? hash,
              options.active ?? true,
              options.credentialHash === undefined ? credentialHash : options.credentialHash,
            ],
          })
        ).rows,
      );
      assert.deepEqual(response, [{ state: result, value: result === "found" ? expected : null }]);
      evidence.push({ scenario: name, state: result });
    } finally {
      await client.query("ROLLBACK");
    }
  }

  assert.deepEqual(
    (
      await client.query({
        text: "SELECT EXISTS(SELECT 1 FROM pqe_control.generations WHERE id=$1) AS present",
        values: [foreignGeneration],
      })
    ).rows,
    [{ present: false }],
  );
  assert.deepEqual(
    (
      await client.query({
        text: "SELECT has_function_privilege('pqe_control_writer_1',$1,'EXECUTE') AS writer,has_function_privilege('pqe_pro_reader',$1,'EXECUTE') AS reader",
        values: [controlOutcomeLookupV2Signature],
      })
    ).rows,
    [{ writer: true, reader: false }],
  );

  for (const state of ["active", "draining", "orphan", "fenced", "retired"]) {
    for (const active of [false, true]) {
      const allowed =
        state === "active" || (!active && (state === "draining" || state === "orphan"));
      await scenario(
        `${state}/active-required=${String(active)}`,
        { state, active },
        allowed ? "found" : "forbidden",
      );
    }
  }
  const foreignCredential = credentialHash === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
  await scenario("foreign-credential", { credentialHash: foreignCredential }, "forbidden");
  await scenario("trusted-scoped-reader", { credentialHash: null }, "found");
  await scenario("body-hash-conflict", { hash: "c".repeat(64) }, "conflict");
  await scenario("missing-outcome", { missing: true }, "missing");
  await scenario("legacy-unscoped-outcome", { unscoped: true }, "missing");
  await scenario("foreign-outcome-scope", { foreignScope: true }, "missing");
  await scenario("foreign-generation", { generation: foreignGeneration }, "forbidden");
  await scenario("malformed-hash", { hash: "invalid" }, "argument_rejected");
  await scenario("null-command", { commandId: null }, "argument_rejected");
  await scenario("unsupported-isolation", { repeatableRead: true }, "isolation_unsupported");
  await fixture.assertOwnershipCheckpoint();

  return {
    executed: true,
    scenarios: evidence,
    actorsAdded: 0,
    businessCalls: 0,
    durableStateChanges: 0,
  };
}
