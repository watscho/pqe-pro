import type { Client } from "pg";
import {
  assembleControlV6LedgerFingerprint,
  controlV6LedgerRelations,
  controlV6RelationFingerprint,
  type ControlV6LedgerRelation,
} from "./control-v6-native-guards.ts";
import { withNativeAuditReaders } from "./native-audit-readers.ts";
import { nativeAuditQuiescence } from "./native-audit-quiescence.ts";
import { observeNativeReadSet } from "./native-read-set.ts";

/** Hash the complete retained control ledger within the existing read-only audit allocation. */
export async function auditRetainedControlLedger(input: {
  readonly owner: Client;
  readonly expected: { readonly database: string; readonly id: string };
  readonly excludedGeneration: string | undefined;
  readonly ownUnscopedCommands: readonly string[];
  readonly verifyBoundary: () => Promise<void>;
}) {
  return await withNativeAuditReaders({
    owner: input.owner,
    expected: input.expected,
    verifyBoundary: input.verifyBoundary,
    work: async (readers) => {
      const relation = (member: Client, name: ControlV6LedgerRelation) =>
        controlV6RelationFingerprint(
          member,
          name,
          input.excludedGeneration,
          input.ownUnscopedCommands,
          () => nativeAuditQuiescence(readers, member, input.verifyBoundary),
          "quiescent",
        );
      const auxiliary = async () => {
        const values = [];

        for (const name of controlV6LedgerRelations) {
          if (name === "operations" || name === "outcomes") {
            continue;
          }

          values.push(await relation(readers.owner, name));
        }

        return values;
      };
      const [small, operations, outcomes] = await observeNativeReadSet([
        auxiliary(),
        relation(readers.operations, "operations"),
        relation(readers.outcomes, "outcomes"),
      ]);

      return assembleControlV6LedgerFingerprint([...small, operations, outcomes]);
    },
  });
}
