import type { GenericQueryEngine, ExecutionInput } from "./generic-engine.ts";
import type { PublicContract, Schemas } from "./generic-contracts.ts";
import type { Entity } from "../domain/query-model.ts";
import { ProgressiveReducer } from "../../protocol/progressive.ts";
/** Request-scoped direct core execution. Only a completed validated public snapshot crosses the SSR boundary. */
export async function executeSsr<I, B extends Entity, S extends Schemas>(
  engine: GenericQueryEngine,
  contract: PublicContract<I, B, S>,
  groups: readonly string[],
  input: ExecutionInput,
) {
  const reducer = new ProgressiveReducer(contract, groups, input.requestId);
  const handle = engine.execute({ ...input, deliveryMode: "aggregate" });
  let failed = false;
  let failure: unknown;
  try {
    for await (const encoded of handle.events) {
      reducer.accept(encoded.event);
    }
    reducer.end();
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    handle.transportClosed();
  }
  if ((await handle.cleanupDone).disposition !== "released") {
    throw new Error("SSR_CLEANUP_UNCONFIRMED");
  }
  if (failed) {
    throw failure instanceof Error ? failure : new Error("SSR_EXECUTION_FAILED");
  }
  return reducer.snapshot;
}
