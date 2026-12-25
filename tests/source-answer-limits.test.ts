// What a source may answer. The bounds are the same for a card with one row and a page with fifty.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import type { CallContext } from "../src/execution/application/generic-contracts.ts";
import { SourceFacades } from "../src/execution/application/source-facade.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { ManualClock } from "./helpers.ts";

function call(kind: CallContext["kind"], answer: unknown, schema: z.ZodType) {
  const clock = new ManualClock();
  const sources = new SourceFacades(
    [
      {
        id: "service",
        kind: "http",
        capacityScope: "local_io",
        capacity: 2,
        rootReserve: 0,
        maxQueuedTasks: 0,
        maxBatchSize: 50,
        maxDurationMs: 1000,
        start: () => ({
          result: Promise.resolve(answer),
          settled: Promise.resolve({ state: "settled", unknownRemoteOutcomes: 0 }),
          cancel() {
            /* The answer is already there. */
          },
        }),
      },
    ],
    clock,
    {
      healthy: () => true,
      async begin({ operationId }, sourceId) {
        return { operationId, sourceId, generation: "limits" };
      },
      async acquired() {
        /* Nothing external is acquired. */
      },
      async settle() {
        /* Nothing external is settled. */
      },
    },
    { emit: () => undefined },
  );
  const context = sources.context(
    callContext({
      clock,
      signal: new AbortController().signal,
      tenantId: "acme",
      kind,
      requestId: "limits",
      operationId: "limits",
      deadlineAtMs: 500,
    }),
    { tenantId: "acme", principalId: null, authScopeVersion: "1", context: null },
    null,
    ["service"],
    1,
    () => undefined,
  );
  return context.call("service", null, schema);
}

/** An object with `count` keys. It holds one value for itself and one for every key. */
function keyed(count: number) {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, 0]));
}
/** Nested lists with exactly `count` values, the lists themselves included. */
function listed(count: number) {
  const lists: number[][] = [];
  for (let left = count - 1; left > 0; left -= 200) {
    lists.push(Array<number>(Math.min(left, 200) - 1).fill(0));
  }
  return lists;
}

for (const kind of ["root", "group"] as const) {
  void test(`a ${kind} answer may hold 4096 keys and 16384 values`, async () => {
    assert.deepEqual(await call(kind, keyed(4096), z.json()), keyed(4096));
    assert.deepEqual(await call(kind, listed(16384), z.json()), listed(16384));
    await assert.rejects(call(kind, keyed(4097), z.json()), /DTO_KEY_LIMIT/u);
    await assert.rejects(call(kind, listed(16385), z.json()), /DTO_NODE_LIMIT/u);
    await assert.rejects(call(kind, Array(201).fill(0), z.json()), /DTO_ARRAY_LIMIT/u);
    await assert.rejects(call(kind, "x".repeat(65535), z.json()), /DTO_BYTE_LIMIT/u);
  });
}

void test("a schema can neither hide nor create an oversized answer", async () => {
  const shrink = z.json().transform(() => 0);
  await assert.rejects(call("group", keyed(4097), shrink), /DTO_KEY_LIMIT/u);
  const expand = z.number().transform(() => keyed(4097));
  await assert.rejects(call("group", 0, expand), /DTO_KEY_LIMIT/u);
});

void test("identity and authorization keep their smaller bounds", async () => {
  for (const kind of ["identity", "authorization"] as const) {
    assert.deepEqual(await call(kind, keyed(1024), z.json()), keyed(1024));
    await assert.rejects(call(kind, keyed(1025), z.json()), /DTO_KEY_LIMIT/u);
    await assert.rejects(call(kind, listed(4097), z.json()), /DTO_NODE_LIMIT/u);
    await assert.rejects(call(kind, "x".repeat(16383), z.json()), /DTO_BYTE_LIMIT/u);
  }
});
