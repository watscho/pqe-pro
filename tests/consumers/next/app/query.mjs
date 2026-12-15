import { randomUUID } from "node:crypto";
import { GenericQueryEngine, QueryRegistry, defineQuery, referencePolicy } from "@pqe-pro/core";
import { ndjsonEncoder, systemClock } from "@pqe-pro/node";
import { executeNextQuery } from "@pqe-pro/next";
import { z } from "zod";
import { contract } from "./contract.mjs";

const definition = defineQuery({
  contract,
  policy: referencePolicy,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorizationSources: [],
  authorizationMaxBusinessCalls: 0,
  authorize: async () => null,
  pageSize: () => 1,
  root: {
    source: "fixture",
    timeoutMs: 700,
    maxBusinessCalls: 1,
    async load() {
      return {
        items: [{ id: "1", title: "server-rendered" }],
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  },
  groups: {
    detail: {
      source: "fixture",
      timeoutMs: 900,
      maxBatchSize: 50,
      maxBusinessCalls: 1,
      async load({ ids }) {
        return ids.map((id) => ({ id, result: { status: "ready", value: { count: 4 } } }));
      },
    },
  },
});
const engine = new GenericQueryEngine({
  registry: new QueryRegistry([definition]),
  clock: systemClock,
  encoder: ndjsonEncoder(),
  sources: [
    {
      id: "fixture",
      kind: "http",
      capacityScope: "local_io",
      capacity: 2,
      rootReserve: 0,
      maxQueuedTasks: 2,
      maxBatchSize: 50,
      maxDurationMs: 1000,
      start() {
        throw new Error("UNEXPECTED_IO");
      },
    },
  ],
  identity: {
    sources: [],
    maxBusinessCalls: 0,
    resolve: async () => ({
      tenantId: "private-tenant",
      principalId: "private-viewer",
      authScopeVersion: "1",
      context: null,
    }),
  },
  authority: {
    healthy: () => true,
    begin: async (context, sourceId) => ({
      operationId: context.operationId,
      sourceId,
      generation: "local",
    }),
    acquired: async () => undefined,
    settle: async () => undefined,
  },
  telemetry: { emit: () => undefined },
});

export function run() {
  return executeNextQuery(engine, contract, ["detail"], () => ({
    requestId: randomUUID(),
    readRequest: async () => ({
      protocolVersion: 1,
      query: contract.id,
      input: {},
      defer: ["detail"],
    }),
  }));
}
