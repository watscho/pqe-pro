import assert from "node:assert/strict";
import type { EnrichmentHandle } from "../../src/execution/application/generic-engine.ts";
import type { Initial, ProgressiveEvent } from "../../src/protocol/progressive.ts";

type Actor = "member" | "reviewer";
interface Board {
  readonly boardId: string;
  readonly pageSize: number;
  readonly cursor?: string;
}

function pageOf(events: readonly ProgressiveEvent[]) {
  const initial = events[0];
  if (initial?.type !== "initial") {
    assert.fail("Work Items initial required");
  }
  return initial.page;
}

export async function qualifyWorkBoards(options: {
  readonly primary: Initial["page"];
  readonly run: (input: Board, actor: Actor) => Promise<readonly ProgressiveEvent[]>;
  readonly reject: (
    input: Board,
    actor: Actor | "stale",
    code: "INVALID_CURSOR" | "FORBIDDEN",
  ) => Promise<void>;
  readonly enrich: (input: Board, ids: readonly string[], actor: Actor) => EnrichmentHandle;
  readonly intentCount: (kind: string) => number;
}) {
  const { primary, run, reject, enrich, intentCount } = options;
  const main = { boardId: "board-1", pageSize: 18 };
  const review = { boardId: "board-1-review", pageSize: 18 };
  const first = pageOf(await run(review, "member"));
  const reviewIds = first.items.map((item) => item.id);
  assert.deepEqual(
    reviewIds,
    Array.from({ length: 18 }, (_, i) => `WK-000${119 - i}`),
  );
  assert.ok(primary.items.every((item) => !reviewIds.includes(item.id)));
  assert.equal(first.pageInfo.hasNextPage, true);
  const reviewCursor = first.pageInfo.endCursor;
  const mainCursor = primary.pageInfo.endCursor;
  assert.ok(reviewCursor && mainCursor);
  const last = pageOf(await run({ ...review, cursor: reviewCursor }, "member"));
  assert.deepEqual(
    last.items.map((item) => item.id),
    ["WK-000101"],
  );
  assert.deepEqual(last.pageInfo, { hasNextPage: false, endCursor: null });

  // Both principals are editors in the same tenant. Only the review board is shared.
  const shared = pageOf(await run(review, "reviewer"));
  assert.deepEqual(shared.items, first.items);
  const roots = intentCount("root");
  const groups = intentCount("group");
  await reject(main, "reviewer", "FORBIDDEN");
  await reject(review, "stale", "FORBIDDEN");
  await reject({ ...review, cursor: mainCursor }, "member", "INVALID_CURSOR");
  await reject({ ...main, cursor: reviewCursor }, "member", "INVALID_CURSOR");
  await reject({ ...review, cursor: reviewCursor }, "reviewer", "INVALID_CURSOR");
  assert.equal(intentCount("root"), roots);
  assert.equal(intentCount("group"), groups);

  // Even a member of both boards cannot combine their IDs in a second request.
  const mainId = primary.items[0]?.id;
  const reviewId = reviewIds[0];
  assert.ok(mainId && reviewId);
  const before = intentCount("authorization");
  for (const [board, ids, actor] of [
    [main, [mainId, reviewId], "member"],
    [review, [reviewId, mainId], "member"],
    [main, [mainId], "reviewer"],
  ] as const) {
    const denied = enrich(board, ids, actor);
    try {
      await assert.rejects(denied.result, { code: "FORBIDDEN" });
    } finally {
      denied.transportClosed();
    }
    assert.equal((await denied.cleanupDone).disposition, "released");
  }
  assert.equal(intentCount("authorization"), before + 3);
  assert.equal(intentCount("group"), groups);

  const allowed = enrich(review, reviewIds, "member");
  try {
    const response = await allowed.result;
    assert.equal(response.summary.ready, reviewIds.length);
    assert.deepEqual(
      response.groups[0]?.items.map((item) => item.id),
      reviewIds,
    );
  } finally {
    allowed.transportClosed();
  }
  assert.equal((await allowed.cleanupDone).disposition, "released");
  assert.equal(intentCount("authorization"), before + 4);
  assert.equal(intentCount("group"), groups + 1);
  assert.equal(intentCount("root"), roots);
}
