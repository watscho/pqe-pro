import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { defineContract } from "../src/execution/application/query-definition.ts";
import { ProgressiveReducer } from "../src/protocol/progressive.ts";

const contract = defineContract({
  id: "notes.list.v1",
  input: z.strictObject({ size: z.number().int().positive() }),
  base: z.strictObject({ id: z.string(), text: z.string() }),
  groups: {
    owner: z.strictObject({ name: z.string() }),
    tags: z.strictObject({ count: z.number().int().nonnegative() }),
  },
});
const requestId = "reducer-1";
const meta = { protocolVersion: 1, requestId };
const id = "note:1";

function initial(overrides: Record<string, unknown> = {}) {
  return {
    ...meta,
    seq: 0,
    type: "initial",
    query: contract.id,
    page: { items: [{ id, text: "A" }], pageInfo: { endCursor: null, hasNextPage: false } },
    pendingGroups: ["owner"],
    ...overrides,
  };
}
function patch(seq: number, group: string, value: unknown = { name: "A" }) {
  return {
    ...meta,
    seq,
    type: "patch",
    group,
    items: [{ id, result: { status: "ready", value } }],
  };
}
function complete(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    ...meta,
    seq,
    type: "complete",
    status: "full",
    reason: "finished",
    pendingResolution: [],
    summary: { entities: 1, requestedCells: 1, ready: 1, unavailable: 0, error: 0, skipped: 0 },
    elapsedMs: 10,
    ...overrides,
  };
}
/** Applies the accepted prefix, then expects the last event to fail with the named code. */
function rejects(groups: readonly string[], events: readonly unknown[], code: string) {
  const reducer = new ProgressiveReducer(contract, groups, requestId);
  const prefix = events.slice(0, -1);
  for (const event of prefix) {
    reducer.accept(event);
  }
  const before = reducer.snapshot;
  assert.throws(() => reducer.accept(events.at(-1)), new RegExp(`^Error: ${code}$`, "u"));
  assert.equal(reducer.snapshot, before);
}

void test("an event above maxEventBytes is EVENT_TOO_LARGE before any schema check", () => {
  rejects(
    ["owner"],
    [initial({ page: { items: [{ id, text: "x".repeat(70000) }], pageInfo: {} } })],
    "EVENT_TOO_LARGE",
  );
});

void test("a foreign request ID, a sequence gap and an event after complete are INVALID_SEQUENCE", () => {
  rejects(["owner"], [initial({ requestId: "other" })], "INVALID_SEQUENCE");
  rejects(["owner"], [initial(), patch(2, "owner")], "INVALID_SEQUENCE");
  rejects(["owner"], [initial(), patch(1, "owner"), complete(2), complete(3)], "INVALID_SEQUENCE");
});

void test("a second initial or an initial of another query is INVALID_INITIAL", () => {
  rejects(["owner"], [initial({ query: "other.v1" })], "INVALID_INITIAL");
  rejects(["owner"], [initial(), initial({ seq: 1 })], "INVALID_INITIAL");
});

void test("pending groups that differ from the request are INVALID_INITIAL_GROUPS", () => {
  rejects(["owner"], [initial({ pendingGroups: [] })], "INVALID_INITIAL_GROUPS");
  rejects(
    ["owner", "tags"],
    [initial({ pendingGroups: ["owner", "owner"] })],
    "INVALID_INITIAL_GROUPS",
  );
  rejects(
    ["owner"],
    [
      initial({
        page: { items: [], pageInfo: { endCursor: "next", hasNextPage: true } },
        pendingGroups: [],
      }),
    ],
    "INVALID_INITIAL_GROUPS",
  );
});

void test("a patch or complete before initial is MISSING_INITIAL", () => {
  rejects(["owner"], [patch(0, "owner")], "MISSING_INITIAL");
  rejects(["owner"], [complete(0)], "MISSING_INITIAL");
});

void test("an unrequested group or a second patch of one group is DUPLICATE_OR_UNREQUESTED_PATCH", () => {
  rejects(["owner"], [initial(), patch(1, "tags", { count: 1 })], "DUPLICATE_OR_UNREQUESTED_PATCH");
  rejects(
    ["owner", "tags"],
    [initial({ pendingGroups: ["owner", "tags"] }), patch(1, "owner"), patch(2, "owner")],
    "DUPLICATE_OR_UNREQUESTED_PATCH",
  );
});

void test("a complete that leaves a pending group unresolved is INVALID_PENDING_RESOLUTION", () => {
  rejects(["owner"], [initial(), complete(1)], "INVALID_PENDING_RESOLUTION");
  rejects(
    ["owner"],
    [
      initial(),
      patch(1, "owner"),
      complete(2, {
        status: "partial",
        reason: "deadline",
        pendingResolution: [
          { group: "owner", result: { status: "error", code: "DEADLINE_EXCEEDED" } },
        ],
      }),
    ],
    "INVALID_PENDING_RESOLUTION",
  );
});

void test("a summary that does not match the received cells is INVALID_SUMMARY", () => {
  rejects(
    ["owner"],
    [
      initial(),
      patch(1, "owner"),
      complete(2, {
        summary: { entities: 1, requestedCells: 1, ready: 0, unavailable: 1, error: 0, skipped: 0 },
      }),
    ],
    "INVALID_SUMMARY",
  );
});

void test("a status that contradicts its reason or cells is INVALID_COMPLETION", () => {
  rejects(
    ["owner"],
    [initial(), patch(1, "owner"), complete(2, { reason: "deadline" })],
    "INVALID_COMPLETION",
  );
  rejects(
    ["owner"],
    [initial(), patch(1, "owner"), complete(2, { status: "partial" })],
    "INVALID_COMPLETION",
  );
  rejects(
    ["owner"],
    [initial(), patch(1, "owner"), complete(2, { status: "failed", reason: "finished" })],
    "INVALID_COMPLETION",
  );
});

void test("v1 accepts resource_limit on a partial response and preserves the earlier patch", () => {
  const reducer = new ProgressiveReducer(contract, ["owner", "tags"], requestId);
  reducer.accept(initial({ pendingGroups: ["owner", "tags"] }));
  reducer.accept(patch(1, "owner"));
  const result = { status: "error", code: "RESPONSE_LIMIT" };
  reducer.accept(
    complete(2, {
      status: "partial",
      reason: "resource_limit",
      pendingResolution: [{ group: "tags", result }],
      summary: { entities: 1, requestedCells: 2, ready: 1, unavailable: 0, error: 1, skipped: 0 },
    }),
  );
  reducer.end();
  assert.equal(reducer.snapshot.completion?.reason, "resource_limit");
  assert.deepEqual(reducer.group("owner", contract.groups.owner), [
    { id, result: { status: "ready", value: { name: "A" } } },
  ]);
  assert.deepEqual(reducer.group("tags", contract.groups.tags), [{ id, result }]);
});

void test("resource_limit cannot complete a full or failed response", () => {
  for (const status of ["full", "failed"]) {
    rejects(
      ["owner"],
      [initial(), patch(1, "owner"), complete(2, { status, reason: "resource_limit" })],
      "INVALID_COMPLETION",
    );
  }
});

void test("the accepted reference stream completes once", () => {
  const reducer = new ProgressiveReducer(contract, ["owner"], requestId);
  for (const event of [initial(), patch(1, "owner"), complete(2)]) {
    reducer.accept(event);
  }
  reducer.end();
  assert.equal(reducer.snapshot.phase, "complete");
});
