import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import {
  GenericQueryEngine,
  referenceEngineLimits,
} from "../../src/execution/application/generic-engine.ts";
import type { OperationAuthority } from "../../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../../src/execution/application/physical-operations.ts";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../../src/execution/application/query-definition.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { PostgresSource } from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { sourceConfig } from "./config.ts";
import { connectionConfig, qualificationSet } from "./profiles.mjs";

const countSchema = z.strictObject({ count: z.literal("25000") });
const sleepSchema = z.strictObject({ value: z.literal(1) });
const catalogVariant: SqlVariant = {
  id: "count",
  text: "SELECT count(*)::text AS count FROM catalog.products",
  parameters: z.tuple([]),
  row: countSchema,
  maxRows: 1,
  maxBytes: 64,
};
const reviewsVariant: SqlVariant = {
  id: "sleep",
  text: "SELECT 1 AS value FROM pg_sleep($1)",
  parameters: z.tuple([z.number()]),
  row: sleepSchema,
  maxRows: 1,
  maxBytes: 64,
};
const contract = defineContract({
  id: "containment.page.v1",
  input: z.strictObject({ sleep: z.number() }),
  base: z.strictObject({ id: z.string() }),
  groups: { reviews: z.strictObject({ count: z.number() }) },
});
const query = defineQuery({
  contract,
  policy: referencePolicy,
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
      const call = { variant: "count", parameters: [] };
      const [row] = await context.call("catalog", call, z.array(countSchema).length(1));
      assert.ok(row);
      return { items: [{ id: row.count }], pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: {
    reviews: {
      source: "reviews",
      timeoutMs: 900,
      maxBatchSize: 50,
      maxBusinessCalls: 1,
      async load({ ids, input }, context) {
        const call = { variant: "sleep", parameters: [input.sleep] };
        await context.call("reviews", call, z.array(sleepSchema).length(1));
        return ids.map((id) => ({ id, result: { status: "ready", value: { count: 1 } } }));
      },
    },
  },
});

/** Polls a positive observation; elapsed time alone never passes. */
async function until(what: string, observe: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!(await observe())) {
    if (performance.now() > deadline) {
      throw new Error(`POSTGRES_CONTAINMENT_NOT_OBSERVED: ${what}`);
    }
    await delay(10);
  }
}

/** Forwards TCP to the database until told to refuse; established connections continue. */
async function proxy(port: number) {
  const sockets = new Set<Socket>();
  let refusing = false;
  let refused = 0;
  const server = createServer((client) => {
    if (refusing) {
      refused++;
      client.destroy();
      return;
    }
    const upstream = createConnection({ host: "127.0.0.1", port });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {
        /* The close event below tears down both sides. */
      });
      socket.once("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    refuse() {
      refusing = true;
    },
    refused: () => refused,
    async close() {
      const closed = once(server, "close");
      server.close();
      for (const socket of sockets) {
        socket.destroy();
      }
      await closed;
    },
  };
}

for (const profile of ["pg17", "pg18"] as const) {
  for (const scope of ["engine", "source"] as const) {
    void test(`${profile}: a lost cancellation transport of an optional source closes the ${scope}`, async (t) => {
      assert.equal(qualificationSet, "component");
      const generation = randomUUID();
      // Last opened, first closed; every step runs even when an earlier one fails.
      const cleanups: (() => Promise<unknown>)[] = [];
      t.after(async () => {
        const failures: unknown[] = [];
        for (const cleanup of cleanups.reverse()) {
          await cleanup().catch((error: unknown) => failures.push(error));
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, "POSTGRES_CONTAINMENT_CLEANUP_FAILED");
        }
      });
      const authority: OperationAuthority = {
        healthy: () => true,
        async begin(context, sourceId) {
          return { generation, sourceId, operationId: context.operationId };
        },
        async acquired() {
          /* The durable ledger has its own suite. */
        },
        async settle() {
          /* An acknowledged report, whatever it says. */
        },
      };
      const shared = { capacity: 2, rootReserve: 0, rlsRelations: ["catalog.products"] };
      const observer = new Client({
        ...(await connectionConfig(profile, "pqe_pro_owner")),
        connectionTimeoutMillis: 2000,
        statement_timeout: 1000,
        query_timeout: 1500,
      });
      await observer.connect();
      cleanups.push(() => observer.end());
      const backends = async (condition: string) => {
        const { rowCount } = await observer.query(
          `SELECT 1 FROM pg_stat_activity WHERE application_name=ANY($1::text[]) AND ${condition}`,
          [[`pqe.pro.${generation}`, `pqe.probe.${generation}`]],
        );
        return rowCount;
      };
      const config = await sourceConfig(profile, "catalog", generation);
      const link = await proxy(config.port);
      cleanups.push(() => link.close());
      // Each source has its own physical owner: a shared one would share its debt as well.
      const catalog = new PostgresSource(
        { ...config, ...shared },
        [catalogVariant],
        new PhysicalOperations(authority, systemClock, generation),
      );
      const reviews = new PostgresSource(
        { ...config, ...shared, id: "reviews", port: link.port, failureScope: scope },
        [reviewsVariant],
        new PhysicalOperations(authority, systemClock, generation),
      );
      cleanups.push(async () => {
        await Promise.all([catalog.close(), reviews.close()]);
        // The statement timeout ends the abandoned query on the server.
        await until("no backend of this test", async () => (await backends("true")) === 0);
      });
      await catalog.verify();
      await reviews.verify();
      const engine = new GenericQueryEngine({
        registry: new QueryRegistry([query]),
        clock: systemClock,
        encoder: ndjsonEncoder(),
        sources: [catalog, reviews],
        identity: {
          sources: [],
          maxBusinessCalls: 0,
          async resolve() {
            return {
              tenantId: "tenant-1",
              principalId: "principal-1",
              authScopeVersion: "v1",
              context: null,
            };
          },
        },
        authority,
        telemetry: {
          emit() {
            /* The engine state is asserted directly. */
          },
        },
        limits: referenceEngineLimits,
      });
      let sequence = 0;
      const execute = (sleep: number, defer: readonly "reviews"[]) =>
        engine.execute({
          requestId: `containment-${++sequence}`,
          async readRequest() {
            return { protocolVersion: 1, query: contract.id, input: { sleep }, defer };
          },
        });
      const complete = async (defer: readonly "reviews"[]) => {
        const handle = execute(0, defer);
        const cells: unknown[] = [];
        try {
          for await (const { event } of handle.events) {
            if (event.type === "initial") {
              assert.deepEqual(event.page.items, [{ id: "25000" }]);
            } else if (event.type === "patch") {
              cells.push(...event.items.map((item) => item.result));
            }
          }
        } finally {
          handle.transportClosed();
        }
        assert.equal((await handle.cleanupDone).disposition, "released");
        return { status: (await handle.finished).status, cells };
      };
      const state = () => engine.sources.snapshot().find(({ id }) => id === "reviews");

      assert.equal(engine.ready, true);
      assert.deepEqual(await complete(["reviews"]), {
        status: "full",
        cells: [{ status: "ready", value: { count: 1 } }],
      });

      // A client leaves while its optional query runs, and the cancel request cannot connect.
      const abandoned = execute(5, ["reviews"]);
      await until(
        "the running optional query",
        async () => (await backends("state='active' AND query LIKE '%pg_sleep%'")) === 1,
      );
      link.refuse();
      abandoned.cancel("client_disconnected");
      abandoned.transportClosed();
      await until("the retained debt", () => state()?.debt === 1);
      assert.equal(reviews.snapshot().cancelRequests, 1);
      assert.equal(link.refused(), 1);
      assert.equal(reviews.healthy(), false);
      assert.equal(catalog.healthy(), true);

      if (scope === "engine") {
        assert.equal(state()?.closed, false);
        assert.equal(engine.ready, false);
        await until("the quarantined execution", () => engine.quarantined === 1);
        assert.throws(() => execute(0, []), /OVERLOADED/u);
        return;
      }
      await until("the released execution", () => engine.owned === 0);
      assert.equal(engine.quarantined, 0);
      assert.equal(engine.memory.used, 0);
      assert.equal(engine.executions.active, 0);
      assert.equal(engine.ready, true);
      assert.equal(state()?.closed, true);
      const statements = reviews.snapshot().businessStatements;
      assert.deepEqual(await complete([]), { status: "full", cells: [] });
      assert.deepEqual(await complete(["reviews"]), {
        status: "partial",
        cells: [{ status: "skipped", reason: "circuit_open" }],
      });
      assert.equal(reviews.snapshot().businessStatements, statements);
      // The lease and the debt outlive the abandoned query itself.
      await until(
        "the end of the abandoned query",
        async () => (await backends("query LIKE '%pg_sleep%' AND state='active'")) === 0,
      );
      assert.equal(state()?.active, 1);
      assert.equal(state()?.debt, 1);
    });
  }
}
