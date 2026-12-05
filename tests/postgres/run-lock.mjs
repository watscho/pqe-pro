import { claimRunLock } from "../../scripts/run-lock.mjs";

/** test:postgres loads the shared database, so it takes the shared run lock for the whole run. */
let lock;

export async function globalSetup() {
  lock = await claimRunLock("test-postgres");
}

export async function globalTeardown() {
  await lock?.release();
}
