import { claimRunLock, type RunLock } from "../../scripts/run-lock.mjs";
import { useStockBrowsers } from "./ci.ts";

let lock: RunLock | undefined;

export default async function setup() {
  if (!useStockBrowsers() || lock) {
    throw new Error("DELIVERY_E2E_INVALID_SETUP");
  }
  lock = await claimRunLock("delivery-e2e-stock-playwright");
}

/** Only the reporter sees Playwright's final result after worker teardown. */
export async function finish() {
  if (!lock?.owned) {
    throw new Error("DELIVERY_E2E_LOCK_MISSING");
  }
  await lock.release();
  lock = undefined;
}
