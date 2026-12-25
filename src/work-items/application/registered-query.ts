import { defineQuery } from "../../execution/application/query-definition.ts";
import { QueryRejection } from "../../execution/application/query-rejection.ts";
import { exactIds, referencePolicy } from "../../execution/domain/query-model.ts";
import type { CursorCodec } from "../../shared/application/cursor.ts";
import {
  workBase,
  workIdentity,
  workAuthorization,
  workCursor,
  type WorkCursor,
} from "../domain/model.ts";
import { workMemberships, workEnrichment, workRootRows } from "./source-rows.ts";
export { workItemsContract } from "./public-contract.ts";
import { workItemsContract } from "./public-contract.ts";
export function defineWorkItemsQuery(source: string, cursors: CursorCodec<WorkCursor>) {
  return defineQuery({
    enrichment: true,
    contract: workItemsContract,
    policy: referencePolicy,
    identityContext: workIdentity,
    authorizationOutput: workAuthorization,
    authorizationSources: [source],
    authorizationMaxBusinessCalls: 1,
    async authorize({ input, ids }, context) {
      const rows = await context.call(
        source,
        {
          variant: "work.authorize",
          parameters: [
            context.identity.principalId,
            context.identity.authScopeVersion,
            input.boardId,
            ids ?? null,
            context.identity.tenantId,
          ],
        },
        workMemberships,
      );
      if (
        rows.length !== 1 ||
        rows[0]?.scope_version !== context.identity.authScopeVersion ||
        rows[0].board_id !== input.boardId
      ) {
        throw new QueryRejection("FORBIDDEN");
      }
      return {
        boardId: input.boardId,
        auditVisible: context.identity.context.workspaceRole === "editor",
      };
    },
    pageSize: (input) => input.pageSize,
    root: {
      source,
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(input, context) {
        const binding = JSON.stringify([
          workItemsContract.id,
          context.identity.tenantId,
          context.identity.principalId,
          context.identity.authScopeVersion,
          input.boardId,
          input.pageSize,
        ]);
        let cursor: WorkCursor | null = null;
        if (input.cursor) {
          try {
            cursor = workCursor.parse(cursors.open(input.cursor, binding));
          } catch {
            throw new QueryRejection("INVALID_CURSOR");
          }
        }
        const rows = await context.call(
          source,
          {
            variant: "work.root",
            parameters: [
              context.authorized.boardId,
              input.pageSize,
              cursor?.key ?? null,
              cursor?.id ?? null,
              context.identity.tenantId,
            ],
          },
          workRootRows,
        );
        exactIds(rows);
        const last = rows.at(-1);
        const hasNextPage = last?.has_next ?? false;
        if (rows.some((row) => row.has_next !== hasNextPage)) {
          throw new QueryRejection("INVALID_ROOT_RESULT");
        }
        return {
          items: rows.map((row) =>
            workBase.parse({ id: row.id, title: row.title, priority: row.priority }),
          ),
          pageInfo: {
            endCursor:
              last && hasNextPage
                ? cursors.seal({ id: last.id, key: last.created_us }, binding)
                : null,
            hasNextPage,
          },
        };
      },
    },
    groups: {
      activity: {
        source,
        timeoutMs: 900,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load({ ids }, context) {
          const rows = await context.call(
            source,
            { variant: "work.activity", parameters: [ids, context.identity.tenantId] },
            workEnrichment,
          );
          exactIds(rows, ids);
          return rows.map((row) => ({
            id: row.id,
            result: { status: "ready", value: { count: row.activity } },
          }));
        },
      },
      owners: {
        source,
        timeoutMs: 900,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load({ ids }, context) {
          const rows = await context.call(
            source,
            { variant: "work.owners", parameters: [ids, context.identity.tenantId] },
            workEnrichment,
          );
          exactIds(rows, ids);
          return rows.map((row) => ({
            id: row.id,
            result: { status: "ready", value: { name: row.owner_name } },
          }));
        },
      },
      labels: {
        source,
        timeoutMs: 900,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load({ ids }, context) {
          const rows = await context.call(
            source,
            { variant: "work.labels", parameters: [ids, context.identity.tenantId] },
            workEnrichment,
          );
          exactIds(rows, ids);
          return rows.map((row) => ({
            id: row.id,
            result: { status: "ready", value: { labels: row.labels } },
          }));
        },
      },
      audit: {
        source,
        timeoutMs: 900,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load({ ids }, context) {
          if (!context.authorized.auditVisible) {
            return ids.map((id) => ({
              id,
              result: { status: "unavailable", reason: "not_applicable" },
            }));
          }
          const rows = await context.call(
            source,
            { variant: "work.audit", parameters: [ids, context.identity.tenantId] },
            workEnrichment,
          );
          exactIds(rows, ids);
          return rows.map((row) => ({
            id: row.id,
            result: { status: "ready", value: { revision: row.audit_revision } },
          }));
        },
      },
    },
  });
}
