import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { defineCatalogQuery } from "../src/catalog/application/registered-query.ts";
import { catalogCursor } from "../src/catalog/domain/registered-model.ts";
import { catalogSqlVariants } from "../src/catalog/infrastructure/registered-sql.ts";
import type {
  TaskContext,
  VerifiedIdentity,
} from "../src/execution/application/generic-contracts.ts";
import { QueryRejection } from "../src/execution/application/query-rejection.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { signedCursor } from "../src/shared/infrastructure/signed-cursor.ts";
import { defineWorkItemsQuery } from "../src/work-items/application/registered-query.ts";
import { workCursor } from "../src/work-items/domain/model.ts";
import { workSqlVariants } from "../src/work-items/infrastructure/sql.ts";
import { ManualClock } from "./helpers.ts";

const sqlRequest = z.strictObject({ variant: z.string(), parameters: z.array(z.unknown()) });
type SqlRequest = z.infer<typeof sqlRequest>;
const tenantId = "tenant-under-test";
const keys = {
  active: "fast-cursor",
  keys: new Map([["fast-cursor", randomBytes(32)]]),
  ttlMs: 60000,
  now: () => 1,
};
const product = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const workItem = (n: number) => `WK-${String(n).padStart(6, "0")}`;

/** A task context whose source answers are scripted per variant; every call is recorded. */
function context<A>(options: {
  readonly identity: VerifiedIdentity;
  readonly authorized: A;
  readonly answer: (request: SqlRequest) => unknown;
  readonly calls: SqlRequest[];
}): TaskContext<A> {
  return Object.freeze({
    ...callContext({
      requestId: "fast-request",
      operationId: "fast-operation",
      tenantId: options.identity.tenantId,
      kind: "root",
      signal: new AbortController().signal,
      deadlineAtMs: 1000,
      clock: new ManualClock(),
    }),
    identity: options.identity,
    authorized: options.authorized,
    async call<T>(_source: string, raw: unknown, output: { parse(value: unknown): T }) {
      const request = sqlRequest.parse(raw);
      options.calls.push(request);
      return output.parse(options.answer(request));
    },
  });
}

const catalogIdentity: VerifiedIdentity = Object.freeze({
  tenantId,
  principalId: "principal-1",
  authScopeVersion: "v1",
  context: Object.freeze({ priceListId: "retail", currency: "GEL" }),
});
const catalogAuthorized = Object.freeze({
  priceListId: "retail",
  currency: "GEL",
  deliveryContext: null,
});
const catalog = defineCatalogQuery(
  { postgres: "data", delivery: "delivery" },
  signedCursor(catalogCursor, keys),
);
const workIdentity: VerifiedIdentity = Object.freeze({
  tenantId,
  principalId: "principal-1",
  authScopeVersion: "v1",
  context: Object.freeze({ workspaceRole: "editor" }),
});
const workAuthorized = Object.freeze({ boardId: "board-1", auditVisible: true });
const work = defineWorkItemsQuery("data", signedCursor(workCursor, keys));

function catalogRow(n: number, hasNext: boolean) {
  return {
    id: product(n),
    name: `Product ${String(n)}`,
    priceMinor: "100",
    currency: "GEL",
    imageUrl: null,
    created_us: String(1000 - n),
    has_next: hasNext,
  };
}
function workRow(n: number, hasNext: boolean) {
  return {
    id: workItem(n),
    title: `Work item ${String(n)}`,
    priority: 1,
    created_us: String(1000 - n),
    has_next: hasNext,
  };
}
function rejectsWith(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof QueryRejection);
    assert.equal(error.code, code);
    return true;
  };
}

void test("every packaged business statement filters by an explicit tenant parameter", () => {
  for (const variant of [...catalogSqlVariants, ...workSqlVariants]) {
    const tables = [...variant.text.matchAll(/\b(?:FROM|JOIN)\s+(catalog|work_items)\.\w+/gu)];
    const predicates = [...variant.text.matchAll(/\btenant_id=\$\d+::text\b/gu)];
    assert.ok(tables.length > 0, variant.id);
    assert.ok(predicates.length >= tables.length, `${variant.id} has a table without a predicate`);
    assert.doesNotMatch(variant.text, /current_setting/u, variant.id);
  }
});

void test("catalog and work-items queries pass the server-side tenant to every source call", async () => {
  const calls: SqlRequest[] = [];
  const catalogContext = context({
    identity: catalogIdentity,
    authorized: catalogAuthorized,
    calls,
    answer: (request) => {
      if (request.variant === "catalog.authorize") {
        return [
          { scope_version: "v1", context_id: null, context_version: null, destination_token: null },
        ];
      }
      if (request.variant === "catalog.reviews") {
        return [{ id: product(1), accessible: true, rating: "4.25", review_count: 12 }];
      }
      return [catalogRow(1, false)];
    },
  });
  await catalog.prepare(
    { categoryId: "chairs", sort: "newest", pageSize: 1 },
    ["reviews"],
    catalogIdentity,
    { ...catalogContext, authorized: null },
  );
  await catalog.loadRoot({ categoryId: "chairs", sort: "newest", pageSize: 1 }, catalogContext);
  await catalog.loadGroup(
    "reviews",
    { mode: "enrichment", input: { categoryId: "chairs", sort: "newest" }, ids: [product(1)] },
    catalogContext,
  );
  const workContext = context({
    identity: workIdentity,
    authorized: workAuthorized,
    calls,
    answer: (request) => {
      if (request.variant === "work.authorize") {
        return [{ board_id: "board-1", scope_version: "v1" }];
      }
      if (request.variant === "work.root") {
        return [workRow(1, false)];
      }
      return [
        {
          id: workItem(1),
          activity: 1,
          owner_name: "Owner",
          labels: ["review"],
          audit_revision: 1,
        },
      ];
    },
  });
  await work.prepare({ boardId: "board-1", pageSize: 1 }, ["activity"], workIdentity, {
    ...workContext,
    authorized: null,
  });
  await work.loadRoot({ boardId: "board-1", pageSize: 1 }, workContext);
  for (const group of ["activity", "owners", "labels", "audit"]) {
    await work.loadGroup(
      group,
      { mode: "enrichment", input: { boardId: "board-1" }, ids: [workItem(1)] },
      workContext,
    );
  }
  assert.deepEqual(
    calls.map((call) => call.variant),
    [
      "catalog.authorize",
      "catalog.newest",
      "catalog.reviews",
      "work.authorize",
      "work.root",
      "work.activity",
      "work.owners",
      "work.labels",
      "work.audit",
    ],
  );
  for (const call of calls) {
    assert.equal(call.parameters.at(-1), tenantId, call.variant);
  }
});

void test("delivery without deliveryContextId is INVALID_REQUEST with zero authorizer calls", async () => {
  const calls: SqlRequest[] = [];
  const authContext = context({
    identity: catalogIdentity,
    authorized: null,
    calls,
    answer: () => assert.fail("no source call is allowed"),
  });
  await assert.rejects(
    catalog.prepare(
      { categoryId: "chairs", sort: "newest", pageSize: 1 },
      ["delivery"],
      catalogIdentity,
      authContext,
    ),
    rejectsWith("INVALID_REQUEST"),
  );
  assert.equal(calls.length, 0);
});

void test("inconsistent has_next is INVALID_ROOT_RESULT in both registered queries", async () => {
  const catalogContext = context({
    identity: catalogIdentity,
    authorized: catalogAuthorized,
    calls: [],
    answer: () => [catalogRow(1, true), catalogRow(2, false)],
  });
  await assert.rejects(
    catalog.loadRoot({ categoryId: "chairs", sort: "newest", pageSize: 2 }, catalogContext),
    rejectsWith("INVALID_ROOT_RESULT"),
  );
  const workContext = context({
    identity: workIdentity,
    authorized: workAuthorized,
    calls: [],
    answer: () => [workRow(1, false), workRow(2, true)],
  });
  await assert.rejects(
    work.loadRoot({ boardId: "board-1", pageSize: 2 }, workContext),
    rejectsWith("INVALID_ROOT_RESULT"),
  );
});

void test("a cursor continues with the same pageSize and is INVALID_CURSOR with another", async () => {
  const catalogCalls: SqlRequest[] = [];
  const catalogContext = context({
    identity: catalogIdentity,
    authorized: catalogAuthorized,
    calls: catalogCalls,
    answer: () => [catalogRow(1, true), catalogRow(2, true)],
  });
  const firstCatalog = await catalog.loadRoot(
    { categoryId: "chairs", sort: "newest", pageSize: 2 },
    catalogContext,
  );
  const catalogNext = firstCatalog.pageInfo.endCursor;
  assert.ok(catalogNext);
  await catalog.loadRoot(
    { categoryId: "chairs", sort: "newest", pageSize: 2, cursor: catalogNext },
    catalogContext,
  );
  assert.deepEqual(catalogCalls[1]?.parameters.slice(1, 3), ["998", product(2)]);
  await assert.rejects(
    catalog.loadRoot(
      { categoryId: "chairs", sort: "newest", pageSize: 3, cursor: catalogNext },
      catalogContext,
    ),
    rejectsWith("INVALID_CURSOR"),
  );
  assert.equal(catalogCalls.length, 2);

  const workCalls: SqlRequest[] = [];
  const workContext = context({
    identity: workIdentity,
    authorized: workAuthorized,
    calls: workCalls,
    answer: () => [workRow(1, true), workRow(2, true)],
  });
  const firstWork = await work.loadRoot({ boardId: "board-1", pageSize: 2 }, workContext);
  const workNext = firstWork.pageInfo.endCursor;
  assert.ok(workNext);
  await work.loadRoot({ boardId: "board-1", pageSize: 2, cursor: workNext }, workContext);
  assert.deepEqual(workCalls[1]?.parameters.slice(2, 4), ["998", workItem(2)]);
  await assert.rejects(
    work.loadRoot({ boardId: "board-1", pageSize: 1, cursor: workNext }, workContext),
    rejectsWith("INVALID_CURSOR"),
  );
  assert.equal(workCalls.length, 2);
});

void test("reviews: an inaccessible product is not_found and a missing stats row fails the group", async () => {
  const ids = [product(1), product(2)];
  const reviews = (rows: unknown) =>
    catalog.loadGroup(
      "reviews",
      { mode: "enrichment", input: { categoryId: "chairs", sort: "newest" }, ids },
      context({
        identity: catalogIdentity,
        authorized: catalogAuthorized,
        calls: [],
        answer: () => rows,
      }),
    );
  assert.deepEqual(
    await reviews([
      { id: product(1), accessible: true, rating: null, review_count: 0 },
      { id: product(2), accessible: false, rating: null, review_count: null },
    ]),
    [
      { id: product(1), result: { status: "ready", value: { rating: null, reviewCount: 0 } } },
      { id: product(2), result: { status: "unavailable", reason: "not_found" } },
    ],
  );
  await assert.rejects(
    reviews([
      { id: product(1), accessible: true, rating: "4.25", review_count: 12 },
      { id: product(2), accessible: true, rating: null, review_count: null },
    ]),
    /MISSING_REVIEW_STATS/u,
  );
  await assert.rejects(
    reviews([{ id: product(1), accessible: true, rating: "4.25", review_count: 12 }]),
    /INVALID_REVIEW_BATCH/u,
  );
});
