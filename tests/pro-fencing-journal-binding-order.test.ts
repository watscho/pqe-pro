import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  FileFencingJournal,
  type FencingRecord,
} from "../src/execution/infrastructure/coordination/fencing-journal.ts";

const binding = Object.freeze({
  generation: "11111111-1111-4111-8111-111111111111",
  runtimeId: "owned-test-runtime",
  containerId: "a".repeat(64),
  artifactHash: "b".repeat(64),
});

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pqe-fencing-binding-order-"));
  t.after(async () => {
    await rm(directory, { recursive: true });
  });
  const journal = new FileFencingJournal(directory, randomBytes(32));
  const complete: FencingRecord = {
    phase: "complete",
    binding,
    receipt: {
      ...binding,
      action: "fenced",
      proof: "test-only-owner-port-receipt",
    },
  };
  await journal.write(complete);
  return {
    journal,
    complete,
    path: join(directory, binding.generation, binding.containerId, "complete.json"),
  };
}

void test("authenticated completed fencing records accept equivalent binding key order without poisoning later reads", async (t) => {
  const { journal, complete, path } = await fixture(t);
  const persisted = await readFile(path);
  const permuted = {
    generation: binding.generation,
    containerId: binding.containerId,
    runtimeId: binding.runtimeId,
    artifactHash: binding.artifactHash,
  };
  assert.deepEqual(await journal.read(permuted), complete);
  assert.deepEqual(await journal.read(binding), complete);
  assert.deepEqual(await readFile(path), persisted);
});

void test("a foreign runtime at the same fencing-record path is rejected and permanently fences the reader", async (t) => {
  const { journal, path } = await fixture(t);
  const persisted = await readFile(path);
  const foreign = { ...binding, runtimeId: "foreign-test-runtime" };
  await assert.rejects(journal.read(foreign), /FENCING_JOURNAL_CORRUPT/u);
  await assert.rejects(journal.read(binding), /FENCING_JOURNAL_PERMANENTLY_FENCED/u);
  assert.deepEqual(await readFile(path), persisted);
});

void test("unknown binding keys remain rejected and permanently fence the reader before reading a valid record", async (t) => {
  const { journal, path } = await fixture(t);
  const persisted = await readFile(path);
  const malformed = { ...binding, unexpected: "forbidden" };
  await assert.rejects(journal.read(malformed), /FENCING_JOURNAL_READ_UNCERTAIN/u);
  await assert.rejects(journal.read(binding), /FENCING_JOURNAL_PERMANENTLY_FENCED/u);
  assert.deepEqual(await readFile(path), persisted);
});
