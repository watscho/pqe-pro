import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { runtimeArtifacts } from "./runtime-artifacts.ts";
import { guardProfile } from "./profiles.mjs";
import { rawHttps } from "./http-client.ts";
import {
  failureDiagnosticPrefix,
  observeHttpFailures,
  requestPhases,
  type HttpFailure,
} from "./failure-diagnostic.ts";
import { workItemsContract } from "../../src/work-items/application/public-contract.ts";
import { catalogContract } from "../../src/catalog/application/public-contract.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { validateEnrichment } from "../../src/protocol/enrichment.ts";

const count = z.number().int().nonnegative();
const metricsSchema = z.object({
  features: z.strictObject({ optionalGroupsEnabled: z.boolean() }),
  resources: z.object({
    owned: count,
    preparations: count,
    executions: count,
    memoryBytes: count,
    quarantine: count,
    sources: z.array(z.object({ active: count, queued: count, debt: count })),
    physical: z.object({ active: count, debt: count }),
    postgres: z.object({
      active: count,
      cancelActive: count,
      debt: count,
      businessStatements: count,
      businessByKind: z.object({ authorization: count, root: count, group: count }),
      pool: z.object({ queued: count }),
    }),
    delivery: z.object({ active: count, debt: count, businessRequests: count }),
  }),
});
const workGroups = ["activity", "owners", "labels", "audit"] as const;
const catalogGroups = ["reviews", "delivery"] as const;
const workInput = { boardId: "board-1", pageSize: 18 };
const workEnvelope = {
  protocolVersion: 1,
  query: workItemsContract.id,
  input: workInput,
  defer: workGroups,
};
const catalogEnvelope = {
  protocolVersion: 1,
  query: catalogContract.id,
  input: { categoryId: "chairs", sort: "newest", pageSize: 18, deliveryContextId: "destination-1" },
  defer: catalogGroups,
};

function calls(value: z.infer<typeof metricsSchema>) {
  return {
    authorization: value.resources.postgres.businessByKind.authorization,
    root: value.resources.postgres.businessByKind.root,
    group: value.resources.postgres.businessByKind.group,
    postgres: value.resources.postgres.businessStatements,
    provider: value.resources.delivery.businessRequests,
  };
}
function assertCost(
  before: ReturnType<typeof calls>,
  after: ReturnType<typeof calls>,
  expected: ReturnType<typeof calls>,
): void {
  assert.deepEqual(
    {
      authorization: after.authorization - before.authorization,
      root: after.root - before.root,
      group: after.group - before.group,
      postgres: after.postgres - before.postgres,
      provider: after.provider - before.provider,
    },
    expected,
  );
}

await test(
  "trusted SIGUSR2 contains future optional grants while required and independent D authorization remain eligible",
  { timeout: 30000 },
  async (t) => {
    const artifacts = await runtimeArtifacts();
    const profile = await guardProfile("pg17");
    const fixture = await applicationFixture("pg17", {
      ...applicationCoreOptions,
      compiledControl: true,
    });
    const httpFailures: (HttpFailure & { readonly phase: string })[] = [];
    let phase = "startup";
    let failureMetrics: (() => Promise<unknown>) | undefined;
    const observed = observeHttpFailures((failure) => httpFailures.push({ phase, ...failure }));
    try {
      assert.equal(fixture.sourceServerId, profile.id);
      const worker = await fixture.launch();
      observed.watch(worker);
      failureMetrics = () =>
        fixture.call(
          worker.origin,
          "/metrics",
          undefined,
          `Bearer ${worker.metricsCredential}`,
          1000,
        );
      phase = "initial_quiet";
      assert.equal(worker.binding.artifactHash, artifacts.worker.artifactHash);
      const authorization = await fixture.token(1);
      const readMetrics = async () =>
        metricsSchema.parse(
          await fixture.call(
            worker.origin,
            "/metrics",
            undefined,
            `Bearer ${worker.metricsCredential}`,
            200,
          ),
        );
      async function quiet() {
        const deadline = performance.now() + 1500;
        while (performance.now() < deadline) {
          const snapshot = await readMetrics();
          const resource = snapshot.resources;
          if (
            resource.owned === 0 &&
            resource.preparations === 0 &&
            resource.executions === 0 &&
            resource.memoryBytes === 0 &&
            resource.quarantine === 0 &&
            resource.postgres.active === 0 &&
            resource.postgres.cancelActive === 0 &&
            resource.postgres.debt === 0 &&
            resource.postgres.pool.queued === 0 &&
            resource.delivery.active === 0 &&
            resource.delivery.debt === 0 &&
            resource.physical.active === 0 &&
            resource.physical.debt === 0 &&
            resource.sources.every(
              (source) => source.active === 0 && source.queued === 0 && source.debt === 0,
            )
          ) {
            const readiness = z
              .strictObject({ ready: z.literal(true) })
              .parse(await fixture.call(worker.origin, "/health/ready", undefined, "", 200));
            assert.equal(readiness.ready, true);
            return snapshot;
          }
          await setTimeout(5);
        }
        throw new Error("FEATURE_CONTAINMENT_CLEANUP_UNCONFIRMED");
      }
      const initial = await quiet();
      assert.equal(
        initial.features.optionalGroupsEnabled,
        true,
        "Omitted startup setting defaults to enabled",
      );
      phase = "baseline_work";
      const baselineWork = validatePublicSnapshot(
        workItemsContract,
        workGroups,
        await fixture.call(worker.origin, "/v1/query/json", workEnvelope, authorization),
      );
      assert.equal(baselineWork.completion?.status, "full");
      assert.equal(baselineWork.completion.summary.ready, 72);
      phase = "baseline_catalog";
      const baselineCatalog = validatePublicSnapshot(
        catalogContract,
        catalogGroups,
        await fixture.call(worker.origin, "/v1/query/json", catalogEnvelope, authorization),
      );
      assert.equal(baselineCatalog.completion?.status, "full");
      assert.equal(baselineCatalog.completion.summary.error, 0);
      assert.equal(baselineCatalog.completion.summary.skipped, 0);
      phase = "baseline_quiet";
      const enabled = await quiet();
      assertCost(calls(initial), calls(enabled), {
        authorization: 2,
        root: 2,
        group: 5,
        postgres: 9,
        provider: 1,
      });

      const stateSchema = z.object({
        operations: z.array(
          z.object({
            generation: z.uuid(),
            operation_id: z.string(),
            source_id: z.string(),
            phase: z.enum(["acquiring", "running", "debt", "settled"]),
          }),
        ),
        budgets: z.array(z.object({ server_id: z.uuid(), reserved: count })),
      });
      async function operations() {
        const values = stateSchema
          .parse(await fixture.store.snapshot())
          .operations.filter((operation) => operation.generation === worker.binding.generation);
        assert.equal(
          values.length,
          await fixture.operationCount(worker.binding.generation),
          "The bounded snapshot must cover every operation of this new generation",
        );
        assert.ok(values.every((operation) => operation.phase === "settled"));
        return values;
      }
      const enabledOperations = await operations();
      const optional = (values: Awaited<ReturnType<typeof operations>>) =>
        values.filter((operation) =>
          /:(?:activity|owners|labels|audit|reviews|delivery):[1-9][0-9]*$/u.test(
            operation.operation_id,
          ),
        );
      assert.equal(
        optional(enabledOperations).length,
        6,
        "Baseline must positively exercise both PostgreSQL groups and the HTTP provider",
      );

      const inspectSchema = z
        .array(
          z.object({
            Id: z.literal(worker.binding.containerId),
            Image: z.literal(artifacts.worker.image),
            RestartCount: z.literal(0),
            Config: z.object({
              Labels: z.record(z.string(), z.string()),
              Entrypoint: z.array(z.string()),
            }),
            State: z.object({
              Running: z.literal(true),
              Status: z.literal("running"),
              OOMKilled: z.literal(false),
              Pid: z.number().int().positive(),
              StartedAt: z.string().min(1),
            }),
          }),
        )
        .length(1);
      async function inspectTarget() {
        assert.equal(await fixture.fencer.runtimeId(), worker.binding.runtimeId);
        const raw: unknown = JSON.parse(
          (
            await execute("docker", ["inspect", worker.binding.containerId], {
              timeout: 2000,
              maxBuffer: 65536,
            })
          ).stdout,
        );
        const inspected = inspectSchema.parse(raw)[0];
        assert.ok(inspected);
        assert.equal(inspected.Config.Labels["org.pqe.project"], "progressive-query-engine");
        assert.equal(inspected.Config.Labels["org.pqe.role"], "pro-worker");
        assert.equal(inspected.Config.Labels["org.pqe.generation"], worker.binding.generation);
        assert.equal(inspected.Config.Labels["org.pqe.artifact"], worker.binding.artifactHash);
        assert.equal(inspected.Config.Entrypoint[0], "node");
        return inspected.State;
      }
      phase = "signal";
      const original = await inspectTarget();
      async function signal() {
        const current = await inspectTarget();
        assert.equal(current.Pid, original.Pid);
        assert.equal(current.StartedAt, original.StartedAt);
        await execute("docker", ["kill", "--signal", "SIGUSR2", worker.binding.containerId], {
          timeout: 2000,
          maxBuffer: 4096,
        });
      }
      await signal();
      let disabled = false;
      const acknowledgementDeadline = performance.now() + 1000;
      while (performance.now() < acknowledgementDeadline) {
        if (!(await readMetrics()).features.optionalGroupsEnabled) {
          disabled = true;
          break;
        }
        await setTimeout(5);
      }
      assert.equal(
        disabled,
        true,
        "A successful signal command is not application acknowledgement; private metrics must observe containment",
      );
      await signal();
      assert.equal((await quiet()).features.optionalGroupsEnabled, false);

      phase = "contained_work";
      const containedWork = validatePublicSnapshot(
        workItemsContract,
        workGroups,
        await fixture.call(worker.origin, "/v1/query/json", workEnvelope, authorization),
      );
      assert.equal(containedWork.initial?.page.items.length, 18);
      assert.equal(containedWork.completion?.status, "partial");
      assert.equal(containedWork.completion.summary.skipped, 72);
      assert.equal(containedWork.completion.summary.error, 0);
      assert.equal(containedWork.completion.summary.ready, 0);
      assert.ok(
        containedWork.patches
          .flatMap((patch) => patch.items)
          .every(
            (row) => row.result.status === "skipped" && row.result.reason === "feature_disabled",
          ),
      );
      phase = "contained_catalog";
      const containedCatalog = validatePublicSnapshot(
        catalogContract,
        catalogGroups,
        await fixture.call(worker.origin, "/v1/query/json", catalogEnvelope, authorization),
      );
      assert.equal(containedCatalog.initial?.page.items.length, 18);
      assert.equal(containedCatalog.completion?.status, "partial");
      assert.equal(containedCatalog.completion.summary.skipped, 36);
      assert.equal(containedCatalog.completion.summary.error, 0);
      assert.ok(
        containedCatalog.patches
          .flatMap((patch) => patch.items)
          .every(
            (row) => row.result.status === "skipped" && row.result.reason === "feature_disabled",
          ),
      );

      // D retains the first fetch's original client budget; both boundaries execute authorization.
      phase = "independent_root";
      const dStarted = performance.now();
      const root = validatePublicSnapshot(
        workItemsContract,
        [],
        await fixture.call(
          worker.origin,
          "/v1/query/json",
          { ...workEnvelope, defer: [] },
          authorization,
          1500,
        ),
      );
      assert.equal(root.completion?.status, "full");
      assert.equal(root.completion.summary.requestedCells, 0);
      const ids = root.initial?.page.items.map((item) => item.id);
      assert.equal(ids?.length, 18);
      assert.ok(ids);
      const remaining = 1500 - (performance.now() - dStarted);
      assert.ok(remaining > 0);
      phase = "independent_enrichment";
      const rawEnrichment = await fixture.call(
        worker.origin,
        "/v1/enrichment",
        { ...workEnvelope, ids },
        authorization,
        remaining,
      );
      const secondId = z.object({ requestId: z.uuid() }).parse(rawEnrichment).requestId;
      const enrichment = validateEnrichment(
        workItemsContract,
        rawEnrichment,
        workGroups,
        ids,
        secondId,
      );
      assert.notEqual(secondId, root.initial?.requestId);
      assert.equal(enrichment.status, "partial");
      assert.equal(enrichment.summary.skipped, 72);
      assert.equal(enrichment.summary.error, 0);
      assert.ok(
        enrichment.groups
          .flatMap((group) => group.items)
          .every(
            (row) => row.result.status === "skipped" && row.result.reason === "feature_disabled",
          ),
      );
      phase = "contained_quiet";
      const positive = await quiet();
      assertCost(calls(enabled), calls(positive), {
        authorization: 4,
        root: 3,
        group: 0,
        postgres: 7,
        provider: 0,
      });

      phase = "forbidden_enrichment";
      const forbidden = await rawHttps(worker.origin, "/v1/enrichment", fixture.ca, {
        body: JSON.stringify({ ...workEnvelope, ids }),
        headers: { authorization: await fixture.token(2) },
      });
      assert.equal(
        forbidden.status,
        403,
        "Containment must not bypass independent tenant/board authorization on D's second request",
      );
      z.object({ code: z.literal("FORBIDDEN") }).parse(forbidden.body);
      phase = "final_quiet";
      const final = await quiet();
      assertCost(calls(positive), calls(final), {
        authorization: 1,
        root: 0,
        group: 0,
        postgres: 1,
        provider: 0,
      });
      assert.equal(final.features.optionalGroupsEnabled, false);
      const disabledOperations = await operations();
      assert.equal(
        disabledOperations.length - enabledOperations.length,
        8,
        "Only required authorization/root operations may create intents after containment",
      );
      assert.deepEqual(
        optional(disabledOperations),
        optional(enabledOperations),
        "No new optional PostgreSQL or HTTP durable intent may be persisted",
      );
      const logs = await execute("docker", ["logs", worker.binding.containerId], {
        timeout: 2000,
        maxBuffer: 16384,
      });
      const notification = z.object({
        type: z.literal("pqe_optional_groups_disabled"),
        generation: z.literal(worker.binding.generation),
      });
      const disableRecords = logs.stdout
        .split("\n")
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line))
        .filter((line) => notification.safeParse(line).success);
      assert.equal(
        disableRecords.length,
        1,
        "Repeated accepted SIGUSR2 is one-way and emits one containment transition",
      );

      phase = "retirement";
      await fixture.retire(worker);
      const absent = await fixture.admin.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader' AND application_name=ANY($1::text[])",
        values: [
          [`pqe.pro.${worker.binding.generation}`, `pqe.probe.${worker.binding.generation}`],
        ],
      });
      assert.equal(z.object({ count: z.literal(0) }).parse(absent.rows[0]).count, 0);
      const retired = stateSchema.parse(await fixture.store.snapshot());
      const budget = retired.budgets.find((value) => value.server_id === fixture.sourceServerId);
      assert.ok(budget);
      assert.equal(budget.reserved, 0);
      process.stdout.write(
        JSON.stringify({
          scenario: "owned_optional_containment",
          productionImages: artifacts.production,
          defaultEnabled: true,
          signals: 2,
          containmentTransitions: 1,
          skippedCells: { work: 72, catalog: 36, enrichment: 72 },
          independentSecondAuthorization: "positive and foreign-board denied",
          newOptionalCalls: 0,
          newOptionalIntents: 0,
          requiredCallsAfterContainment: 8,
          finalSourceBackends: 0,
          finalGenerationBudget: 0,
        }) + "\n",
      );
    } catch (error) {
      // The forbidden enrichment is an expected 403; every other entry names an unexpected response.
      const metrics = await failureMetrics?.().catch(() => null);
      t.diagnostic(
        failureDiagnosticPrefix +
          JSON.stringify({
            phase,
            httpFailures: httpFailures.map(({ requestId, ...failure }) => ({
              ...failure,
              phases: requestPhases(metrics, requestId),
            })),
          }),
      );
      throw error;
    } finally {
      observed.stop();
      await fixture.close();
    }
  },
);
