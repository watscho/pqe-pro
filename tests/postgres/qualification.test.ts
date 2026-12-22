import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import type { Client } from "pg";
import { fixtureScopeA, fixtureScopeB } from "../delivery/identities.ts";
import { PostgresCatalog } from "./catalog.ts";
import { fixtureProducts } from "../delivery/fixture-catalog.ts";
import { pageSchema, freezeAuthorization, deliverySchema } from "../delivery/inputs.ts";
import { LocalMetrics, systemClock, createBudgets } from "../delivery/resources.ts";
import { FixtureError } from "../delivery/fixtures.ts";
import { boundary, untilAborted } from "../../src/execution/application/task-boundary.ts";

import { publicProblemSchema } from "../../src/protocol/problem.ts";
import { PostgresExecutor } from "./reader.ts";
import { loadPostgresConfig } from "./config.ts";
import { active, context, executor, observer, saturatedPool, until } from "./helpers.ts";
import { observedVersions } from "../../scripts/observed-versions.mjs";
import { createApplication } from "../delivery/server.ts";
import { createSimulator } from "../delivery/simulator.ts";
import { postgresCatalogFactory } from "../delivery/catalog.ts";
import { readSnapshot, readEnrichment, enrichmentRequest } from "../delivery/protocol.ts";
import { once } from "node:events";
import { join } from "node:path";
import { localPostgresTarget } from "./target.ts";

let admin: Client;
const evidence: { name: string; status: string; details: unknown }[] = [];
before(async () => {
  admin = await observer();
  await admin.query("CHECKPOINT");
});
after(async () => {
  const remaining = admin
    ? await admin.query<{ count: string }>(
        "SELECT count(*) FROM pg_stat_activity WHERE application_name LIKE 'pqe.qualify.%' AND state<>'idle'",
      )
    : null;
  if (remaining) {
    assert.equal(remaining.rows[0]?.count, "0");
  }
  // §28 evidence: versions are observed from the server and the installed driver, never literals.
  const versions = await observedVersions(
    admin
      ? (
          await admin.query<{ version: string }>(
            "SELECT current_setting('server_version') AS version",
          )
        ).rows[0]?.version
      : undefined,
  );
  if (admin) {
    await admin.end();
  }
  const target = localPostgresTarget();
  const evidenceDirectory =
    target.clusterId === undefined
      ? "artifacts/delivery/postgres"
      : `docs/evidence/pro/${new Date().toISOString().replaceAll(":", "-")}-m5-legacy-postgres`;
  await mkdir(evidenceDirectory, { recursive: true });
  await writeFile(
    join(evidenceDirectory, "qualification.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        database: "127.0.0.1:55432/pqe_local_test",
        postgres: versions.postgres ?? "unverified",
        driver: versions.driver,
        versions,
        scope:
          "Direct local PostgreSQL, read-only reader role, FORCE RLS; no PgBouncer/TLS/PG18 qualification",
        checks: evidence,
      },
      null,
      2,
    ) + "\n",
  );
});
function qualify(name: string, action: () => Promise<unknown>): void {
  void test(name, async () => {
    try {
      const details = await action();
      evidence.push({ name, status: "passed", details: details ?? null });
    } catch (error) {
      evidence.push({
        name,
        status: "failed",
        details: error instanceof Error ? error.message : "failure",
      });
      throw error;
    }
  });
}
const sqlState =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof Error && Reflect.get(error, "code") === code;

qualify("dedicated database, read-only role, FORCE RLS and positive timeout defaults", async () => {
  const { instance } = await executor();
  try {
    const rows = await instance.read(fixtureScopeA, context(), "root", {
      text: "SELECT current_database() AS database,current_user AS role,current_setting('transaction_read_only') AS readonly,current_setting('statement_timeout') AS timeout",
    });
    assert.equal(rows[0]?.database, "pqe_local_test");
    assert.equal(rows[0]?.role, "pqe_reader");
    assert.equal(rows[0]?.readonly, "on");
    assert.notEqual(rows[0]?.timeout, "0");
    assert.equal(instance.snapshot().healthy, true);
    return instance.snapshot();
  } finally {
    await instance.close();
  }
});

qualify(
  "root and authorizer execute real parameterized reads with exact money strings",
  async () => {
    const { instance, gate, name } = await executor();
    try {
      const metrics = new LocalMetrics();
      const repository = new PostgresCatalog(instance, metrics);
      const input = {
        categoryId: "chairs" as const,
        sort: "newest" as const,
        deliveryContextId: "demo-home",
      };
      const authorized = freezeAuthorization(
        await repository.authorize(input, true, fixtureScopeA, context()),
        "demo-home",
        true,
      );
      const page = pageSchema.parse(
        await repository.list(fixtureScopeA, { ...context(), authorized }),
      );
      assert.deepEqual(page.items, fixtureProducts);
      assert.equal(instance.snapshot().counters.businessStatements, 2);
      assert.equal(metrics.snapshot().rootCalls, 1);
      assert.equal(metrics.snapshot().preparationCalls, 1);
      assert.equal(gate.active, 0);
      assert.equal((await active(admin, name)).length, 0);
      return {
        rows: page.items.length,
        businessStatements: 2,
        controlStatements: instance.snapshot().counters.controlStatements,
      };
    } finally {
      await instance.close();
    }
  },
);

qualify("RLS alone filters identical IDs across tenants and price scopes", async () => {
  const { instance } = await executor({ max: 1 });
  try {
    const query = {
      text: "SELECT id::text AS id,name,price_minor::text AS price FROM pqe.catalog_product_cards ORDER BY created_at DESC,id DESC",
    };
    const a = await instance.read(fixtureScopeA, context(), "root", query);
    const b = await instance.read(fixtureScopeB, context(), "root", query);
    const wholesale = await instance.read(
      { ...fixtureScopeA, priceListId: "wholesale" },
      context(),
      "root",
      query,
    );
    assert.equal(a.length, 18);
    assert.equal(b.length, 19);
    assert.equal(wholesale.length, 18);
    const sharedA = a.find((row) => row.id === fixtureProducts[0]?.id);
    const sharedB = b.find((row) => row.id === fixtureProducts[0]?.id);
    assert.equal(sharedA?.name, "Aeris chair");
    assert.equal(sharedB?.name, "Tenant B Aeris chair");
    assert.equal(sharedA?.price, "12000");
    assert.equal(sharedB?.price, "22000");
    assert.equal(wholesale[0]?.name, "Wholesale Aeris chair");
    assert.equal(
      a.some((row) => row.name === "Unpublished card"),
      false,
    );
    assert.equal(
      a.some((row) => row.name === "USD-only card"),
      false,
    );
    return {
      tenantARows: a.length,
      tenantBRows: b.length,
      wholesaleRows: wholesale.length,
      sharedId: sharedA?.id,
      differentPrices: [sharedA?.price, sharedB?.price],
    };
  } finally {
    await instance.close();
  }
});

qualify("concurrent tenant requests cannot mix reused pooled connections", async () => {
  const { instance, gate } = await executor({ max: 2 });
  try {
    for (let round = 0; round < 20; round++) {
      const [a, b] = await Promise.all([
        instance.read(fixtureScopeA, context(), "root", {
          text: "SELECT name FROM pqe.catalog_product_cards WHERE id=$1",
          values: [fixtureProducts[0]?.id],
        }),
        instance.read(fixtureScopeB, context(), "root", {
          text: "SELECT name FROM pqe.catalog_product_cards WHERE id=$1",
          values: [fixtureProducts[0]?.id],
        }),
      ]);
      assert.equal(a[0]?.name, "Aeris chair");
      assert.equal(b[0]?.name, "Tenant B Aeris chair");
    }
    assert.equal(gate.active, 0);
    assert.equal(instance.snapshot().pool.waiting, 0);
    assert.ok(instance.snapshot().pool.total <= 2);
    return { alternatingReads: 40, pool: instance.snapshot().pool };
  } finally {
    await instance.close();
  }
});

qualify("transaction-local scope resets and missing context is default-deny", async () => {
  const pool = await saturatedPool();
  const config = await loadPostgresConfig();
  const gate = createBudgets().catalog;
  const instance = new PostgresExecutor(config, gate, { pool });
  try {
    await instance.verify();
    await instance.read(fixtureScopeA, context(), "root", {
      text: "SELECT id FROM pqe.catalog_product_cards",
    });
    const client = await pool.connect();
    try {
      const settings = await client.query<{
        tenant: string | null;
        timeout: string;
        count: string;
      }>(
        "SELECT current_setting('pqe.tenant_id',true) AS tenant,current_setting('statement_timeout') AS timeout,(SELECT count(*) FROM pqe.catalog_product_cards) AS count",
      );
      assert.ok(settings.rows[0]?.tenant === "" || settings.rows[0]?.tenant === null);
      assert.equal(settings.rows[0]?.timeout, "1500ms");
      assert.equal(settings.rows[0]?.count, "0");
      return {
        tenantAfterCommit: settings.rows[0]?.tenant,
        timeoutAfterCommit: settings.rows[0]?.timeout,
        unscopedRows: 0,
      };
    } finally {
      client.release();
    }
  } finally {
    await instance.close();
  }
});

qualify("principal, foreign ID and unpublished-card authorization fail closed", async () => {
  const { instance } = await executor();
  try {
    const repository = new PostgresCatalog(instance, new LocalMetrics());
    const input = {
      categoryId: "chairs" as const,
      sort: "newest" as const,
      deliveryContextId: "demo-home",
    };
    await assert.rejects(
      repository.authorize(
        input,
        true,
        { ...fixtureScopeA, principalId: fixtureScopeB.principalId },
        context(),
      ),
      /FORBIDDEN/u,
    );
    await assert.rejects(
      repository.authorize(input, true, fixtureScopeA, context(), [
        "00000000-0000-4000-8000-000000000019",
      ]),
      /FORBIDDEN/u,
    );
    await assert.rejects(
      repository.authorize(input, true, fixtureScopeA, context(), [
        "00000000-0000-4000-8000-000000000099",
      ]),
      /FORBIDDEN/u,
    );
    await assert.rejects(
      repository.authorize(input, true, fixtureScopeA, context(), [
        "00000000-0000-4000-8000-000000000066",
      ]),
      /FORBIDDEN/u,
    );
    const a = freezeAuthorization(
      await repository.authorize(input, true, fixtureScopeA, context()),
      "demo-home",
      true,
    );
    const b = freezeAuthorization(
      await repository.authorize(input, true, fixtureScopeB, context()),
      "demo-home",
      true,
    );
    assert.notEqual(
      a.deliveryContext?.providerDestinationToken,
      b.deliveryContext?.providerDestinationToken,
    );
    return {
      deniedPrincipal: true,
      deniedForeignId: true,
      deniedUnpublishedId: true,
      distinctPrivateContexts: true,
    };
  } finally {
    await instance.close();
  }
});

qualify(
  "least privilege prevents writes even with an explicit read-write transaction",
  async () => {
    const pool = await saturatedPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ WRITE");
      await assert.rejects(
        client.query(
          "INSERT INTO pqe.ownership VALUES (false,'10000000-0000-4000-8000-000000000001',1)",
        ),
        sqlState("42501"),
      );
      await client.query("ROLLBACK");
      return { sqlState: "42501", writeDenied: true };
    } finally {
      client.release();
      await pool.end();
    }
  },
);

qualify("expired deadline starts no SQL and acquires no source lease", async () => {
  const { instance, gate } = await executor();
  try {
    const before = instance.snapshot().counters;
    await assert.rejects(
      instance.read(fixtureScopeA, context(-1), "root", { text: "SELECT pg_sleep(1)" }),
      /ROOT_TIMEOUT/u,
    );
    assert.equal(instance.snapshot().counters.businessStatements, before.businessStatements);
    assert.equal(gate.active, 0);
    return { businessCalls: 0, gateActive: gate.active };
  } finally {
    await instance.close();
  }
});

qualify(
  "late pool acquisition after logical cancellation releases without business SQL",
  async () => {
    const pool = await saturatedPool();
    const config = await loadPostgresConfig();
    const gate = createBudgets().catalog;
    const instance = new PostgresExecutor(config, gate, { pool });
    await instance.verify();
    const held = await pool.connect();
    const controller = new AbortController();
    let heldReleased = false;
    try {
      const pending = instance.read(fixtureScopeA, context(1000, controller.signal), "root", {
        text: "SELECT pg_sleep(1)",
      });
      const rejected = assert.rejects(pending, /CANCELLED/u);
      await until(
        async () => pool.waitingCount,
        (count) => count === 1,
      );
      controller.abort(new FixtureError("CANCELLED", 499));
      assert.equal(gate.active, 1);
      assert.equal(instance.snapshot().counters.businessStatements, 0);
      held.release();
      heldReleased = true;
      await rejected;
      assert.equal(gate.active, 0);
      assert.equal(pool.waitingCount, 0);
      assert.equal(pool.idleCount, 1);
      return { lateRelease: true, businessCalls: 0, poolIdle: pool.idleCount };
    } finally {
      if (!heldReleased) {
        held.release();
      }
      await instance.close();
    }
  },
);

qualify("bounded pool acquisition fails without issuing a late business query", async () => {
  const pool = await saturatedPool();
  const config = await loadPostgresConfig();
  const instance = new PostgresExecutor(config, createBudgets().catalog, { pool });
  await instance.verify();
  const held = await pool.connect();
  try {
    const started = systemClock.now();
    await assert.rejects(
      instance.read(fixtureScopeA, context(), "root", { text: "SELECT 1" }),
      /OVERLOADED/u,
    );
    const elapsed = systemClock.now() - started;
    assert.ok(elapsed < 700);
    assert.equal(pool.waitingCount, 0);
    assert.equal(instance.snapshot().counters.businessStatements, 0);
    return {
      elapsedMs: elapsed,
      acquisitionFailures: instance.snapshot().counters.acquisitionFailures,
    };
  } finally {
    held.release();
    await instance.close();
  }
});

qualify(
  "server-side statement timeout settles remote SQL without active cancellation",
  async () => {
    const { instance, gate, name } = await executor({
      cancellation: "server_timeout_only",
      max: 1,
    });
    try {
      await assert.rejects(
        instance.read(fixtureScopeA, context(140), "root", {
          text: "/*pqe.qualify.timeout*/ SELECT pg_sleep(10)",
        }),
        /ROOT_TIMEOUT/u,
      );
      assert.equal(instance.snapshot().counters.cancelRequests, 0);
      assert.equal(instance.snapshot().counters.serverTimeouts, 1);
      assert.equal(gate.active, 0);
      assert.equal((await active(admin, name)).length, 0);
      const next = await instance.read(fixtureScopeB, context(), "root", {
        text: "SELECT name FROM pqe.catalog_product_cards WHERE id=$1",
        values: [fixtureProducts[0]?.id],
      });
      assert.equal(next[0]?.name, "Tenant B Aeris chair");
      return { sqlState: "57014", serverTimeouts: 1, remoteActiveAfter: 0 };
    } finally {
      await instance.close();
    }
  },
);

qualify(
  "active CancelRequest stops an observed pg_sleep and destroys the cancelled client",
  async () => {
    const { instance, gate, name } = await executor({ max: 1 });
    const controller = new AbortController();
    try {
      const pending = instance.read(fixtureScopeA, context(1400, controller.signal), "root", {
        text: "/*pqe.qualify.cancel*/ SELECT pg_sleep(10)",
      });
      const rejected = assert.rejects(pending, /CANCELLED/u);
      const running = await until(
        () => active(admin, name),
        (rows) => rows.some((row) => row.wait_event === "PgSleep"),
      );
      const started = systemClock.now();
      controller.abort(new FixtureError("CANCELLED", 499));
      await rejected;
      const elapsed = systemClock.now() - started;
      assert.ok(elapsed < 600);
      assert.equal(instance.snapshot().counters.cancelRequests, 1);
      assert.equal(instance.snapshot().counters.cancelledStatements, 1);
      assert.equal(instance.snapshot().counters.destroyedClients, 1);
      assert.equal(gate.active, 0);
      await until(
        () => active(admin, name),
        (rows) => rows.length === 0,
      );
      const next = await instance.read(fixtureScopeA, context(), "root", {
        text: "SELECT pg_backend_pid() AS pid,42 AS value",
      });
      assert.equal(next[0]?.value, 42);
      assert.notEqual(next[0]?.pid, running[0]?.pid);
      return {
        observedWait: "PgSleep",
        elapsedAfterAbortMs: elapsed,
        sqlState: "57014",
        cancelledClientDestroyed: true,
        nextQueryValue: 42,
      };
    } finally {
      await instance.close();
    }
  },
);

qualify("cancellation near completion never cancels the following pooled request", async () => {
  const { instance, gate } = await executor({ max: 1 });
  try {
    for (let index = 0; index < 12; index++) {
      const controller = new AbortController();
      const pending = instance.read(fixtureScopeA, context(1000, controller.signal), "root", {
        text: "SELECT pg_sleep(0.003)",
      });
      const settled = pending.then(
        () => "completed",
        () => "cancelled",
      );
      setTimeout(() => controller.abort(new FixtureError("CANCELLED", 499)), index % 3);
      await settled;
      const next = await instance.read(fixtureScopeB, context(), "root", {
        text: "SELECT name FROM pqe.catalog_product_cards WHERE id=$1",
        values: [fixtureProducts[0]?.id],
      });
      assert.equal(next[0]?.name, "Tenant B Aeris chair");
    }
    assert.equal(gate.active, 0);
    return { raceRuns: 12, followingRequestsCorrect: 12 };
  } finally {
    await instance.close();
  }
});

qualify("idle pool errors are owned and the next read obtains a healthy connection", async () => {
  const { instance, name } = await executor({ max: 1 });
  try {
    await instance.read(fixtureScopeA, context(), "root", { text: "SELECT 1" });
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1 AND state='idle'",
      [name],
    );
    await until(
      async () => instance.snapshot().counters.idleErrors,
      (count) => count > 0,
    );
    const rows = await instance.read(fixtureScopeB, context(), "root", {
      text: "SELECT name FROM pqe.catalog_product_cards WHERE id=$1",
      values: [fixtureProducts[0]?.id],
    });
    assert.equal(rows[0]?.name, "Tenant B Aeris chair");
    return { idleErrorOwned: true, nextReadSucceeded: true };
  } finally {
    await instance.close();
  }
});

qualify(
  "backend termination retains uncertain capacity until an independent remote settlement check",
  async () => {
    const { instance, gate, name } = await executor();
    try {
      const pending = instance.read(fixtureScopeA, context(1400), "root", {
        text: "/*pqe.qualify.terminate*/ SELECT pg_sleep(10)",
      });
      const rejected = assert.rejects(pending, /UPSTREAM_ERROR/u);
      const running = await until(
        () => active(admin, name),
        (rows) => rows.some((row) => row.wait_event === "PgSleep"),
      );
      await admin.query("SELECT pg_terminate_backend($1)", [running[0]?.pid]);
      await rejected;
      assert.equal(instance.snapshot().counters.uncertainOperations, 1);
      assert.equal(instance.snapshot().debt, 0);
      assert.equal(gate.active, 0);
      assert.equal((await active(admin, name)).length, 0);
      return { serverConfirmedGone: true, uncertainOperations: 1, debtAfter: 0 };
    } finally {
      await instance.close();
    }
  },
);

qualify(
  "logical execution deadline preserves a server-timeout-only physical lease until settlement",
  async () => {
    const { instance, gate, name } = await executor({ cancellation: "server_timeout_only" });
    const task = boundary(
      systemClock,
      systemClock.now() + 1000,
      new AbortController().signal,
      "ROOT_TIMEOUT",
    );
    try {
      const physicalDeadline = systemClock.now() + 400;
      const physical = instance.read(
        fixtureScopeA,
        { ...context(), signal: task.signal, deadlineAtMs: physicalDeadline },
        "root",
        { text: "SELECT pg_sleep(10)" },
      );
      const result = untilAborted(physical, task.signal);
      const rejected = assert.rejects(result, /ROOT_TIMEOUT/u);
      await until(
        () => active(admin, name),
        (rows) => rows.some((row) => row.wait_event === "PgSleep"),
      );
      task.cancel(new FixtureError("ROOT_TIMEOUT", 504));
      await rejected;
      assert.equal(gate.active, 1);
      await assert.rejects(physical, /ROOT_TIMEOUT/u);
      assert.equal(gate.active, 0);
      assert.equal(instance.snapshot().counters.serverTimeouts, 1);
      return { occupiedAfterLogicalTimeout: 1, occupiedAfterServerSettlement: 0 };
    } finally {
      task.dispose();
      await instance.close();
    }
  },
);

qualify(
  "SQL errors roll back before the same pooled connection serves another tenant",
  async () => {
    const { instance, gate } = await executor({ max: 1 });
    try {
      await assert.rejects(
        instance.read(fixtureScopeA, context(), "root", {
          text: "SELECT * FROM pqe.deliberately_missing_relation",
        }),
        /UPSTREAM_ERROR/u,
      );
      const next = await instance.read(fixtureScopeB, context(), "root", {
        text: "SELECT name FROM pqe.catalog_product_cards WHERE id=$1",
        values: [fixtureProducts[0]?.id],
      });
      assert.equal(next[0]?.name, "Tenant B Aeris chair");
      assert.equal(gate.active, 0);
      assert.equal(instance.snapshot().pool.idle, 1);
      return { rollbackSucceeded: true, samePoolNextTenantCorrect: true };
    } finally {
      await instance.close();
    }
  },
);

qualify("database lock waiting is bounded by the task statement deadline", async () => {
  const { instance, gate, name } = await executor({ cancellation: "server_timeout_only" });
  await admin.query("SELECT pg_advisory_lock(782103,99)");
  try {
    const pending = instance.read(fixtureScopeA, context(180), "root", {
      text: "SELECT pg_advisory_xact_lock(782103,99)",
    });
    const rejected = assert.rejects(pending, /ROOT_TIMEOUT/u);
    await until(
      () => active(admin, name),
      (rows) => rows.some((row) => row.wait_event === "advisory"),
    );
    await rejected;
    assert.equal(gate.active, 0);
    assert.equal((await active(admin, name)).length, 0);
    return { waitObserved: "advisory", remoteWaitingAfter: 0 };
  } finally {
    await admin.query("SELECT pg_advisory_unlock(782103,99)");
    await instance.close();
  }
});

qualify(
  "two trusted HTTP compositions preserve tenant-specific root and delivery for shared IDs",
  async () => {
    const config = await loadPostgresConfig();
    const simulator = createSimulator();
    simulator.scenario("fast");
    simulator.server.listen(0, "127.0.0.1");
    await once(simulator.server, "listening");
    const address = simulator.server.address();
    if (!address || typeof address === "string") {
      throw new Error("MISSING_SIMULATOR_PORT");
    }
    const apps = [fixtureScopeA, fixtureScopeB].map((scope) =>
      createApplication(simulator, `http://127.0.0.1:${address.port}`, {
        catalogFactory: postgresCatalogFactory(config),
        scope,
      }),
    );
    try {
      for (const app of apps) {
        await app.verify();
        app.server.listen(0, "127.0.0.1");
        await once(app.server, "listening");
      }
      const responses = await Promise.all(
        apps.map(async (app) => {
          const endpoint = app.server.address();
          if (!endpoint || typeof endpoint === "string") {
            throw new Error("MISSING_HTTP_PORT");
          }
          const response = await fetch(`http://127.0.0.1:${endpoint.port}/v1/query/json`, {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify({
              protocolVersion: 1,
              query: "products.list.v1",
              input: { categoryId: "chairs", sort: "newest", deliveryContextId: "demo-home" },
              defer: ["delivery"],
            }),
          });
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("x-pqe-protocol-version"), "1");
          const snapshot = readSnapshot(
            await response.json(),
            true,
            response.headers.get("x-pqe-request-id"),
          );
          const ids = snapshot.initial.page.items.map((item) => item.id).reverse();
          const enrich = async (requested: readonly string[]) =>
            fetch(`http://127.0.0.1:${endpoint.port}/v1/enrichment`, {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify(enrichmentRequest(requested)),
            });
          const second = await enrich(ids);
          assert.equal(second.status, 200);
          const value = readEnrichment(
            await second.json(),
            ids,
            second.headers.get("x-pqe-request-id"),
          );
          assert.equal(value.status, "full");
          assert.deepEqual(value.items, [...(snapshot.patches[0]?.items ?? [])].reverse());
          const before = app.snapshot().counters;
          const denied = await enrich([ids[0] ?? "", "00000000-0000-4000-8000-999999999999"]);
          assert.equal(denied.status, 403);
          const problem = publicProblemSchema.parse(await denied.json());
          assert.equal(problem.code, "FORBIDDEN");
          assert.equal(problem.requestId, denied.headers.get("x-pqe-request-id"));
          assert.equal(app.snapshot().counters.deliveryCalls, before.deliveryCalls);
          assert.equal(app.snapshot().counters.rootCalls, 1);
          return snapshot;
        }),
      );
      const [a, b] = responses;
      assert.ok(a && b);
      assert.equal(a.completion.status, "full");
      assert.equal(b.completion.status, "full");
      assert.deepEqual(
        a.initial.page.items.map((item) => item.id),
        b.initial.page.items.map((item) => item.id),
      );
      assert.equal(a.initial.page.items[0]?.name, "Aeris chair");
      assert.equal(b.initial.page.items[0]?.name, "Tenant B Aeris chair");
      const firstA = a.patches[0]?.items[0]?.result;
      const firstB = b.patches[0]?.items[0]?.result;
      assert.equal(firstA?.status, "ready");
      assert.equal(firstB?.status, "ready");
      if (firstA?.status !== "ready" || firstB?.status !== "ready") {
        throw new Error("MISSING_READY_DELIVERY");
      }
      assert.equal(deliverySchema.parse(firstA.value).feeMinor, "500");
      assert.equal(deliverySchema.parse(firstB.value).feeMinor, "700");
      assert.equal(JSON.stringify(responses).includes("providerDestinationToken"), false);
      return {
        sameIds: true,
        distinctNamesAndPrices: true,
        distinctDeliveryFees: ["500", "700"],
        privateContextAbsentFromWire: true,
      };
    } finally {
      for (const app of apps) {
        app.server.closeAllConnections();
        await new Promise<void>((resolve) => app.server.close(() => resolve()));
        await app.close();
      }
      simulator.server.closeAllConnections();
      await new Promise<void>((resolve) => simulator.server.close(() => resolve()));
    }
  },
);
