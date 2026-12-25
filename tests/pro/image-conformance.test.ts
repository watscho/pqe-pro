import {
  launchQualificationBrowser,
  closeQualificationBrowser,
} from "../../scripts/qualification/reference-browser.ts";
import { browserArtifactFor } from "../../scripts/qualification/reference-browser-contract.ts";
import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { Agent } from "node:https";
import { chromium, webkit, expect } from "@playwright/test";
import { z } from "zod";
import { applicationFixture } from "./application-fixture.ts";
import { proxyFixture } from "./proxy-fixture.ts";
import { connectionConfig } from "./profiles.mjs";
import { runtimeArtifacts, type RuntimeArtifact } from "./runtime-artifacts.ts";
import type { RuntimeBinding } from "../../src/execution/application/distributed-ports.ts";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { resourceIdentitySchema } from "../../src/execution/domain/control-contracts.ts";
import { commandHash } from "../../src/execution/infrastructure/coordination/command-hash.ts";
import { boundedHttps } from "../../src/execution/infrastructure/http/bounded-https.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { workerControllerStartupDiagnosticSchema } from "./worker-startup-evidence.ts";
import { metadataDispatchSnapshotSchema } from "../../src/execution/infrastructure/coordination/metadata-redispatch.ts";
import { providerTransactionSnapshotSchema } from "../../src/provider/infrastructure/transaction-observation.ts";
import { referenceMetricsSummarySchema } from "../../src/reference/infrastructure/metrics-summary.ts";
import { rawHttps } from "./http-client.ts";
import {
  imageFailureMetricsSchema,
  type ImageFailureMetrics,
} from "./image-conformance-evidence.ts";

const metricsSchema = z.object({
  resources: z.object({
    owned: z.number().int(),
    memoryBytes: z.number().int(),
    authorityMetadataDispatches: metadataDispatchSnapshotSchema,
    quarantine: z.number().int(),
    postgres: z.object({ businessByKind: z.record(z.string(), z.number().int()) }),
    delivery: z.object({ businessRequests: z.number().int() }),
    physical: z.object({ active: z.number().int(), debt: z.number().int() }),
  }),
});

async function inspectRuntime(binding: RuntimeBinding, artifact: RuntimeArtifact) {
  const inspected = z
    .array(
      z.object({
        Id: z.literal(binding.containerId),
        Image: z.literal(artifact.image),
        Config: z.object({ User: z.string(), Labels: z.record(z.string(), z.string()) }),
        HostConfig: z.object({ ReadonlyRootfs: z.literal(true) }),
        Mounts: z.array(
          z.object({
            Type: z.string(),
            Destination: z.string(),
            Source: z.string(),
            RW: z.boolean(),
          }),
        ),
      }),
    )
    .length(1)
    .parse(JSON.parse((await execute("docker", ["inspect", binding.containerId])).stdout))[0];
  assert.ok(inspected);
  assert.equal(binding.artifactHash, artifact.artifactHash);
  assert.equal(inspected.Config.Labels["org.pqe.project"], "progressive-query-engine");
  assert.equal(inspected.Config.Labels["org.pqe.generation"], binding.generation);
  assert.equal(inspected.Config.Labels["org.pqe.artifact"], artifact.artifactHash);
  assert.match(inspected.Config.User, /^[1-9][0-9]*:[0-9]+$/u);
  const mounts = inspected.Mounts.filter((mount) => mount.Type === "bind");
  assert.equal(
    mounts.length,
    1,
    "Production runtime code and dependencies come only from the image",
  );
  assert.equal(mounts[0]?.Destination, "/private");
  assert.equal(mounts[0]?.RW, false);
  assert.ok(mounts[0]?.Source.startsWith(resolve(".runtime") + "/"));
  return {
    binding,
    image: inspected.Image,
    user: inspected.Config.User,
    readOnlyRoot: inspected.HostConfig.ReadonlyRootfs,
    privateConfigurationMountOnly: true,
  };
}

for (const profile of ["pg17", "pg18"] as const) {
  void test(
    `${profile}: immutable production role images execute HTTPS browser B/C/D and retire with role-bound fencing proof`,
    { timeout: 120000 },
    async () => {
      const artifacts = await runtimeArtifacts();
      assert.equal(artifacts.production, true, "Select a built private image manifest explicitly");
      const fixture = await applicationFixture(profile, {
        compiledControl: true,
        controllerTransport: "owned_bridge",
        providerTransport: "owned_bridge",
      });
      const sourceObserver = new Client(await connectionConfig(profile, "pqe_pro_owner"));
      const controlObserver = new Client(await connectionConfig("control", "pqe_pro_owner"));
      const evidence: unknown[] = [];
      let proxy: Awaited<ReturnType<typeof proxyFixture>> | undefined;
      let locked = false;
      let sourceConnected = false;
      let controlConnected = false;
      const groups = ["activity", "owners", "labels", "audit"] as const;
      try {
        const providerEndpoint = new URL(fixture.workerProviderEndpoint);
        z.ipv4().parse(providerEndpoint.hostname);
        assert.equal(providerEndpoint.protocol, "https:");
        assert.equal(providerEndpoint.port, "4433");
        evidence.push({ workerProviderTransport: "owned_bridge", verifiedProviderTls: true });

        await sourceObserver.connect();
        sourceConnected = true;
        await controlObserver.connect();
        controlConnected = true;
        const workers = [await fixture.launch(), await fixture.launch(), await fixture.launch()];
        for (const worker of workers) {
          evidence.push(await inspectRuntime(worker.binding, artifacts.worker));
        }
        const controller = fixture.coordination.controllerBinding();
        assert.ok(controller);
        evidence.push(await inspectRuntime(controller, artifacts.control));
        evidence.push(await inspectRuntime(fixture.provider.binding, artifacts.provider));
        const worker = workers[0];
        assert.ok(worker);
        proxy = await proxyFixture(worker.origin, fixture.ca);
        const baseline = metricsSchema.parse(
          await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
        ).resources;
        for (const [name, browserType] of [
          ["chromium", chromium],
          ["webkit", webkit],
        ] as const) {
          let activeVariant: "B" | "C" | "D" | null = null;
          let activeDomain: "catalog" | "work" = "catalog";
          const browser = await launchQualificationBrowser(browserType);
          const context = await browser.newContext({
            ignoreHTTPSErrors: true,
            reducedMotion: "reduce",
          });
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("console", (message) => {
            if (message.type() === "error") {
              errors.push(message.text());
            }
          });
          try {
            await page.goto(proxy.origin);
            await page.locator("#authorization").fill(await fixture.token(1));
            await page.locator("#context-id").fill("destination-1");
            let ids: (string | null)[] | undefined;
            for (const variant of ["B", "C", "D"] as const) {
              activeVariant = variant;
              await page.locator("#variant").selectOption(variant);
              await page.locator("#run").click();
              await expect(page.locator("#status")).toHaveText("complete");
              await expect(page.locator("#rows tr")).toHaveCount(18);
              await expect(page.locator('[data-group="delivery"]').first()).toHaveText(
                JSON.stringify({ estimatedDays: 1, feeMinor: "450", currency: "GEL" }),
              );
              const currentIds = await Promise.all(
                (await page.locator("#rows tr").all()).map((row) =>
                  row.getAttribute("data-entity-id"),
                ),
              );
              if (ids) {
                assert.deepEqual(currentIds, ids);
              } else {
                ids = currentIds;
              }
            }

            await page.locator("#variant").selectOption("C");
            activeVariant = "C";
            activeDomain = "work";
            await page.locator("#domain").selectOption("work");
            await page.locator("#context-id").fill("board-1");
            await fixture.admin.query("BEGIN");
            locked = true;
            await fixture.admin.query("LOCK TABLE work_items.enrichment IN ACCESS EXCLUSIVE MODE");
            await page.locator("#run").click();
            await expect(page.locator("#rows tr")).toHaveCount(18);
            await expect(page.locator('[data-group="activity"]').first()).toHaveText("Loading…");
            await expect
              .poll(
                async () =>
                  (
                    await sourceObserver.query<Record<string, unknown>>({
                      text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND query LIKE '%work_items.enrichment%'",
                      values: [`pqe.pro.${worker.binding.generation}`],
                    })
                  ).rows[0]?.count,
                { timeout: 600, intervals: [2, 5, 10] },
              )
              .toBeGreaterThan(0);
            await fixture.admin.query("ROLLBACK");
            locked = false;
            await expect(page.locator("#status")).toHaveText("complete");
            for (const group of groups) {
              const cells = await page.locator(`[data-group="${group}"]`).allTextContents();
              assert.equal(cells.length, 18);
              for (const cell of cells) {
                const value: unknown = JSON.parse(cell);
                workItemsContract.groups[group].parse(value);
              }
            }
            await page.setViewportSize({ width: 390, height: 844 });
            const bounds = await page.locator("body").boundingBox();
            assert.ok(bounds && bounds.width <= 390);
            const directory = process.env.PQE_EVIDENCE_DIR;
            if (directory) {
              await page.screenshot({
                path: join(directory, `${profile}-${name}-image.png`),
                fullPage: true,
              });
            }
            assert.deepEqual(errors, []);
            evidence.push({
              profile,
              browser: name,
              browserVersion: browser.version(),
              artifact: browserArtifactFor(name, browser.version()),
              catalog: "B/C/D full with stable IDs",
              work: "four groups full; initial visible during independently observed SQL lock",
              consoleErrors: 0,
            });
          } catch (error) {
            const directory = process.env.PQE_EVIDENCE_DIR;

            if (directory) {
              try {
                const browserState = await page.evaluate(() => {
                  const button = document.getElementById("run");
                  const style = button ? getComputedStyle(button) : null;
                  const rectangle = button?.getBoundingClientRect();
                  const buttonState =
                    button && rectangle
                      ? {
                          connected: button.isConnected,
                          tagName: button.tagName,
                          disabled: button.hasAttribute("disabled"),
                          rectangle: {
                            x: rectangle.x,
                            y: rectangle.y,
                            width: rectangle.width,
                            height: rectangle.height,
                          },
                          display: style?.display,
                          visibility: style?.visibility,
                          animationName: style?.animationName,
                          transitionProperty: style?.transitionProperty,
                        }
                      : null;

                  return {
                    visibility: document.visibilityState,
                    readyState: document.readyState,
                    activeElementId: document.activeElement?.id ?? null,
                    button: buttonState,
                    status: document.getElementById("status")?.textContent?.slice(0, 128) ?? null,
                    animations: document.getAnimations().length,
                  };
                });

                await writeFile(
                  join(directory, `${profile}-${name}-browser-failure.json`),
                  JSON.stringify({ browserState, consoleErrorCount: errors.length }, null, 2) +
                    "\n",
                  { flag: "wx", mode: 0o600 },
                );
                await page.screenshot({
                  path: join(directory, `${profile}-${name}-browser-failure.png`),
                  fullPage: true,
                  timeout: 5000,
                });
              } catch {
                // Post-failure UI observation never replaces or retries the original action.
              }

              let snapshot: ImageFailureMetrics | null = null;

              try {
                snapshot = imageFailureMetricsSchema.parse(
                  await fixture.call(
                    worker.origin,
                    "/metrics",
                    undefined,
                    worker.metricsCredential,
                  ),
                );
              } catch {
                // Diagnostic collection cannot replace the original browser assertion failure.
              }

              try {
                await writeFile(
                  join(directory, `${profile}-image-failure.json`),
                  JSON.stringify(
                    {
                      profile,
                      browser: name,
                      browserVersion: browser.version(),
                      artifact: browserArtifactFor(name, browser.version()),
                      variant: activeVariant,
                      domain: activeDomain,
                      generation: worker.binding.generation,
                      capture: snapshot === null ? "unavailable" : "captured",
                      snapshot,
                    },
                    null,
                    2,
                  ) + "\n",
                  { flag: "wx", mode: 0o600 },
                );
              } catch {
                process.stderr.write("IMAGE_FAILURE_EVIDENCE_WRITE_FAILED\n");
              }
            }

            throw error;
          } finally {
            if (locked) {
              await fixture.admin.query("ROLLBACK");
              locked = false;
            }
            await context.close();
            await closeQualificationBrowser(browser);
          }
        }
        const measured = metricsSchema.parse(
          await fixture.call(worker.origin, "/metrics", undefined, worker.metricsCredential),
        ).resources;
        for (const [kind, calls] of [
          ["authorization", 10],
          ["root", 8],
          ["group", 14],
        ] as const) {
          assert.equal(
            (measured.postgres.businessByKind[kind] ?? 0) -
              (baseline.postgres.businessByKind[kind] ?? 0),
            calls,
          );
        }
        assert.equal(measured.delivery.businessRequests - baseline.delivery.businessRequests, 6);
        assert.equal(measured.owned, 0);
        assert.equal(measured.memoryBytes, 0);
        assert.equal(measured.quarantine, 0);
        assert.equal(measured.physical.active, 0);
        assert.equal(measured.physical.debt, 0);
        assert.equal(measured.authorityMetadataDispatches.policy, "once_after_not_started");
        assert.ok(
          measured.authorityMetadataDispatches.controlAttempts >
            baseline.authorityMetadataDispatches.controlAttempts,
        );
        assert.ok(
          measured.authorityMetadataDispatches.redispatchAttempts <=
            measured.authorityMetadataDispatches.controlAttempts,
        );
        evidence.push({ authorityMetadataDispatches: measured.authorityMetadataDispatches });

        const unauthorizedSummary = await rawHttps(worker.origin, "/metrics/summary", fixture.ca);
        assert.equal(unauthorizedSummary.status, 401);
        for (const current of workers) {
          const summary = referenceMetricsSummarySchema.parse(
            await fixture.call(
              current.origin,
              "/metrics/summary",
              undefined,
              current.metricsCredential,
            ),
          );
          assert.equal(summary.view, "summary");
          assert.equal(summary.resources.owned, 0);
          assert.equal(summary.resources.quarantine, 0);
          assert.equal(summary.resources.physical.debt, 0);
          assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 65536);
          assert.equal("preparationDiagnostics" in summary.telemetry, false);
          assert.equal("authorityIntentTimings" in summary.resources, false);
        }
        evidence.push({ authenticatedMetricsSummary: true, maximumSummaryBytes: 65536 });

        const controlMetrics = fixture.coordination.metrics();
        assert.ok(controlMetrics);
        const diagnosticsAgent = new Agent({ keepAlive: false, maxSockets: 1, maxTotalSockets: 1 });

        try {
          const providerMetrics = fixture.provider.metrics;
          assert.ok(providerMetrics);
          const providerDiagnostic = z
            .object({ store: z.object({ transactions: providerTransactionSnapshotSchema }) })
            .parse(
              await boundedHttps({
                url: new URL("/diagnostics", providerMetrics.origin),
                ca: providerMetrics.ca,
                token: providerMetrics.credential,
                method: "GET",
                maxBytes: 65536,
                signal: new AbortController().signal,
                deadline: systemClock.now() + 1500,
                clock: systemClock,
                agent: diagnosticsAgent,
              }),
            );
          const transactions = providerDiagnostic.store.transactions;
          assert.equal(transactions.active.length, 0);
          assert.equal(transactions.unavailable, 0);
          assert.equal(transactions.firstOverrun, null);
          assert.ok(transactions.recent.some((record) => record.kind === "finish"));
          assert.ok(transactions.recent.every((record) => record.outcome === "committed"));
          evidence.push({ providerTransactions: transactions });

          const controlDiagnostic = workerControllerStartupDiagnosticSchema.parse(
            await boundedHttps({
              url: new URL("/diagnostics", controlMetrics.origin),
              ca: controlMetrics.ca,
              token: controlMetrics.credential,
              method: "GET",
              maxBytes: 16384,
              signal: new AbortController().signal,
              deadline: systemClock.now() + 1000,
              clock: systemClock,
              agent: diagnosticsAgent,
            }),
          );
          const writes = controlDiagnostic.store.writes;
          assert.ok(writes);
          assert.equal(writes.owned, 0);
          const preparation = writes.preparation;
          assert.ok(preparation);
          assert.ok(preparation.observed > 0);
          assert.equal(preparation.unobserved, 0);
          evidence.push({ controlWritePreparation: preparation });
        } finally {
          diagnosticsAgent.destroy();
        }

        const businessOperations = z
          .array(
            z.strictObject({
              operationId: z.string().min(1).max(256),
              resourceIdentity: resourceIdentitySchema,
              phase: z.literal("settled"),
            }),
          )
          .max(64)
          .parse(
            (
              await controlObserver.query<Record<string, unknown>>({
                text: `SELECT operation_id AS "operationId",resource_identity AS "resourceIdentity",phase
                  FROM pqe_control.operations WHERE generation=$1::uuid AND source_id=$2
                  AND split_part(operation_id,':',2)=ANY($3::text[])
                  ORDER BY operation_id LIMIT 65`,
                values: [
                  worker.binding.generation,
                  "data",
                  ["authorization", "root", "reviews", ...groups],
                ],
              })
            ).rows,
          );
        assert.equal(businessOperations.length, 32);

        const committedOutcomes = z
          .array(z.strictObject({ commandHash: z.string().regex(/^[a-f0-9]{64}$/u) }))
          .max(256)
          .parse(
            (
              await controlObserver.query<Record<string, unknown>>({
                text: `SELECT command_hash AS "commandHash" FROM pqe_control.outcomes
                  WHERE scope_generation=$1::uuid LIMIT 257`,
                values: [worker.binding.generation],
              })
            ).rows,
          );

        for (const operation of businessOperations) {
          const receipt = {
            generation: worker.binding.generation,
            operationId: operation.operationId,
            sourceId: "data",
          };

          const registeredHash = commandHash("begin_registered", {
            ...receipt,
            identity: operation.resourceIdentity,
          });

          const acquiredHash = commandHash("acquired", {
            receipt,
            identity: operation.resourceIdentity,
          });

          assert.equal(
            committedOutcomes.filter((outcome) => outcome.commandHash === registeredHash).length,
            1,
            "Every warmed PostgreSQL business operation uses the production registered path",
          );
          assert.equal(
            committedOutcomes.filter((outcome) => outcome.commandHash === acquiredHash).length,
            0,
            "Registered borrowing emits no separate acquisition command",
          );
        }

        evidence.push({
          productionRegisteredBorrowing: {
            businessOperations: businessOperations.length,
            committedRegisteredBegins: businessOperations.length,
            separateAcquisitionOutcomes: 0,
          },
        });

        for (const [index, actor] of workers.entries()) {
          const value = await fixture.call(
            actor.origin,
            "/v1/query/json",
            {
              protocolVersion: 1,
              query: workItemsContract.id,
              input: { boardId: `board-${index + 1}`, pageSize: 18 },
              defer: groups,
            },
            await fixture.token(index + 1),
          );
          assert.equal(
            validatePublicSnapshot(workItemsContract, groups, value).completion?.summary.ready,
            72,
          );
        }
        await proxy.close();
        proxy = undefined;
        const receipts = [];
        for (const actor of workers) {
          const receipt = await fixture.retire(actor);
          assert.equal(await fixture.fencer.verify(receipt), true);
          receipts.push(receipt);
        }
        const providerReceipt = await fixture.retireProvider();
        const controlReceipt = await fixture.coordination.fenceController();
        assert.equal(await fixture.fencer.verify(providerReceipt), true);
        assert.equal(await fixture.fencer.verify(controlReceipt), true);
        assert.equal(
          await fixture.fencer.verify({
            ...providerReceipt,
            artifactHash: artifacts.worker.artifactHash,
          }),
          false,
        );
        receipts.push(providerReceipt, controlReceipt);
        evidence.push({
          packageSha256: artifacts.packageSha256,
          receipts,
          productionRoleImagesBoundToReceipts: true,
        });
      } finally {
        try {
          try {
            if (locked) {
              await fixture.admin.query("ROLLBACK");
            }
            await proxy?.close();
          } finally {
            await fixture.close();
          }
        } finally {
          try {
            if (sourceConnected && controlConnected) {
              const sourceRemaining = (
                await sourceObserver.query<Record<string, unknown>>(
                  "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name LIKE 'pqe.pro.%' OR application_name LIKE 'pqe.probe.%'",
                )
              ).rows[0]?.count;
              const controlRemaining = (
                await controlObserver.query<Record<string, unknown>>(
                  "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE usename IN ('pqe_control_writer_1','pqe_control_writer_2','pqe_control_writer_3','pqe_provider_writer_1','pqe_provider_writer_2')",
                )
              ).rows[0]?.count;
              assert.equal(sourceRemaining, 0);
              assert.equal(controlRemaining, 0);
              evidence.push({
                finalSourceBackends: sourceRemaining,
                finalControlProviderBackends: controlRemaining,
              });
            }
          } finally {
            const closed = await Promise.allSettled([sourceObserver.end(), controlObserver.end()]);
            assert.ok(closed.every((result) => result.status === "fulfilled"));
          }
        }
      }
      const directory = process.env.PQE_EVIDENCE_DIR;
      if (directory) {
        await writeFile(
          join(directory, `${profile}-image-conformance.json`),
          JSON.stringify(evidence, null, 2) + "\n",
        );
      }
    },
  );
}
