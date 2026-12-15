import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";

const stateSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number().int() })),
  operations: z.array(
    z.object({ generation: z.string(), source_id: z.string(), phase: z.string() }),
  ),
});
void test("compiled startup failures close local resources but retain generation allocation until trusted retirement", async () => {
  const fixture = await applicationFixture("pg17", applicationCoreOptions);
  const evidence: unknown[] = [];
  const reservation = (raw: unknown) =>
    stateSchema.parse(raw).budgets.find((budget) => budget.server_id === fixture.sourceServerId)
      ?.reserved;
  try {
    assert.equal(reservation(await fixture.store.snapshot()), 0);
    for (const fault of ["cursor", "http_contract", "listener_bind"] as const) {
      const worker = await fixture.launch({ drainMs: 1500, hardCutoffMs: 5000 }, fault);
      assert.equal(worker.startupExit, 2);
      const before = await fixture.store.snapshot();
      assert.equal(
        reservation(before),
        13,
        "A clean local startup exit cannot release durable fleet capacity",
      );
      const operations = stateSchema
        .parse(before)
        .operations.filter((operation) => operation.generation === worker.binding.generation);

      const expectedPostgresStartupIntents = fault === "cursor" ? 0 : 7;
      const expectedHttpStartupIntents = fault === "cursor" ? 0 : 1;

      assert.equal(
        await fixture.operationCount(worker.binding.generation),
        expectedPostgresStartupIntents + expectedHttpStartupIntents,
      );
      assert.equal(
        operations.filter((operation) => operation.source_id === "data.startup").length,
        expectedPostgresStartupIntents,
        "Each of six business connections and the independent probe owns one startup intent",
      );
      assert.equal(
        operations.filter((operation) => operation.source_id === "delivery.startup").length,
        expectedHttpStartupIntents,
        "Provider conformance owns one separate startup intent",
      );
      assert.ok(
        operations.every(
          (operation) => operation.phase === "settled" && operation.source_id.endsWith(".startup"),
        ),
      );
      const remaining = (
        await fixture.admin.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=$1 OR application_name=$2",
          values: [
            `pqe.pro.${worker.binding.generation}`,
            `pqe.probe.${worker.binding.generation}`,
          ],
        })
      ).rows[0]?.count;
      assert.equal(
        remaining,
        0,
        "Independent source observation must confirm no original startup session survives",
      );
      await fixture.retire(worker, false);
      assert.equal(reservation(await fixture.store.snapshot()), 0);
      evidence.push({
        fault,
        generation: worker.binding.generation,
        startupExit: worker.startupExit,
        reservationBeforeOwnerProof: 13,
        settledStartupIntents: operations.length,
        businessDispatches: 0,
        originalSourceBackendsAfterExit: remaining,
        reservationAfterTrustedRetirement: 0,
      });
    }
    const directory = process.env.PQE_EVIDENCE_DIR;
    if (directory) {
      await writeFile(
        join(directory, "startup-failures.json"),
        JSON.stringify(evidence, null, 2) + "\n",
      );
    }
  } finally {
    await fixture.close();
  }
});
