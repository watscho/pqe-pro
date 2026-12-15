import { createRequire } from "node:module";

import type {
  ExecutionInput,
  GenericQueryEngine,
} from "../execution/application/generic-engine.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { executeSsr } from "../execution/application/ssr.ts";
import { validatePublicSnapshot } from "../protocol/snapshot.ts";
import type { PublicSnapshot } from "../protocol/progressive.ts";

function isNextServer(value: unknown): value is { connection(): Promise<void> } {
  return (
    typeof value === "object" &&
    value !== null &&
    "connection" in value &&
    typeof value.connection === "function"
  );
}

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
  // Load the host peer at the request boundary. Its full build toolchain types
  // are outside the SDK's NodeNext and ES2023 declaration contract.
  const require = createRequire(import.meta.url);
  const host: unknown = require("next/server.js");
  if (!isNextServer(host)) {
    throw new Error("NEXT_CONNECTION_REQUIRED");
  }
  await host.connection();
  const snapshot = await executeSsr(engine, contract, selected, await request());
  return Object.freeze({
    groups: selected,
    snapshot: validatePublicSnapshot(contract, selected, snapshot),
  });
}
