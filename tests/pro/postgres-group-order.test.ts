import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  GenericQueryEngine,
  referenceEngineLimits,
} from "../../src/execution/application/generic-engine.ts";
import type {
  OperationAuthority,
  TaskContext,
} from "../../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../../src/execution/application/physical-operations.ts";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../../src/execution/application/query-definition.ts";
import { QueryRejection } from "../../src/execution/application/query-rejection.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { PostgresSource } from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { QueryServer } from "../../src/execution/presentation/node/query-server.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { ProgressiveReducer } from "../../src/protocol/progressive.ts";
import { sourceConfig } from "./config.ts";
import { rawHttps } from "./http-client.ts";
import { guardProfile, qualificationSet } from "./profiles.mjs";

const groupNames = ["orders", "history", "price"] as const;
const slowSeconds = 0.5;
const row = z.strictObject({ value: z.literal(1) });
const variant: SqlVariant = {
  id: "work",
  text: "SELECT 1 AS value FROM pg_sleep($1)",
  parameters: z.tuple([z.number()]),
  row,
  maxRows: 1,
  maxBytes: 64,
};

/** A card with two slow groups and a fast one; two groups run at once. */
function card(id: string, priceTimeoutMs: number, groupOrder?: readonly ["price"]) {
  const cell = z.strictObject({ count: z.number() });
  const contract = defineContract({
    id,
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { orders: cell, history: cell, price: cell },
  });
  const group = (seconds: number, timeoutMs: number) => ({
    source: "catalog",
    timeoutMs,
    maxBatchSize: 50,
    maxBusinessCalls: 1 as const,
    async load({ ids }: { readonly ids: readonly string[] }, context: TaskContext<null>) {
      await context.call(
        "catalog",
        { variant: variant.id, parameters: [seconds] },
        z.array(row).length(1),
      );
      return ids.map((key) => ({
        id: key,
        result: { status: "ready" as const, value: { count: 1 } },
      }));
    },
  });
  const query = defineQuery({
    contract,
    policy: { ...referencePolicy, maxConcurrentGroups: 2 },
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize() {
      return null;
    },
    pageSize: () => 1,
    root: {
      source: "catalog",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        await context.call(
          "catalog",
          { variant: variant.id, parameters: [0] },
          z.array(row).length(1),
        );
        return { items: [{ id: "item" }], pageInfo: { endCursor: null, hasNextPage: false } };
      },
    },
    groups: {
      orders: group(slowSeconds, 900),
      history: group(slowSeconds, 900),
      price: group(0.01, priceTimeoutMs),
    },
    ...(groupOrder ? { groupOrder } : {}),
  });
  return { contract, query };
}
// With 400 ms the fast group cannot wait for a slow one; with 900 ms only the list helps it.
const cards = [
  card("order.timeout.v1", 400),
  card("order.list.v1", 900, ["price"]),
  card("order.client.v1", 900),
] as const;

for (const profile of ["pg17", "pg18"] as const) {
  void test(`${profile}: a fast group is served before two slow ones over HTTPS`, async (t) => {
    assert.equal(qualificationSet, "component");
    const manifest = await guardProfile(profile);
    const generation = randomUUID();
    const authority: OperationAuthority = {
      healthy: () => true,
      async begin(context, sourceId) {
        return { generation, sourceId, operationId: context.operationId };
      },
      async acquired() {
        /* The durable ledger has its own suite. */
      },
      async settle() {
        /* The adapter's own proof decides about the lease. */
      },
    };
    const config = {
      ...(await sourceConfig(profile, "catalog", generation)),
      rootReserve: 0,
      rlsRelations: ["catalog.products"],
    };
    const catalog = new PostgresSource(
      config,
      [variant],
      new PhysicalOperations(authority, systemClock, generation),
    );
    const cleanups = [() => catalog.close()];
    // Last opened, first closed; every step runs even when an earlier one fails.
    t.after(async () => {
      const failures: unknown[] = [];
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch((error: unknown) => failures.push(error));
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "POSTGRES_GROUP_ORDER_CLEANUP_FAILED");
      }
    });
    await catalog.verify();
    const engine = new GenericQueryEngine({
      registry: new QueryRegistry(cards.map(({ query }) => query)),
      clock: systemClock,
      encoder: ndjsonEncoder(),
      sources: [catalog],
      identity: {
        sources: [],
        maxBusinessCalls: 0,
        async resolve(_context, evidence) {
          // A fixture credential; real verification has its own suite.
          if (evidence !== "Bearer tenant-1") {
            throw new QueryRejection("UNAUTHENTICATED");
          }
          return {
            tenantId: "tenant-1",
            principalId: null,
            authScopeVersion: "v1",
            context: null,
          };
        },
      },
      authority,
      telemetry: {
        emit() {
          /* The response carries the outcome. */
        },
      },
      limits: referenceEngineLimits,
    });
    const server = new QueryServer(engine, {
      tls: {
        cert: await readFile(join(manifest.directory, "server.crt"), "utf8"),
        key: await readFile(join(manifest.directory, "server.key"), "utf8"),
      },
      drainMs: 1500,
      hardCutoffMs: 5000,
    });
    await server.listen("127.0.0.1", 0);
    cleanups.push(() => server.close());
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const origin = `https://127.0.0.1:${address.port}`;
    const outcomes = [];
    for (const { contract } of cards) {
      const response = await rawHttps(origin, "/v1/query/ndjson", config.ca, {
        format: "text",
        headers: { accept: "application/x-ndjson", authorization: "Bearer tenant-1" },
        body: JSON.stringify({
          protocolVersion: 1,
          query: contract.id,
          input: {},
          defer: groupNames,
        }),
      });
      assert.equal(response.status, 200);
      const reducer = new ProgressiveReducer(
        contract,
        groupNames,
        String(response.headers["x-pqe-request-id"]),
      );
      for (const line of String(response.body).trimEnd().split("\n")) {
        reducer.accept(JSON.parse(line));
      }
      reducer.end();
      const { initial, patches, completion } = reducer.snapshot;
      assert.deepEqual(initial?.pendingGroups, groupNames);
      outcomes.push([contract.id, completion?.status, patches[0]?.group === "price"]);
    }
    assert.deepEqual(outcomes, [
      ["order.timeout.v1", "full", true],
      ["order.list.v1", "full", true],
      // Equal timeouts without a list keep the client's order.
      ["order.client.v1", "full", false],
    ]);
    assert.equal(engine.ready, true);
    assert.equal(engine.quarantined, 0);
  });
}
