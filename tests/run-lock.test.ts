import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRunLockFree, claimRunLock } from "../scripts/run-lock.mjs";
import { assertNoForeignClients, foreignClientsSql } from "./postgres/helpers.ts";

async function directory() {
  return await mkdtemp(join(tmpdir(), "pqe-run-lock-"));
}
/** A process tree whose next parent is init: the unrelated owner is never an ancestor. */
const noParent = async () => 1;

void test("a held run lock refuses a second owner and the lab before any load", async () => {
  const root = await directory();
  const path = join(root, "resilience.lock");
  try {
    await assertRunLockFree({ path });
    const lock = await claimRunLock("test-postgres", { path });
    assert.equal(lock.owned, true);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await assert.rejects(claimRunLock("test-postgres", { path }), { code: "EEXIST" });
    await assert.rejects(assertRunLockFree({ path }), /RUN_LOCK_HELD/u);
    await lock.release();
    await assertRunLockFree({ path });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("only the exact body of a real ancestor's lock may be borrowed", async () => {
  const root = await directory();
  const path = join(root, "resilience.lock");
  try {
    const own = JSON.stringify({ pid: process.pid, target: "verification-component" }) + "\n";
    await writeFile(path, own, { mode: 0o600 });
    const borrowed = await claimRunLock("test-postgres", { path, expected: own });
    assert.equal(borrowed.owned, false);
    await borrowed.release();
    assert.equal(await readFile(path, "utf8"), own);
    await assertRunLockFree({ path, expected: own });
    await assert.rejects(
      claimRunLock("test-postgres", { path, expected: own.replace("component", "release") }),
      /RUN_LOCK_HELD/u,
    );

    const foreign = JSON.stringify({ pid: 1, target: "verification-component" }) + "\n";
    await writeFile(path, foreign, { mode: 0o600 });
    await assert.rejects(
      claimRunLock("test-postgres", { path, expected: foreign, parent: noParent }),
      /RUN_LOCK_HELD/u,
    );
    await assert.rejects(
      assertRunLockFree({ path, expected: foreign, parent: noParent }),
      /RUN_LOCK_HELD/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("a changed lock body is never released by its former owner", async () => {
  const root = await directory();
  const path = join(root, "resilience.lock");
  try {
    const lock = await claimRunLock("test-postgres", { path });
    await writeFile(path, JSON.stringify({ pid: 1 }) + "\n");
    await assert.rejects(lock.release(), /RUN_LOCK_OWNERSHIP_CHANGED/u);
    assert.ok(await stat(path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("a foreign database client refuses resilience and soak before load", async () => {
  const seen: unknown[] = [];
  const client = (count: number) => ({
    async query(config: { text: string; values: string[] }) {
      seen.push(config);
      return { rows: [{ count }] };
    },
  });
  await assertNoForeignClients(client(0), "pqe.soak.");
  await assert.rejects(
    assertNoForeignClients(client(1), "pqe.resilience."),
    /FOREIGN_DATABASE_CLIENTS/u,
  );
  await assert.rejects(
    assertNoForeignClients(client(0), "pqe.%"),
    /INVALID_OWN_APPLICATION_PREFIX/u,
  );
  assert.deepEqual(seen, [
    { text: foreignClientsSql, values: ["pqe.soak.%"] },
    { text: foreignClientsSql, values: ["pqe.resilience.%"] },
  ]);
});
