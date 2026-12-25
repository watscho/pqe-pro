import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
import { QueryRejection } from "../../src/execution/application/query-rejection.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { PostgresSource } from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { QueryServer } from "../../src/execution/presentation/node/query-server.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { publicProblemSchema } from "../../src/protocol/problem.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { sourceConfig } from "./config.ts";
import { rawHttps } from "./http-client.ts";
import { connectionConfig, guardProfile, qualificationSet } from "./profiles.mjs";

const large = "tenant-1";
const small = "tenant-2";
const tenantSchema = z.enum([large, small]);
const pageRow = z.strictObject({ tenant: tenantSchema });
const reviewRow = z.strictObject({ value: z.literal(1) });
const pageVariant: SqlVariant = {
  id: "page",
  text: "SELECT current_setting('pqe.tenant_id') AS tenant",
  parameters: z.tuple([]),
  row: pageRow,
  maxRows: 1,
  maxBytes: 64,
};
/** The comment shows in pg_stat_activity which tenant a running statement belongs to. */
const reviewsVariant = (tenant: string): SqlVariant => ({
  id: `reviews-${tenant}`,
  text: `SELECT 1 AS value FROM pg_sleep($1) /* reviews of ${tenant} */`,
  parameters: z.tuple([z.number()]),
  row: reviewRow,
  maxRows: 1,
  maxBytes: 64,
});
const contract = defineContract({
  id: "tenant-limit.page.v1",
  input: z.strictObject({ sleep: z.number() }),
  base: z.strictObject({ id: tenantSchema }),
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
      const call = { variant: "page", parameters: [] };
      const [row] = await context.call("catalog", call, z.array(pageRow).length(1));
      assert.ok(row);
      return { items: [{ id: row.tenant }], pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: {
    reviews: {
      source: "reviews",
      timeoutMs: 900,
      maxBatchSize: 50,
      maxBusinessCalls: 1,
      async load({ ids, input }, context) {
        const call = {
          variant: `reviews-${context.identity.tenantId}`,
          parameters: [input.sleep],
        };
        await context.call("reviews", call, z.array(reviewRow).length(1));
        return ids.map((id) => ({ id, result: { status: "ready", value: { count: 1 } } }));
      },
    },
  },
});
/** The tenant whose row the page shows, and whether the answer is complete. */
function pageOf(body: unknown) {
  const { initial, completion } = validatePublicSnapshot(contract, ["reviews"], body);
  return { tenant: initial?.page.items[0]?.id, status: completion?.status };
}

for (const profile of ["pg17", "pg18"] as const) {
  void test(`${profile}: a busy tenant is limited over HTTPS while another gets full pages`, async (t) => {
    assert.equal(qualificationSet, "component");
    const manifest = await guardProfile(profile);
    const generation = randomUUID();
    const cleanups: (() => Promise<unknown>)[] = [];
    // Last opened, first closed; every step runs even when an earlier one fails.
    t.after(async () => {
      const failures: unknown[] = [];
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch((error: unknown) => failures.push(error));
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "POSTGRES_TENANT_LIMIT_CLEANUP_FAILED");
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
        /* The adapter's own proof decides about the lease. */
      },
    };
    const observer = new Client({
      ...(await connectionConfig(profile, "pqe_pro_owner")),
      connectionTimeoutMillis: 2000,
      statement_timeout: 1000,
      query_timeout: 1500,
    });
    await observer.connect();
    cleanups.push(() => observer.end());
    const config = {
      ...(await sourceConfig(profile, "catalog", generation)),
      rootReserve: 0,
      rlsRelations: ["catalog.products"],
    };
    const catalog = new PostgresSource(
      config,
      [pageVariant],
      new PhysicalOperations(authority, systemClock, generation),
    );
    const reviews = new PostgresSource(
      { ...config, id: "reviews", capacity: 4, tenantCapacity: 2, maxQueuedTasks: 8 },
      [reviewsVariant(large), reviewsVariant(small)],
      new PhysicalOperations(authority, systemClock, generation),
    );
    cleanups.push(() => Promise.all([catalog.close(), reviews.close()]));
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
        async resolve(_context, evidence) {
          // A fixture credential; real verification has its own suite.
          const tenant = tenantSchema.safeParse(String(evidence).replace("Bearer ", ""));
          if (!tenant.success) {
            throw new QueryRejection("UNAUTHENTICATED");
          }
          return {
            tenantId: tenant.data,
            principalId: null,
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
      // Memory for every client's preparation, so only the tenant's limit can refuse a request.
      limits: { ...referenceEngineLimits, memoryBytes: 512 * 1024 * 1024, tenantRequests: 3 },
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
    const send = (tenant: string, sleep: number) =>
      rawHttps(origin, "/v1/query/json", config.ca, {
        headers: {
          authorization: `Bearer ${tenant}`,
        },
        body: JSON.stringify({
          protocolVersion: 1,
          query: contract.id,
          input: { sleep },
          defer: ["reviews"],
        }),
      });

    let running = true;
    const answers: { readonly status: number; readonly body: unknown }[] = [];
    // Six clients of one tenant ask again as soon as they have an answer.
    const load = Array.from({ length: 6 }, async () => {
      while (running) {
        const answer = await send(large, 0.15);
        answers.push(answer);
        if (answer.status !== 200) {
          await delay(50);
        }
      }
    });
    let mostStatements = 0;
    const observation = (async () => {
      while (running) {
        const { rowCount } = await observer.query(
          "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND query LIKE $2",
          [`pqe.pro.${generation}`, `%reviews of ${large} %`],
        );
        mostStatements = Math.max(mostStatements, rowCount ?? 0);
        await delay(5);
      }
    })();
    const neighbour: typeof answers = [];
    try {
      await delay(200);
      for (let request = 0; request < 10; request++) {
        neighbour.push(await send(small, 0.01));
      }
      await delay(200);
    } finally {
      running = false;
      await Promise.all([...load, observation]);
    }

    assert.deepEqual(
      neighbour.map(({ status, body }) => [status, pageOf(body)]),
      neighbour.map(() => [200, { tenant: small, status: "full" }]),
    );
    const refused = answers.filter(({ status }) => status !== 200);
    const served = answers.filter(({ status }) => status === 200).map(({ body }) => pageOf(body));
    assert.ok(refused.length > 0);
    for (const { status, body } of refused) {
      assert.equal(status, 429);
      assert.equal(publicProblemSchema.parse(body).code, "RATE_LIMITED");
    }
    assert.ok(served.some(({ status }) => status === "full"));
    assert.ok(served.every(({ tenant }) => tenant === large));
    // Three requests of the tenant were active, but only two of its statements ran at once.
    assert.equal(mostStatements, 2);
    const scopes = engine.scopes.snapshot();
    assert.equal(scopes.tenantRejections, refused.length);
    assert.equal(scopes.principalRejections, 0);
    assert.equal(engine.ready, true);
    assert.equal(engine.quarantined, 0);
  });
}
