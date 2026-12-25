import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";
import {
  PostgresSource,
  type PostgresSourceConfig,
} from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { PhysicalOperations } from "../../src/execution/application/physical-operations.ts";
import type { OperationAuthority } from "../../src/execution/application/generic-contracts.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { callContext, TaskFailure } from "../../src/execution/application/task-boundary.ts";
import type { SourceContext } from "../../src/execution/application/generic-contracts.ts";
import { guardProfile, connectionConfig, type ProfileName } from "./profiles.mjs";

const variants: readonly SqlVariant[] = [
  {
    id: "list",
    text: "SELECT id::text,name,price_minor::text FROM catalog.products ORDER BY created_us DESC,id DESC LIMIT 18",
    parameters: z.tuple([]),
    row: z.strictObject({ id: z.uuid(), name: z.string(), price_minor: z.string() }),
    maxRows: 18,
    maxBytes: 32768,
  },
  {
    id: "count",
    text: "SELECT count(*)::text AS count FROM catalog.products",
    parameters: z.tuple([]),
    row: z.strictObject({ count: z.string() }),
    maxRows: 1,
    maxBytes: 128,
  },
  {
    id: "slow",
    text: "SELECT 1 AS value FROM pg_sleep($1)",
    parameters: z.tuple([z.number().min(0).max(2)]),
    row: z.strictObject({ value: z.literal(1) }),
    maxRows: 1,
    maxBytes: 128,
  },
  {
    id: "oversized",
    text: "SELECT repeat('x',1000000) AS value",
    parameters: z.tuple([]),
    row: z.strictObject({ value: z.string() }),
    maxRows: 1,
    maxBytes: 1024,
  },
  {
    id: "too_many",
    text: "SELECT n AS value FROM generate_series(1,1000)n",
    parameters: z.tuple([]),
    row: z.strictObject({ value: z.number() }),
    maxRows: 50,
    maxBytes: 65536,
  },
];
const evidence: unknown[] = [];
for (const profile of ["pg17", "pg18"] satisfies readonly ProfileName[]) {
  void test(`${profile}: verified TLS, bounded reads, tenant scope, cancellation and independent settlement`, async (t) => {
    const manifest = await guardProfile(profile);
    const generation = randomUUID();
    const config: PostgresSourceConfig = {
      id: "native-data",
      serverId: manifest.id,
      host: "127.0.0.1",
      port: manifest.port,
      database: manifest.database,
      user: "pqe_pro_reader",
      password: manifest.readerPassword,
      servername: "localhost",
      ca: await readFile(join(manifest.directory, "ca.crt"), "utf8"),
      expectedMajor: profile === "pg17" ? 17 : 18,
      rlsRelations: [
        "catalog.products",
        "catalog.memberships",
        "catalog.delivery_contexts",
        "catalog.reviews",
        "work_items.items",
        "work_items.memberships",
        "work_items.enrichment",
      ],
      generation,
      capacity: 6,
      rootReserve: 2,
      maxQueuedTasks: 16,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    };
    const physicalIdentity = z.strictObject({
      serverId: z.literal(config.serverId),
      database: z.literal(config.database),
      role: z.literal(config.user),
      pid: z.number().int().positive(),
      backendStart: z.string().min(1).max(64),
      generation: z.literal(config.generation),
    });
    const controls: unknown[] = [];
    const startupIdentities: z.infer<typeof physicalIdentity>[] = [];
    const authority: OperationAuthority = {
      healthy: () => true,
      async begin(context, sourceId) {
        controls.push({ operationId: context.operationId, sourceId, kind: context.kind });
        return { generation, operationId: context.operationId, sourceId };
      },
      async acquired(receipt, identity) {
        controls.push({ identity });
        if (receipt.sourceId === `${config.id}.startup`) {
          startupIdentities.push(physicalIdentity.parse(identity));
        }
      },
      async settle(_receipt, report) {
        controls.push({ state: report.state });
      },
    };
    const physical = new PhysicalOperations(authority, systemClock, generation);
    const unverifiedPhysical = new PhysicalOperations(
      { ...authority, healthy: () => false },
      systemClock,
      generation,
    );
    const unstarted = new PostgresSource(config, variants, unverifiedPhysical);
    const unstartedClose = unstarted.close();
    assert.equal(unstarted.close(), unstartedClose);
    await unstartedClose;
    await assert.rejects(unstarted.verify(), /POSTGRES_VERIFICATION_OWNERSHIP_REQUIRED/u);
    assert.equal(
      controls.length,
      0,
      "An unstarted source closes without acquiring authority or a database session",
    );
    const source = new PostgresSource(config, variants, physical);
    // The explicit close below is checked by the observer. Also close on early failures.
    t.after(() => source.close());
    const observer = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    const identities: Readonly<Record<string, string | number>>[] = [];
    let next = 0;
    function context(
      tenant: string,
      signal = new AbortController().signal,
      onAcquired?: SourceContext["acquired"],
    ): SourceContext {
      return {
        ...callContext({
          requestId: `native-${++next}`,
          operationId: `native-${next}`,
          tenantId: tenant,
          kind: "root",
          signal,
          clock: systemClock,
          deadlineAtMs: systemClock.now() + 1500,
        }),
        async acquired(identity) {
          identities.push(identity);
          if (onAcquired) {
            await onAcquired(identity);
          }
        },
      };
    }
    try {
      await observer.connect();
      const verified = await source.verify();
      const qualifiedStartup = z.array(physicalIdentity).length(7).parse(startupIdentities);
      assert.equal(new Set(qualifiedStartup.map((identity) => identity.pid)).size, 7);
      const readyBackendSchema = z.strictObject({
        pid: z.number().int().positive(),
        backendStart: z.string().min(1).max(64),
        database: z.literal(config.database),
        role: z.literal(config.user),
        applicationName: z.enum([`pqe.pro.${generation}`, `pqe.probe.${generation}`]),
        state: z.literal("idle"),
        noTransaction: z.literal(true),
        tls: z.literal(true),
        serverId: z.literal(config.serverId),
      });
      const readyBackends = z
        .array(readyBackendSchema)
        .length(7)
        .parse(
          (
            await observer.query({
              text: `SELECT a.pid,a.backend_start::text AS "backendStart",a.datname AS database,a.usename AS role,
            a.application_name AS "applicationName",a.state,a.xact_start IS NULL AS "noTransaction",s.ssl AS tls,
            (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS "serverId"
            FROM pg_stat_activity a LEFT JOIN pg_stat_ssl s USING(pid)
            WHERE a.application_name=ANY($1::text[]) ORDER BY a.pid`,
              values: [[`pqe.pro.${generation}`, `pqe.probe.${generation}`]],
            })
          ).rows,
        );
      assert.equal(new Set(readyBackends.map((backend) => backend.pid)).size, 7);
      assert.equal(
        readyBackends.filter((backend) => backend.applicationName === `pqe.pro.${generation}`)
          .length,
        6,
      );
      assert.equal(
        readyBackends.filter((backend) => backend.applicationName === `pqe.probe.${generation}`)
          .length,
        1,
      );
      for (const identity of qualifiedStartup) {
        assert.ok(
          readyBackends.some(
            (backend) =>
              backend.pid === identity.pid && backend.backendStart === identity.backendStart,
          ),
        );
      }
      assert.deepEqual(source.snapshot().pool, { total: 6, idle: 6, queued: 0 });
      assert.deepEqual(source.snapshot().probe, { total: 1, idle: 1, queued: 0 });

      for (const tenant of ["tenant-1", "tenant-2", "tenant-3", "tenant-4"]) {
        const operation = source.start({ variant: "count", parameters: [] }, context(tenant));
        assert.deepEqual(await operation.result, [{ count: "25000" }]);
        assert.equal((await operation.settled).state, "settled");
      }
      const denied = source.start({ variant: "count", parameters: [] }, context("foreign-tenant"));
      assert.deepEqual(await denied.result, [{ count: "0" }]);
      assert.equal((await denied.settled).state, "settled");
      const listing = source.start({ variant: "list", parameters: [] }, context("tenant-1"));
      assert.equal(z.array(z.unknown()).parse(await listing.result).length, 18);
      assert.equal((await listing.settled).state, "settled");
      const reusedIdentities = z.array(physicalIdentity).length(6).parse(identities);
      const startupIdentity = physicalIdentity.parse(reusedIdentities[0]);
      assert.ok(
        qualifiedStartup.some(
          (identity) =>
            identity.pid === startupIdentity.pid &&
            identity.backendStart === startupIdentity.backendStart,
        ),
      );
      for (const identity of reusedIdentities) {
        assert.deepEqual(identity, startupIdentity);
      }
      const backendRows: unknown = (
        await observer.query({
          text: `SELECT a.pid,a.backend_start::text AS "backendStart",a.datname AS database,a.usename AS role,
          a.application_name AS "applicationName",a.backend_type AS "backendType",a.state,
          a.xact_start IS NULL AS "noTransaction",s.ssl AS tls,
          a.pid=$2 AND a.backend_start=$3::timestamptz AS "matchesVerifiedBackend",
          (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS "serverId"
          FROM pg_stat_activity a LEFT JOIN pg_stat_ssl s USING(pid)
          WHERE a.application_name=$1`,
          values: [`pqe.pro.${generation}`, startupIdentity.pid, startupIdentity.backendStart],
        })
      ).rows;
      const observedBackends = z
        .array(
          z.strictObject({
            pid: z.number().int().positive(),
            backendStart: z.string().min(1).max(64),
            database: z.literal(config.database),
            role: z.literal(config.user),
            applicationName: z.literal(`pqe.pro.${generation}`),
            backendType: z.literal("client backend"),
            state: z.literal("idle"),
            noTransaction: z.literal(true),
            tls: z.literal(true),
            matchesVerifiedBackend: z.boolean(),
            serverId: z.literal(config.serverId),
          }),
        )
        .length(6)
        .parse(backendRows);
      assert.equal(new Set(observedBackends.map((backend) => backend.pid)).size, 6);
      assert.equal(observedBackends.filter((backend) => backend.matchesVerifiedBackend).length, 1);
      for (const backend of observedBackends) {
        assert.ok(
          qualifiedStartup.some(
            (identity) =>
              identity.pid === backend.pid && identity.backendStart === backend.backendStart,
          ),
        );
      }
      const afterReuse = source.snapshot();
      assert.equal(afterReuse.businessStatements, 6);
      assert.equal(afterReuse.controlStatements, 32);
      const sessionReuse = {
        qualifiedStartup,
        independentlyReadyBackends: readyBackends,
        startupIdentity,
        businessIdentities: reusedIdentities,
        independentBackends: observedBackends,
        sourceCounters: {
          businessStatements: afterReuse.businessStatements,
          controlStatements: afterReuse.controlStatements,
        },
      };
      const controller = new AbortController();
      const slow = source.start(
        { variant: "slow", parameters: [1] },
        context("tenant-1", controller.signal),
      );
      const rejection = assert.rejects(slow.result, /UPSTREAM_ERROR|CANCELLED/u);
      let active = false;
      const end = performance.now() + 800;
      while (performance.now() < end) {
        const row = (
          await observer.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS active FROM pg_stat_activity WHERE application_name=$1 AND query LIKE '%pg_sleep%' AND state='active'",
            values: [`pqe.pro.${generation}`],
          })
        ).rows[0];
        if (row?.active === 1) {
          active = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(active, true);
      const beforeParallel = source.snapshot();
      assert.equal(beforeParallel.businessStatements, 7);
      assert.equal(beforeParallel.controlStatements, 34);
      const parallelBackendSchema = z.strictObject({
        pid: z.number().int().positive(),
        backendStart: z.string().min(1).max(64),
        database: z.literal(config.database),
        role: z.literal(config.user),
        applicationName: z.literal(`pqe.pro.${generation}`),
        backendType: z.literal("client backend"),
        state: z.string().min(1).max(64),
        noTransaction: z.boolean(),
        tls: z.literal(true),
        matchesVerifiedBackend: z.boolean(),
        matchesParallelBackend: z.boolean(),
        slowQuery: z.boolean(),
        serverId: z.literal(config.serverId),
      });
      const parallelSessionSchema = z.strictObject({
        identity: physicalIdentity,
        independentBackends: z.array(parallelBackendSchema).length(6),
        beforeAcquisition: z.strictObject({
          businessStatements: z.literal(7),
          controlStatements: z.literal(34),
        }),
        atAcquisition: z.strictObject({
          businessStatements: z.literal(7),
          controlStatements: z.literal(34),
        }),
      });
      let parallelSession: z.infer<typeof parallelSessionSchema> | undefined;
      const oversized = source.start(
        { variant: "oversized", parameters: [] },
        context("tenant-1", undefined, async (identity) => {
          try {
            const parallelIdentity = physicalIdentity.parse(identity);
            assert.notEqual(parallelIdentity.pid, startupIdentity.pid);
            assert.ok(
              qualifiedStartup.some(
                (identity) =>
                  identity.pid === parallelIdentity.pid &&
                  identity.backendStart === parallelIdentity.backendStart,
              ),
            );
            const observed = z
              .array(parallelBackendSchema)
              .length(6)
              .parse(
                (
                  await observer.query({
                    text: `SELECT a.pid,a.backend_start::text AS "backendStart",a.datname AS database,a.usename AS role,
                  a.application_name AS "applicationName",a.backend_type AS "backendType",a.state,
                  a.xact_start IS NULL AS "noTransaction",s.ssl AS tls,
                  a.pid=$2 AND a.backend_start=$3::timestamptz AS "matchesVerifiedBackend",
                  a.pid=$4 AND a.backend_start=$5::timestamptz AS "matchesParallelBackend",
                  a.query LIKE '%pg_sleep%' AS "slowQuery",
                  (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS "serverId"
                  FROM pg_stat_activity a LEFT JOIN pg_stat_ssl s USING(pid)
                  WHERE a.application_name=$1 ORDER BY a.pid`,
                    values: [
                      `pqe.pro.${generation}`,
                      startupIdentity.pid,
                      startupIdentity.backendStart,
                      parallelIdentity.pid,
                      parallelIdentity.backendStart,
                    ],
                  })
                ).rows,
              );
            const verifiedBackend = observed.find((row) => row.pid === startupIdentity.pid);
            const parallelBackend = observed.find((row) => row.pid === parallelIdentity.pid);
            assert.ok(verifiedBackend);
            assert.ok(parallelBackend);
            assert.equal(verifiedBackend.state, "active");
            assert.equal(verifiedBackend.slowQuery, true);
            assert.equal(verifiedBackend.matchesVerifiedBackend, true);
            assert.equal(verifiedBackend.matchesParallelBackend, false);
            assert.equal(parallelBackend.state, "idle");
            assert.equal(parallelBackend.noTransaction, true);
            assert.equal(parallelBackend.matchesParallelBackend, true);
            assert.equal(parallelBackend.matchesVerifiedBackend, false);
            const atAcquisition = source.snapshot();
            parallelSession = parallelSessionSchema.parse({
              identity: parallelIdentity,
              independentBackends: observed,
              beforeAcquisition: {
                businessStatements: beforeParallel.businessStatements,
                controlStatements: beforeParallel.controlStatements,
              },
              atAcquisition: {
                businessStatements: atAcquisition.businessStatements,
                controlStatements: atAcquisition.controlStatements,
              },
            });
          } finally {
            // Stop the original slow operation before waiting for the oversized result.
            controller.abort(new TaskFailure("CANCELLED"));
          }
        }),
      );
      const oversizedRejection = assert.rejects(oversized.result, /UPSTREAM_ERROR|INVALID_RESULT/u);
      const assertionResults = await Promise.allSettled([rejection, oversizedRejection]);
      const settlements = await Promise.allSettled([slow.settled, oversized.settled]);
      assert.deepEqual(
        assertionResults.map((result) => result.status),
        ["fulfilled", "fulfilled"],
      );
      assert.deepEqual(
        settlements.map((result) => result.status),
        ["fulfilled", "fulfilled"],
      );
      assert.deepEqual(
        settlements.map((result) =>
          result.status === "fulfilled" ? result.value.state : "rejected",
        ),
        ["settled", "settled"],
      );
      assert.ok(
        parallelSession,
        "A distinct qualified startup session must be independently observed",
      );
      // Each invalid stream destroys one known session; exhaust the remaining four before
      // qualifying an actual replacement rather than calling another warm slot a cold session.
      for (let index = 0; index < 4; index++) {
        assert.equal(source.snapshot().pool.total, 4 - index);
        const tooMany = source.start({ variant: "too_many", parameters: [] }, context("tenant-1"));
        await assert.rejects(
          tooMany.result,
          (error: unknown) =>
            error instanceof Error &&
            error.message === "INVALID_RESULT" &&
            error.cause instanceof Error &&
            error.cause.message === "POSTGRES_RESULT_LIMIT",
        );
        assert.equal((await tooMany.settled).state, "settled");
        assert.equal(source.snapshot().pool.total, 3 - index);
      }

      const beforeCold = source.snapshot();
      assert.equal(beforeCold.businessStatements, 12);
      assert.equal(beforeCold.pool.total, 0);
      assert.equal(beforeCold.debt, 0);
      assert.equal(beforeCold.physicalControls.debt, 0);
      const coldBackendSchema = z.strictObject({
        pid: z.number().int().positive(),
        backendStart: z.string().min(1).max(64),
        database: z.literal(config.database),
        role: z.literal(config.user),
        applicationName: z.literal(`pqe.pro.${generation}`),
        state: z.literal("idle"),
        noTransaction: z.literal(true),
        tls: z.literal(true),
        serverId: z.literal(config.serverId),
      });
      let coldSession:
        | {
            readonly identity: z.infer<typeof physicalIdentity>;
            readonly independentBackends: readonly z.infer<typeof coldBackendSchema>[];
            readonly beforeAcquisition: {
              readonly businessStatements: number;
              readonly controlStatements: number;
            };
            readonly atAcquisition: {
              readonly businessStatements: number;
              readonly controlStatements: number;
            };
          }
        | undefined;
      const replacement = source.start(
        { variant: "count", parameters: [] },
        context("tenant-1", undefined, async (identity) => {
          const coldIdentity = physicalIdentity.parse(identity);
          assert.equal(
            qualifiedStartup.some(
              (startup) =>
                startup.pid === coldIdentity.pid &&
                startup.backendStart === coldIdentity.backendStart,
            ),
            false,
          );
          const independentBackends = z
            .array(coldBackendSchema)
            .length(1)
            .parse(
              (
                await observer.query({
                  text: `SELECT a.pid,a.backend_start::text AS "backendStart",a.datname AS database,a.usename AS role,
                a.application_name AS "applicationName",a.state,a.xact_start IS NULL AS "noTransaction",s.ssl AS tls,
                (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS "serverId"
                FROM pg_stat_activity a LEFT JOIN pg_stat_ssl s USING(pid)
                WHERE a.application_name=$1`,
                  values: [`pqe.pro.${generation}`],
                })
              ).rows,
            );
          assert.equal(independentBackends[0]?.pid, coldIdentity.pid);
          assert.equal(independentBackends[0]?.backendStart, coldIdentity.backendStart);
          const atAcquisition = source.snapshot();
          assert.equal(atAcquisition.businessStatements, beforeCold.businessStatements);
          assert.equal(atAcquisition.controlStatements, beforeCold.controlStatements + 1);
          coldSession = {
            identity: coldIdentity,
            independentBackends,
            beforeAcquisition: {
              businessStatements: beforeCold.businessStatements,
              controlStatements: beforeCold.controlStatements,
            },
            atAcquisition: {
              businessStatements: atAcquisition.businessStatements,
              controlStatements: atAcquisition.controlStatements,
            },
          };
        }),
      );
      assert.deepEqual(await replacement.result, [{ count: "25000" }]);
      assert.equal((await replacement.settled).state, "settled");
      assert.ok(
        coldSession,
        "A replacement connection must be independently identified before business SQL",
      );
      const after = source.snapshot();
      assert.equal(after.active, 0);
      assert.equal(after.cancelActive, 0);
      assert.equal(after.debt, 0);
      assert.equal(after.physicalControls.debt, 0);
      assert.ok(after.cancelRequests >= 2);
      assert.equal(after.businessStatements, 13);
      await source.close();
      // close() ends the pools on the client side; PostgreSQL removes a backend from
      // pg_stat_activity only after its process has exited, so observe within a bounded window.
      const remainingDeadline = performance.now() + 750;
      let remaining: Record<string, unknown> | undefined;
      do {
        remaining = (
          await observer.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=ANY($1::text[])",
            values: [[`pqe.pro.${generation}`, `pqe.probe.${generation}`]],
          })
        ).rows[0];
        if (remaining?.count === 0) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      } while (performance.now() < remainingDeadline);
      assert.equal(remaining?.count, 0);
      evidence.push({
        profile,
        verified,
        generation,
        sessionReuse,
        parallelSession,
        coldSession,
        physicalIdentities: identities,
        snapshot: after,
        physicalControlEvidence: controls,
        finalBackends: remaining?.count,
        dataset: { recordsPerDomain: 100000, tenants: 4, recordsPerTenant: 25000 },
      });
    } finally {
      await observer.end();
    }
  });
}
for (const profile of ["pg17", "pg18"] satisfies readonly ProfileName[]) {
  void test(`${profile}: the RLS guard refuses permissive policies that ignore pqe.tenant_id`, async () => {
    const manifest = await guardProfile(profile);
    const owner = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    // A disposable schema of the owned component profile; dropped below, existing tables untouched.
    const schema = `rls_guard_${randomUUID().replaceAll("-", "")}`;
    const ca = await readFile(join(manifest.directory, "ca.crt"), "utf8");
    const verify = async (relation: string) => {
      const generation = randomUUID();
      const authority: OperationAuthority = {
        healthy: () => true,
        begin: (context, sourceId) =>
          Promise.resolve({ generation, operationId: context.operationId, sourceId }),
        acquired: () => Promise.resolve(),
        settle: () => Promise.resolve(),
      };
      const source = new PostgresSource(
        {
          id: "native-rls-guard",
          serverId: manifest.id,
          host: "127.0.0.1",
          port: manifest.port,
          database: manifest.database,
          user: "pqe_pro_reader",
          password: manifest.readerPassword,
          servername: "localhost",
          ca,
          expectedMajor: profile === "pg17" ? 17 : 18,
          rlsRelations: [`${schema}.${relation}`],
          generation,
          capacity: 2,
          rootReserve: 1,
          maxQueuedTasks: 4,
          maxDurationMs: 1500,
          cleanupMs: 1000,
        },
        variants,
        new PhysicalOperations(authority, systemClock, generation),
      );
      try {
        await source.verify();
        return { verified: true, stage: undefined };
      } catch (error) {
        assert.match(String(error), /POSTGRES_STARTUP_UNCONFIRMED/u);
        return { verified: false, stage: source.snapshot().firstAcquisitionFailure?.stage };
      } finally {
        await source.close();
      }
    };
    await owner.connect();
    try {
      await owner.query(`CREATE SCHEMA ${schema}`);
      for (const [table, policies] of [
        ["scoped", ["USING (tenant_id=current_setting('pqe.tenant_id',true))"]],
        ["open", ["USING (true)"]],
        ["mixed", ["USING (tenant_id=current_setting('pqe.tenant_id',true))", "USING (true)"]],
        ["foreign", ["USING (tenant_id=current_user)"]],
        ["unpolicied", []],
      ] as const) {
        await owner.query(`CREATE TABLE ${schema}.${table}(tenant_id text NOT NULL)`);
        await owner.query(`ALTER TABLE ${schema}.${table} ENABLE ROW LEVEL SECURITY`);
        await owner.query(`ALTER TABLE ${schema}.${table} FORCE ROW LEVEL SECURITY`);
        for (const [index, policy] of policies.entries()) {
          await owner.query(
            `CREATE POLICY p${index} ON ${schema}.${table} FOR SELECT TO pqe_pro_reader ${policy}`,
          );
        }
      }
      // A permissive policy for another role does not apply to the session role and is not judged.
      await owner.query(`CREATE ROLE ${schema}_other NOLOGIN`);
      await owner.query(
        `CREATE POLICY other ON ${schema}.scoped FOR SELECT TO ${schema}_other USING (true)`,
      );
      await owner.query(`GRANT USAGE ON SCHEMA ${schema} TO pqe_pro_reader`);
      await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO pqe_pro_reader`);

      assert.deepEqual(await verify("scoped"), { verified: true, stage: undefined });
      for (const relation of ["open", "mixed", "foreign", "unpolicied"]) {
        assert.deepEqual(
          await verify(relation),
          { verified: false, stage: "startup_policy" },
          `${relation} must fail POSTGRES_FORCE_RLS_GUARD`,
        );
      }
    } finally {
      await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await owner.query(`DROP ROLE IF EXISTS ${schema}_other`);
      await owner.end();
    }
  });
}
void test("write native TLS qualification evidence without credentials", async () => {
  assert.equal(evidence.length, 2);
  const directory = resolve(
    "docs/evidence/pro/native",
    new Date().toISOString().replaceAll(":", "-"),
  );
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "results.json"),
    JSON.stringify(
      {
        command: "node --test --test-concurrency=1 tests/pro/postgres.test.ts",
        node: process.version,
        platform: process.platform,
        driver: "8.23.1",
        scope: "Owned isolated PostgreSQL 17/18 TLS; bounded read/cancel qualification only",
        results: evidence,
      },
      null,
      2,
    ) + "\n",
  );
});
