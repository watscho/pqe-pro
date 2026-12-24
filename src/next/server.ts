import type {
  ExecutionInput,
  GenericQueryEngine,
} from "../execution/application/generic-engine.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { executeSsr } from "../execution/application/ssr.ts";
import { validatePublicSnapshot } from "../protocol/snapshot.ts";
import type { PublicSnapshot } from "../protocol/progressive.ts";
import { connection } from "./connection.ts";

export interface NextQuerySeed {
  readonly groups: readonly string[];
  readonly snapshot: PublicSnapshot;
}

/** Wait for a real App Router request before building identity readers or executing a query. */
export async function executeNextQuery<I, B extends Entity, S extends Schemas>(
  engine: GenericQueryEngine,
  contract: PublicContract<I, B, S>,
  groups: readonly Extract<keyof S, string>[],
  request: () => ExecutionInput | Promise<ExecutionInput>,
): Promise<NextQuerySeed> {
  const selected = Object.freeze([...groups]);
  await connection();
  const snapshot = await executeSsr(engine, contract, selected, await request());
  return Object.freeze({
    groups: selected,
    snapshot: validatePublicSnapshot(contract, selected, snapshot),
  });
}
