import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, type QueryResult } from "pg";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { GenericQueryEngine } from "../../src/execution/application/generic-engine.ts";
import { QueryRegistry } from "../../src/execution/application/query-definition.ts";
import { executeSsr } from "../../src/execution/application/ssr.ts";
import { serializePublicSnapshot } from "../../src/protocol/snapshot.ts";
import type {
  OperationAuthority,
  SourceSettlement,
} from "../../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../../src/execution/application/physical-operations.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { PostgresSource } from "../../src/execution/infrastructure/postgres/source.ts";
import type { SqlVariant } from "../../src/execution/application/sql-variant.ts";
import { HttpSource } from "../../src/execution/infrastructure/http/source.ts";
import { OidcIdentityPort } from "../../src/execution/infrastructure/identity/oidc.ts";
import { signedCursor } from "../../src/reference/infrastructure/signed-cursor.ts";
import {
  defineCatalogQuery,
  catalogContract,
} from "../../src/catalog/application/registered-query.ts";
import {
  catalogCursor,
  catalogIdentityContext,
} from "../../src/catalog/domain/registered-model.ts";
import { catalogSqlVariants } from "../../src/catalog/infrastructure/registered-sql.ts";
import { catalogDeliveryCodec } from "../../src/catalog/infrastructure/delivery-codec.ts";
import {
  defineWorkItemsQuery,
  workItemsContract,
} from "../../src/work-items/application/registered-query.ts";
import { workCursor, workIdentity } from "../../src/work-items/domain/model.ts";
import { workSqlVariants } from "../../src/work-items/infrastructure/sql.ts";
import { ProgressiveReducer, type ProgressiveEvent } from "../../src/protocol/progressive.ts";
import { sourceConfig } from "./config.ts";
import { connectionConfig } from "./profiles.mjs";
import { providerFixture } from "./provider-fixture.ts";
import { qualifyCatalogPagination } from "./catalog-pagination.ts";
import { qualifyWorkBoards } from "./work-boards.ts";

void test("registered Catalog and Work Items execute on PG17/18 TLS with OIDC, exact cursors and independently authorized D", async (t) => {
  const fixture = await providerFixture({
    destinations: [1, 2, 3, 4].map(
      (tenant) =>
        [
          `private-destination-${tenant}`,
          { version: "v1", days: tenant, feeMinor: "450", currency: "GEL" },
        ] as const,
    ),
  });
  const provider = await fixture.launch();
  const pair = await generateKeyPair("ES256");
  const publicKey = { ...(await exportJWK(pair.publicKey)), alg: "ES256", kid: "domain-key" };
  const identity = new OidcIdentityPort({
    issuer: "https://identity.pqe.test",
    audience: "pqe-reference",
    algorithms: ["ES256"],
    jwks: { keys: [publicKey] },
    projections: new Map([
      [catalogContract.id, { claim: "catalog", schema: catalogIdentityContext }],
      [workItemsContract.id, { claim: "work", schema: workIdentity }],
    ]),
    clockToleranceSeconds: 0,
    maxTokenAgeSeconds: 300,
    now: Date.now,
  });
  const token = async (
    tenant: number,
    overrides: Record<string, unknown> = {},
    principal = `principal-${tenant}`,
  ) =>
    "Bearer " +
    (await new SignJWT({
      tenant_id: `tenant-${tenant}`,
      scope_version: "v1",
      catalog: { priceListId: "retail", currency: "GEL" },
      work: { workspaceRole: "editor" },
      ...overrides,
    })
      .setProtectedHeader({ alg: "ES256", kid: "domain-key", typ: "JWT" })
      .setSubject(principal)
      .setIssuer("https://identity.pqe.test")
      .setAudience("pqe-reference")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(pair.privateKey));
  try {
    for (const profile of ["pg17", "pg18"] as const) {
      const generation = randomUUID();
      const intents = new Map<string, { readonly kind: string; report?: SourceSettlement }>();
      // This component isolates domain/source behavior. Durable authority is qualified separately.
      const authority: OperationAuthority = {
        healthy: () => true,
        async begin(context, sourceId) {
          assert.equal(intents.has(context.operationId), false);
          intents.set(context.operationId, { kind: context.kind });
          return { generation, operationId: context.operationId, sourceId };
        },
        async acquired(receipt, resource) {
          assert.ok(intents.has(receipt.operationId));
          assert.ok(Object.keys(resource).length);
        },
        async settle(receipt, report) {
          const intent = intents.get(receipt.operationId);
          assert.ok(intent);
          intent.report = report;
        },
      };
      const physical = new PhysicalOperations(authority, systemClock, generation);
      const postgresConfiguration = await sourceConfig(profile, "data", generation);
      const postgres = new PostgresSource(
        postgresConfiguration,
        [...catalogSqlVariants, ...workSqlVariants],
        physical,
      );
      const delivery = new HttpSource(
        {
          id: "delivery",
          generation,
          endpoint: provider.origin,
          ca: fixture.ca,
          token: fixture.credential,
          capacity: 6,
          rootReserve: 2,
          maxQueuedTasks: 32,
          maxDurationMs: 1500,
          maxBodyBytes: 65536,
          capacityScope: "local_and_remote",
          providerId: fixture.providerId,
          conformanceDigest: fixture.digest,
          remoteDurationMs: 1000,
          guardMs: 100,
        },
        systemClock,
        catalogDeliveryCodec,
      );
      const keys = {
        active: "domain-cursor",
        keys: new Map([["domain-cursor", randomBytes(32)]]),
        ttlMs: 60000,
        now: Date.now,
      };
      const engine = new GenericQueryEngine({
        registry: new QueryRegistry([
          defineCatalogQuery(
            { postgres: "data", delivery: "delivery" },
            signedCursor(catalogCursor, keys),
          ),
          defineWorkItemsQuery("data", signedCursor(workCursor, keys)),
        ]),
        clock: systemClock,
        sources: [postgres, delivery],
        authority,
        identity,
        encoder: ndjsonEncoder(),
        telemetry: {
          emit() {
            /* No external telemetry in native component qualification. */
          },
        },
      });
      const admin = new Client({
        ...(await connectionConfig(profile, "pqe_pro_owner")),
        query_timeout: postgresConfiguration.cleanupMs,
        statement_timeout: postgresConfiguration.cleanupMs,
      });
      let adminConnected = false;
      let revoked: string | undefined;
      const run = async (
        query: string,
        input: unknown,
        groups: readonly string[],
        authorization: string,
        aggregate = false,
        expectedStatus: "full" | "partial" = "full",
      ) => {
        const id = randomUUID();
        const handle = engine.execute({
          requestId: id,
          deliveryMode: aggregate ? "aggregate" : "stream",
          async readRequest() {
            return { protocolVersion: 1, query, input, defer: groups };
          },
          async readIdentity() {
            return authorization;
          },
        });
        const events: ProgressiveEvent[] = [];
        try {
          for await (const encoded of handle.events) {
            events.push(encoded.event);
          }
        } finally {
          handle.transportClosed();
        }
        assert.equal((await handle.finished).status, expectedStatus);
        assert.equal((await handle.cleanupDone).disposition, "released");
        return events;
      };
      const rejected = async (
        query: string,
        input: unknown,
        groups: readonly string[],
        authorization: string,
        code: string,
      ) => {
        const handle = engine.execute({
          requestId: randomUUID(),
          async readRequest() {
            return { protocolVersion: 1, query, input, defer: groups };
          },
          async readIdentity() {
            return authorization;
          },
        });
        try {
          await assert.rejects(
            async () => {
              for await (const encoded of handle.events) {
                assert.fail(`Rejected request published ${encoded.event.type}`);
              }
            },
            { code },
          );
        } finally {
          handle.transportClosed();
        }
        assert.equal((await handle.finished).initialAccepted, false);
        assert.equal((await handle.cleanupDone).disposition, "released");
      };
      const intentCount = (kind: string) =>
        [...intents.values()].filter((intent) => intent.kind === kind).length;
      const enrich = (
        query: string,
        input: unknown,
        ids: readonly string[],
        groups: readonly string[],
        authorization: string,
      ) =>
        engine.enrich({
          requestId: randomUUID(),
          async readRequest() {
            return { protocolVersion: 1, query, input, ids, defer: groups };
          },
          async readIdentity() {
            return authorization;
          },
        });
      try {
        await admin.connect();
        adminConnected = true;

        const version = await postgres.verify();
        await delivery.verify();

        const ssrInput = (
          tenant: number,
          query: string,
          input: unknown,
          groups: readonly string[],
          authorization: string,
        ) => ({
          requestId: `ssr-${tenant}-${randomUUID()}`,
          async readRequest() {
            return { protocolVersion: 1, query, input, defer: groups };
          },
          async readIdentity() {
            return authorization;
          },
        });
        const catalogGroups = ["reviews", "delivery"];
        const ssrCatalog = await Promise.all(
          [1, 2].map(async (tenant) =>
            executeSsr(
              engine,
              catalogContract,
              catalogGroups,
              ssrInput(
                tenant,
                catalogContract.id,
                {
                  categoryId: "chairs",
                  sort: "newest",
                  pageSize: 18,
                  deliveryContextId: `destination-${tenant}`,
                },
                catalogGroups,
                await token(tenant),
              ),
            ),
          ),
        );
        assert.notEqual(ssrCatalog[0], ssrCatalog[1]);
        for (const [index, snapshot] of ssrCatalog.entries()) {
          assert.equal(snapshot.phase, "complete");
          const first = catalogContract.base.parse(snapshot.initial?.page.items[0]);
          assert.equal(first.imageUrl, `https://images.pqe.example/${index + 1}/25000.webp`);
          assert.equal(catalogContract.base.parse(snapshot.initial?.page.items[1]).imageUrl, null);
          const patch = snapshot.patches.find((entry) => entry.group === "delivery");
          const result = patch?.items[0]?.result;
          assert.equal(result?.status, "ready");
          if (result?.status !== "ready") {
            assert.fail("SSR delivery result required");
          }
          const deliveryValue = catalogContract.groups.delivery.parse(result.value);
          assert.equal(deliveryValue.estimatedDays, index + 1);
          const serialized = serializePublicSnapshot(catalogContract, catalogGroups, snapshot);
          assert.ok(serialized.includes(first.imageUrl));
          for (const privateField of [
            "destinationToken",
            "private-destination",
            "priceListId",
            "principal-",
            "authorization",
          ]) {
            assert.equal(serialized.includes(privateField), false);
          }
        }
        const workGroups = ["activity", "owners", "labels", "audit"];
        const workSsr = await executeSsr(
          engine,
          workItemsContract,
          workGroups,
          ssrInput(
            1,
            workItemsContract.id,
            { boardId: "board-1", pageSize: 18 },
            workGroups,
            await token(1),
          ),
        );
        assert.equal(workSsr.completion?.summary.ready, 72);
        assert.match(workSsr.initial?.page.items[0]?.id ?? "", /^WK-/u);
        await assert.rejects(
          executeSsr(
            engine,
            workItemsContract,
            workGroups,
            ssrInput(
              2,
              workItemsContract.id,
              { boardId: "board-1", pageSize: 18 },
              workGroups,
              await token(2),
            ),
          ),
          { code: "FORBIDDEN" },
        );
        assert.equal(engine.owned, 0);
        assert.equal(engine.memory.used, 0);
        const evidence = process.env.PQE_EVIDENCE_DIR;
        if (evidence) {
          await writeFile(
            join(evidence, `${profile}-work-ssr.json`),
            serializePublicSnapshot(workItemsContract, workGroups, workSsr) + "\n",
          );
        }
        const paginationAuthorization = await token(1);
        await qualifyCatalogPagination({
          admin,
          profile,
          cursors: signedCursor(catalogCursor, keys),
          run: (input) => run(catalogContract.id, input, [], paginationAuthorization),
          rejects: (input, code) =>
            rejected(catalogContract.id, input, [], paginationAuthorization, code),
        });
        for (const tenant of [1, 2, 3, 4]) {
          const authorization = await token(tenant);
          const input = {
            categoryId: "chairs",
            sort: "newest",
            pageSize: 18,
            deliveryContextId: `destination-${tenant}`,
          };
          const events = await run(
            catalogContract.id,
            input,
            ["reviews", "delivery"],
            authorization,
            tenant % 2 === 0,
          );
          const initial = events[0];
          assert.equal(initial?.type, "initial");
          if (initial?.type !== "initial") {
            assert.fail("Initial required");
          }
          assert.equal(initial.page.items.length, 18);
          assert.equal(initial.page.pageInfo.hasNextPage, true);
          const cheapest = await run(
            catalogContract.id,
            { ...input, sort: "priceAsc", pageSize: 2 },
            [],
            authorization,
          );
          const pricePage = cheapest[0];
          assert.equal(pricePage?.type, "initial");
          assert.deepEqual(
            pricePage.page.items.map((row) => catalogContract.base.parse(row).imageUrl),
            [`https://images.pqe.example/${tenant}/500.webp`, null],
          );
          const reducer = new ProgressiveReducer(
            catalogContract,
            ["reviews", "delivery"],
            initial.requestId,
          );
          events.forEach((event) => reducer.accept(event));
          reducer.end();
          assert.equal(
            catalogContract.base.parse(reducer.snapshot.initial?.page.items[0]).imageUrl,
            `https://images.pqe.example/${tenant}/25000.webp`,
          );
          assert.equal(reducer.snapshot.completion?.summary.ready, 36);
          const json = JSON.stringify(events);
          for (const privateField of [
            "destinationToken",
            "private-destination",
            "priceListId",
            "workspaceRole",
            "principal-",
          ]) {
            assert.equal(json.includes(privateField), false);
          }
          const next = await run(
            catalogContract.id,
            { ...input, cursor: initial.page.pageInfo.endCursor },
            [],
            authorization,
          );
          const nextInitial = next[0];
          if (nextInitial?.type !== "initial") {
            assert.fail("Next initial required");
          }
          assert.equal(
            new Set([...initial.page.items, ...nextInitial.page.items].map((row) => row.id)).size,
            36,
          );
          const workEvents = await run(
            workItemsContract.id,
            { boardId: `board-${tenant}`, pageSize: 18 },
            ["activity", "owners", "labels", "audit"],
            authorization,
          );
          const workInitial = workEvents[0];
          if (workInitial?.type !== "initial") {
            assert.fail("Work initial required");
          }
          assert.match(workInitial.page.items[0]?.id ?? "", /^WK-/u);
          assert.equal(workInitial.page.pageInfo.hasNextPage, true);
          const workReducer = new ProgressiveReducer(
            workItemsContract,
            ["activity", "owners", "labels", "audit"],
            workInitial.requestId,
          );
          workEvents.forEach((event) => workReducer.accept(event));
          workReducer.end();
          assert.equal(workReducer.snapshot.completion?.summary.ready, 72);
          const workJson = JSON.stringify(workEvents);
          for (const privateField of [
            "workspaceRole",
            "principal-",
            "scope_version",
            "authorization",
            "tenant-",
          ]) {
            assert.equal(workJson.includes(privateField), false, privateField);
          }

          // A viewer receives audit as not_applicable; the other groups stay ready.
          const viewer = await token(tenant, { work: { workspaceRole: "viewer" } });
          const viewerEvents = await run(
            workItemsContract.id,
            { boardId: `board-${tenant}`, pageSize: 18 },
            ["activity", "audit"],
            viewer,
          );
          const auditPatch = viewerEvents.find(
            (event) => event.type === "patch" && event.group === "audit",
          );
          if (auditPatch?.type !== "patch") {
            assert.fail("Viewer audit patch required");
          }
          assert.equal(auditPatch.items.length, 18);
          for (const row of auditPatch.items) {
            assert.deepEqual(row.result, { status: "unavailable", reason: "not_applicable" });
          }
          if (tenant === 1) {
            const cursor = initial.page.pageInfo.endCursor;
            assert.ok(cursor);
            const rootsBeforeCursor = intentCount("root");
            await rejected(
              catalogContract.id,
              { ...input, deliveryContextId: "destination-2", cursor },
              [],
              await token(2),
              "INVALID_CURSOR",
            );
            assert.equal(intentCount("root"), rootsBeforeCursor);

            const root = await run(catalogContract.id, input, [], authorization);
            const first = root[0];
            if (first?.type !== "initial") {
              assert.fail("D first initial required");
            }
            const ids = first.page.items.map((row) => row.id);
            const rootsBefore = [...intents.values()].filter(
              (intent) => intent.kind === "root",
            ).length;
            const second = enrich(
              catalogContract.id,
              input,
              ids,
              ["reviews", "delivery"],
              authorization,
            );
            try {
              assert.equal((await second.result).summary.ready, 36);
            } finally {
              second.transportClosed();
            }
            assert.equal((await second.cleanupDone).disposition, "released");
            assert.equal(
              [...intents.values()].filter((intent) => intent.kind === "root").length,
              rootsBefore,
            );
            const invalid = enrich(
              catalogContract.id,
              input,
              ["00000000-0000-4000-8000-999999999999"],
              ["delivery"],
              authorization,
            );
            try {
              await assert.rejects(invalid.result, { code: "FORBIDDEN" });
            } finally {
              invalid.transportClosed();
            }
            assert.equal((await invalid.cleanupDone).disposition, "released");

            // Appendix C.1: delivery needs deliveryContextId; the request fails before any I/O.
            const authorizationsBefore = intentCount("authorization");
            await rejected(
              catalogContract.id,
              { categoryId: "chairs", sort: "newest", pageSize: 18 },
              ["delivery"],
              authorization,
              "INVALID_REQUEST",
            );
            assert.equal(intentCount("authorization"), authorizationsBefore);
            const groupsBeforeDenial = intentCount("group");
            await rejected(
              catalogContract.id,
              { ...input, deliveryContextId: "destination-2" },
              ["delivery"],
              authorization,
              "FORBIDDEN",
            );
            assert.equal(intentCount("authorization"), authorizationsBefore + 1);
            assert.equal(intentCount("group"), groupsBeforeDenial);

            // The second request uses the viewer's current permissions for the editor's page.
            const workInput = { boardId: "board-1", pageSize: 18 };
            const workIds = workInitial.page.items.map((item) => item.id);
            const workAuthorizationsBefore = intentCount("authorization");
            const workGroupsBefore = intentCount("group");
            const viewerAudit = enrich(workItemsContract.id, workInput, workIds, ["audit"], viewer);
            try {
              const response = await viewerAudit.result;
              assert.deepEqual(response.groups, [
                {
                  group: "audit",
                  items: workIds.map((id) => ({
                    id,
                    result: { status: "unavailable", reason: "not_applicable" },
                  })),
                },
              ]);
            } finally {
              viewerAudit.transportClosed();
            }
            assert.equal((await viewerAudit.cleanupDone).disposition, "released");
            assert.equal(intentCount("authorization"), workAuthorizationsBefore + 1);
            assert.equal(intentCount("group"), workGroupsBefore);

            // Work Items D: an item outside the authorized board is FORBIDDEN before any group call.
            const firstWorkId = workIds[0];
            assert.ok(firstWorkId);
            const outside = enrich(
              workItemsContract.id,
              workInput,
              [firstWorkId, "WK-999999"],
              ["activity"],
              authorization,
            );
            try {
              await assert.rejects(outside.result, { code: "FORBIDDEN" });
            } finally {
              outside.transportClosed();
            }
            assert.equal((await outside.cleanupDone).disposition, "released");
            assert.equal(intentCount("group"), workGroupsBefore);

            // §18.1: the Work Items cursor continues with its pageSize and restarts with another.
            const workCursorValue = workInitial.page.pageInfo.endCursor;
            assert.ok(workCursorValue);
            const workNext = await run(
              workItemsContract.id,
              { boardId: "board-1", pageSize: 18, cursor: workCursorValue },
              [],
              authorization,
            );
            const workNextInitial = workNext[0];
            if (workNextInitial?.type !== "initial") {
              assert.fail("Work next initial required");
            }
            assert.equal(
              new Set(
                [...workInitial.page.items, ...workNextInitial.page.items].map((row) => row.id),
              ).size,
              36,
            );
            await rejected(
              workItemsContract.id,
              { boardId: "board-1", pageSize: 17, cursor: workCursorValue },
              [],
              authorization,
              "INVALID_CURSOR",
            );

            await t.test(
              `${profile}: Work Items keeps pages, cursors and enrichment on the requested board`,
              async () => {
                const identities = {
                  member: authorization,
                  reviewer: await token(1, {}, "reviewer-1"),
                  stale: await token(1, { scope_version: "v2" }),
                };
                await qualifyWorkBoards({
                  primary: workInitial.page,
                  intentCount,
                  run: (board, actor) =>
                    run(workItemsContract.id, board, workGroups, identities[actor]),
                  reject: (board, actor, code) =>
                    rejected(workItemsContract.id, board, workGroups, identities[actor], code),
                  enrich: (board, ids, actor) =>
                    enrich(workItemsContract.id, board, ids, ["activity"], identities[actor]),
                });
              },
            );

            // §14.6: an accessible product without its stats row fails the reviews group.
            const missingStatsId = ids[0];
            assert.ok(missingStatsId);
            const removed = await admin.query<{ rating: string | null; review_count: number }>({
              text: "DELETE FROM catalog.reviews WHERE tenant_id='tenant-1' AND id=$1 RETURNING rating::text AS rating,review_count",
              values: [missingStatsId],
            });
            assert.equal(removed.rowCount, 1);
            const saved = removed.rows[0];
            assert.ok(saved);
            const evidenceDirectory = process.env.PQE_EVIDENCE_DIR;
            if (evidenceDirectory) {
              await writeFile(
                join(evidenceDirectory, `${profile}-missing-review-stats-backup.json`),
                JSON.stringify({ profile, tenant: "tenant-1", id: missingStatsId, saved }) + "\n",
                { mode: 0o600, flag: "wx" },
              );
            }
            try {
              const missing = await run(
                catalogContract.id,
                input,
                ["reviews"],
                authorization,
                false,
                "partial",
              );
              const reviewsPatch = missing.find(
                (event) => event.type === "patch" && event.group === "reviews",
              );
              if (reviewsPatch?.type !== "patch") {
                assert.fail("Reviews patch required");
              }
              assert.equal(reviewsPatch.items.length, 18);
              for (const row of reviewsPatch.items) {
                assert.deepEqual(row.result, { status: "error", code: "INVALID_RESULT" });
              }
            } finally {
              assert.equal(
                (
                  await admin.query({
                    text: "INSERT INTO catalog.reviews(tenant_id,id,rating,review_count) VALUES('tenant-1',$1,$2::numeric,$3)",
                    values: [missingStatsId, saved.rating, saved.review_count],
                  })
                ).rowCount,
                1,
              );
            }

            revoked = `revoked-${randomUUID()}`;
            assert.equal(
              (
                await admin.query({
                  text: "UPDATE catalog.memberships SET scope_version=$1 WHERE tenant_id='tenant-1' AND principal_id='principal-1' AND scope_version='v1'",
                  values: [revoked],
                })
              ).rowCount,
              1,
            );
            const callsBefore = [...intents.values()].filter(
              (intent) => intent.kind === "group",
            ).length;
            const stale = enrich(catalogContract.id, input, ids, ["delivery"], authorization);
            try {
              await assert.rejects(stale.result, { code: "FORBIDDEN" });
            } finally {
              stale.transportClosed();
            }
            assert.equal((await stale.cleanupDone).disposition, "released");
            assert.equal(
              [...intents.values()].filter((intent) => intent.kind === "group").length,
              callsBefore,
            );
            // A fresh membership permits authorization but cannot continue the old scope's page.
            const rootsBeforeRenewal = intentCount("root");
            await rejected(
              catalogContract.id,
              { ...input, cursor },
              [],
              await token(1, { scope_version: revoked }),
              "INVALID_CURSOR",
            );
            assert.equal(intentCount("root"), rootsBeforeRenewal);
            assert.equal(
              (
                await admin.query({
                  text: "UPDATE catalog.memberships SET scope_version='v1' WHERE tenant_id='tenant-1' AND principal_id='principal-1' AND scope_version=$1",
                  values: [revoked],
                })
              ).rowCount,
              1,
            );
            revoked = undefined;
          }
        }
        // §20: the tenant predicates exclude rows that row-level security alone would return.
        // The reader sees tenant-2 through RLS; a tenant-1 predicate must still return nothing.
        const variants = new Map<string, SqlVariant>(
          [...catalogSqlVariants, ...workSqlVariants].map((variant) => [variant.id, variant]),
        );
        const productId = "00000000-0000-4000-8000-000000000001";
        const visible = (rows: readonly Record<string, unknown>[]) => rows.length > 0;
        const predicateCases: readonly {
          readonly variant: string;
          readonly parameters: (tenant: string) => readonly unknown[];
          readonly visible: (rows: readonly Record<string, unknown>[]) => boolean;
        }[] = [
          {
            variant: "catalog.authorize",
            parameters: (tenant) => ["principal-2", "v1", null, [productId], tenant],
            visible,
          },
          { variant: "catalog.newest", parameters: (tenant) => [5, null, null, tenant], visible },
          { variant: "catalog.price", parameters: (tenant) => [5, null, null, tenant], visible },
          {
            variant: "catalog.reviews",
            parameters: (tenant) => [[productId], tenant],
            visible: (rows) => rows.length === 1 && rows.every((row) => row.accessible === true),
          },
          {
            variant: "work.authorize",
            parameters: (tenant) => ["principal-2", "v1", "board-2", ["WK-000001"], tenant],
            visible,
          },
          {
            variant: "work.root",
            parameters: (tenant) => ["board-2", 5, null, null, tenant],
            visible,
          },
          ...["work.activity", "work.owners", "work.labels", "work.audit"].map((variant) => ({
            variant,
            parameters: (tenant: string) => [["WK-000001"], tenant],
            visible,
          })),
        ];
        assert.equal(predicateCases.length, variants.size);
        await admin.query("BEGIN READ ONLY");
        try {
          await admin.query("SET LOCAL ROLE pqe_pro_reader");
          await admin.query("SELECT set_config('pqe.tenant_id','tenant-2',true)");
          for (const entry of predicateCases) {
            const variant = variants.get(entry.variant);
            assert.ok(variant, entry.variant);
            for (const tenant of ["tenant-2", "tenant-1"]) {
              const result: QueryResult<Record<string, unknown>> = await admin.query({
                text: variant.text,
                values: [...entry.parameters(tenant)],
              });
              assert.equal(entry.visible(result.rows), tenant === "tenant-2", entry.variant);
            }
          }
        } finally {
          await admin.query("ROLLBACK");
        }

        assert.equal(engine.memory.used, 0);
        assert.equal(engine.owned, 0);
        assert.equal(physical.snapshot().debt, 0);
        assert.ok([...intents.values()].every((intent) => intent.report?.state === "settled"));
        process.stdout.write(
          JSON.stringify({
            profile,
            ...version,
            authorityScope: "component in-memory",
            requests: "four tenants; Catalog B/C/D and Work Items four groups",
            source: postgres.snapshot(),
            sourceIntents: intents.size,
            finalOwned: engine.owned,
            finalMemory: engine.memory.used,
          }) + "\n",
        );
      } finally {
        try {
          engine.drain();
          delivery.close();
          await postgres.close();

          if (revoked) {
            assert.equal(
              (
                await admin.query({
                  text: "UPDATE catalog.memberships SET scope_version='v1' WHERE tenant_id='tenant-1' AND principal_id='principal-1' AND scope_version=$1",
                  values: [revoked],
                })
              ).rowCount,
              1,
            );
          }

          if (adminConnected) {
            const cleanupDeadline = performance.now() + postgresConfiguration.cleanupMs;
            let remaining: unknown;
            let observations = 0;

            do {
              remaining = (
                await admin.query<Record<string, unknown>>({
                  text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=$1 OR application_name=$2",
                  values: [`pqe.pro.${generation}`, `pqe.probe.${generation}`],
                })
              ).rows[0]?.count;
              observations++;
            } while (remaining !== 0 && performance.now() < cleanupDeadline);

            assert.equal(remaining, 0, "Independent source absence is required within cleanupMs");
            assert.ok(performance.now() <= cleanupDeadline, "Source observation arrived too late");

            const directory = process.env.PQE_EVIDENCE_DIR;

            if (directory) {
              await writeFile(
                join(directory, `${profile}-domain-cleanup.json`),
                JSON.stringify({
                  profile,
                  generation,
                  cleanupMs: postgresConfiguration.cleanupMs,
                  observations,
                  originalBackendsRemaining: remaining,
                }) + "\n",
              );
            }
          }
        } finally {
          await admin.end();
        }
      }
    }
  } finally {
    await fixture.close();
  }
});
