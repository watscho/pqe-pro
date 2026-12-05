// The server-side query definition and the engine that runs it.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineQuery, GenericQueryEngine, QueryRegistry, referencePolicy } from "@pqe-pro/core";
import { ndjsonEncoder, systemClock } from "@pqe-pro/node";
import { HttpSource } from "@pqe-pro/source-http";
import { boardContract } from "./contract.ts";
import { activityResponse, itemsResponse } from "./catalog-service.ts";

export interface BoardEngineOptions {
  /** The upstream catalog service, for example https://127.0.0.1:9443/catalog. */
  readonly catalogEndpoint: string;
  /** PEM certificate authority that signed the catalog service certificate. */
  readonly catalogCa: string;
  /** Bearer token for the catalog service, at least 32 characters; never sent to clients. */
  readonly catalogToken: string;
}

export const boardQuery = defineQuery({
  contract: boardContract,
  policy: referencePolicy,
  // What the trusted identity carries, and what authorization hands to the loaders.
  identityContext: z.strictObject({ role: z.enum(["viewer", "editor"]) }),
  authorizationOutput: z.strictObject({ board: z.string() }),
  authorizationSources: [],
  authorizationMaxBusinessCalls: 0,
  authorize: (request, context) =>
    Promise.resolve({
      board: context.identity.context.role === "editor" ? request.input.board : "public",
    }),
  pageSize: (input) => input.size,
  // The required part: answered in the `initial` event or not at all.
  root: {
    source: "catalog",
    timeoutMs: 700,
    maxBusinessCalls: 1,
    async load(input, context) {
      const { items } = await context.call(
        "catalog",
        { kind: "items", board: context.authorized.board, size: input.size },
        itemsResponse,
      );
      return { items, pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  // An optional group: one `patch`, with a ready or unavailable state per row.
  groups: {
    activity: {
      source: "catalog",
      timeoutMs: 900,
      maxBatchSize: 50,
      maxBusinessCalls: 1,
      async load(args, context) {
        const { counts } = await context.call(
          "catalog",
          { kind: "activity", board: context.authorized.board, ids: args.ids },
          activityResponse,
        );
        return args.ids.map((id) => {
          const count = counts[id];
          return count === undefined
            ? { id, result: { status: "unavailable" as const, reason: "not_found" as const } }
            : { id, result: { status: "ready" as const, value: { count } } };
        });
      },
    },
  },
});

export function createBoardEngine(options: BoardEngineOptions) {
  // The source owns the HTTPS connections to the catalog service and reports their settlement.
  const catalog = new HttpSource(
    {
      id: "catalog",
      generation: randomUUID(),
      endpoint: options.catalogEndpoint,
      ca: options.catalogCa,
      token: options.catalogToken,
      capacityScope: "local_io",
      capacity: 8,
      rootReserve: 2,
      maxQueuedTasks: 32,
      maxDurationMs: 1000,
      maxBodyBytes: 16384,
    },
    systemClock,
  );
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([boardQuery]),
    clock: systemClock,
    encoder: ndjsonEncoder(),
    sources: [catalog],
    // Trusted identity comes only from server-side authentication, for example OidcIdentityPort
    // from @pqe-pro/oidc. This example treats every caller as an editor of one tenant.
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      resolve: () =>
        Promise.resolve({
          tenantId: "example",
          principalId: "example-user",
          authScopeVersion: "1",
          context: { role: "editor" },
        }),
    },
    // Admission of physical operations within this process; @pqe-pro/coordination provides an
    // authority shared between processes.
    authority: {
      healthy: () => true,
      begin: (context, sourceId) =>
        Promise.resolve({ operationId: context.operationId, sourceId, generation: "local" }),
      acquired: () => Promise.resolve(),
      settle: () => Promise.resolve(),
    },
    telemetry: { emit: () => undefined },
  });
  return { engine, catalog };
}
