import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { catalogContract } from "../../src/catalog/application/registered-query.ts";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { phaseRecordSchema } from "../../src/telemetry/phase.ts";
import { sourceTraceSchema, terminalRecordSchema } from "../../src/telemetry/bounded.ts";
void test("three admitted compiled workers share durable authority and source budgets, then drain and retire", async () => {
  const fixture = await applicationFixture("pg17", applicationCoreOptions);
  try {
    const workers = [await fixture.launch(), await fixture.launch(), await fixture.launch()];
    for (const [ordinal, worker] of workers.entries()) {
      const authorization = await fixture.token(ordinal + 1);
      const input = {
        protocolVersion: 1,
        query: catalogContract.id,
        input: {
          categoryId: "chairs",
          sort: "newest",
          pageSize: 18,
          deliveryContextId: `destination-${ordinal + 1}`,
        },
        defer: ["reviews", "delivery"],
      };
      const snapshot = validatePublicSnapshot(
        catalogContract,
        input.defer,
        await fixture.call(worker.origin, "/v1/query/json", input, authorization),
      );
      if (snapshot.completion?.status !== "full") {
        const diagnostics = z
          .object({
            telemetry: z.object({
              recentTerminals: z.array(terminalRecordSchema).max(32),
              recentSourceSpans: z.array(sourceTraceSchema).max(32),
              recentPhases: z.array(phaseRecordSchema).max(32),
            }),
          })
          .parse(
            await fixture.call(
              worker.origin,
              "/metrics",
              undefined,
              `Bearer ${worker.metricsCredential}`,
            ),
          );

        process.stdout.write(
          JSON.stringify({
            type: "application_incomplete_query",
            completion: snapshot.completion,
            groups: snapshot.patches.map(({ group, items }) => ({
              group,
              outcomes: items.map(({ result }) =>
                result.status === "ready" ? { status: result.status } : result,
              ),
            })),
            telemetry: diagnostics.telemetry,
          }) + "\n",
        );
      }

      assert.equal(snapshot.completion?.status, "full");
      assert.equal(snapshot.completion.summary.ready, 36);
      const work = validatePublicSnapshot(
        workItemsContract,
        ["activity", "owners", "labels", "audit"],
        await fixture.call(
          worker.origin,
          "/v1/query/json",
          {
            protocolVersion: 1,
            query: workItemsContract.id,
            input: { boardId: `board-${ordinal + 1}`, pageSize: 18 },
            defer: ["activity", "owners", "labels", "audit"],
          },
          authorization,
        ),
      );
      assert.equal(work.completion?.summary.ready, 72);
      const resources = z
        .object({
          resources: z.object({
            owned: z.literal(0),
            memoryBytes: z.literal(0),
            quarantine: z.literal(0),
            physical: z.object({ active: z.literal(0), debt: z.literal(0) }),
          }),
        })
        .parse(
          await fixture.call(
            worker.origin,
            "/metrics",
            undefined,
            `Bearer ${worker.metricsCredential}`,
          ),
        );
      assert.equal(resources.resources.owned, 0);
    }
    const before = z
      .object({
        budgets: z.array(
          z.object({ server_id: z.uuid(), reserved: z.number().int().nonnegative() }),
        ),
      })
      .parse(await fixture.store.snapshot());
    assert.equal(
      new Set(before.budgets.map((budget) => budget.server_id)).size,
      before.budgets.length,
      "Every physical server has exactly one budget row",
    );
    assert.equal(
      before.budgets.find((budget) => budget.server_id === fixture.sourceServerId)?.reserved,
      39,
    );
    assert.equal(
      before.budgets.find((budget) => budget.server_id === fixture.providerServerId)?.reserved,
      18,
    );
    assert.equal(
      before.budgets
        .filter(
          (budget) =>
            budget.server_id !== fixture.sourceServerId &&
            budget.server_id !== fixture.providerServerId,
        )
        .every((budget) => budget.reserved === 0),
      true,
      "Other physical profiles retain their budget records without active reservations",
    );
    for (const worker of workers) {
      await fixture.retire(worker);
    }
    const after = z
      .object({ budgets: z.array(z.object({ reserved: z.literal(0) })) })
      .parse(await fixture.store.snapshot());
    assert.ok(after.budgets.length >= 2);
  } finally {
    await fixture.close();
  }
});
