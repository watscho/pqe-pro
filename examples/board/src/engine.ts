// The server-side query definition and the engine that runs it.
import * as z from "zod";
import { defineQuery } from "@pqe-pro/core";
import { createPqe } from "@pqe-pro/node";
import { RestSource } from "@pqe-pro/source-http";
import { boardContract } from "./contract.ts";
import { activityResponse, itemsResponse } from "./catalog-service.ts";

export interface BoardEngineOptions {
  /** The upstream catalog service, for example https://127.0.0.1:9443. */
  readonly catalogUrl: string;
  /** PEM certificate authority of a private certificate. A public one needs none. */
  readonly catalogCa: string;
  /** Bearer token for the catalog service; never sent to clients. */
  readonly catalogToken: string;
}

export const boardQuery = defineQuery({
  contract: boardContract,
  // What the trusted identity carries, and what authorization hands to the loaders.
  identityContext: z.strictObject({ role: z.enum(["viewer", "editor"]) }),
  authorizationOutput: z.strictObject({ board: z.string() }),
  authorize: (request, context) =>
    Promise.resolve({
      board: context.identity.context.role === "editor" ? request.input.board : "public",
    }),
  pageSize: (input) => input.size,
  // The required part: answered in the `initial` event or not at all.
  root: {
    source: "catalog",
    timeoutMs: 700,
    async load(input, context) {
      const { items } = await context.call(
        "catalog",
        { route: "items", path: { board: context.authorized.board }, query: { size: input.size } },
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
      async load(args, context) {
        const { counts } = await context.call(
          "catalog",
          { route: "activity", path: { board: context.authorized.board }, query: { id: args.ids } },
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

/** Builds the engine and its source, and verifies the source. The result owns both until `close()`. */
export function createBoard(options: BoardEngineOptions) {
  return createPqe({
    memoryBytes: 128 * 1024 * 1024,
    queries: [boardQuery],
    // Trusted identity comes only from server-side authentication: a session of the request, or
    // OidcIdentityPort from @pqe-pro/oidc. This example treats every caller as an editor of one
    // tenant.
    identity: () => ({
      tenantId: "example",
      principalId: "example-user",
      authScopeVersion: "1",
      context: { role: "editor" },
    }),
    // The source owns the HTTPS connections to the catalog service and reports their settlement.
    // Sizes such as `capacity` have defaults; `pqe.explain()` shows them.
    sources: (host) => [
      new RestSource(
        {
          id: "catalog",
          url: options.catalogUrl,
          ca: options.catalogCa,
          token: options.catalogToken,
          routes: {
            items: "GET /boards/{board}/items",
            activity: "GET /boards/{board}/activity",
          },
        },
        host,
      ),
    ],
  });
}
