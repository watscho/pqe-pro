import assert from "node:assert/strict";
import * as z from "zod";
import { defineContract } from "@pqe-pro/core/protocol";

export const boardContract = defineContract({
  id: "boards.items.v1",
  input: z.strictObject({
    board: z.string().min(1).max(64),
    size: z.number().int().min(1).max(50),
  }),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: { activity: z.strictObject({ count: z.number().int().nonnegative() }) },
});
import { parseNdjson, ProgressiveReducer } from "@pqe-pro/core/protocol";

export async function read(chunks, requestId) {
  const groups = ["activity"];
  const reducer = new ProgressiveReducer(boardContract, groups, requestId);
  const { maxEventBytes, maxResponseBytes } = boardContract.limits;
  for await (const event of parseNdjson(chunks, {
    maxEventBytes,
    maxResponseBytes,
    maxEvents: groups.length + 2,
  })) {
    reducer.accept(event);
  }
  if (reducer.snapshot.phase === "complete") {
    reducer.end();
  } else {
    reducer.interrupt();
  }
  return reducer.snapshot;
}

const events = [
  {
    protocolVersion: 1,
    requestId: "demo",
    seq: 0,
    type: "initial",
    query: "boards.items.v1",
    page: {
      items: [{ id: "a", title: "Review" }],
      pageInfo: { endCursor: null, hasNextPage: false },
    },
    pendingGroups: ["activity"],
  },
  {
    protocolVersion: 1,
    requestId: "demo",
    seq: 1,
    type: "patch",
    group: "activity",
    items: [{ id: "a", result: { status: "ready", value: { count: 0 } } }],
  },
  {
    protocolVersion: 1,
    requestId: "demo",
    seq: 2,
    type: "complete",
    status: "full",
    reason: "finished",
    pendingResolution: [],
    summary: { entities: 1, requestedCells: 1, ready: 1, unavailable: 0, error: 0, skipped: 0 },
    elapsedMs: 12,
  },
];
async function* chunks(records) {
  for (const event of records) {
    yield new TextEncoder().encode(JSON.stringify(event) + "\n");
  }
}
const full = await read(chunks(events), "demo");
assert.equal(full.completion.status, "full");
assert.equal(full.patches[0].items[0].result.value.count, 0);
const partial = await read(chunks(events.slice(0, 2)), "demo");
assert.equal(partial.phase, "interrupted");
await assert.rejects(read(chunks([events[0], events[2]]), "demo"), /INVALID_SEQUENCE/);
console.log(full.completion.status, partial.phase, "INVALID_SEQUENCE");
