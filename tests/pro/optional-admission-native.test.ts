import assert from "node:assert/strict";
import test from "node:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { catalogContract } from "../../src/catalog/application/public-contract.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";

const count = z.number().int().nonnegative();
const metricsSchema = z.object({
  resources: z.object({
    owned: count,
    preparations: count,
    executions: count,
    memoryBytes: count,
    quarantine: count,
    physical: z.object({ active: count, debt: count }),
    delivery: z.object({ active: count, debt: count, businessRequests: count }),
    sources: z.array(z.object({ id: z.string(), active: count, queued: count, debt: count })),
  }),
});
const groups = ["delivery"];
const envelope = {
  protocolVersion: 1,
  query: catalogContract.id,
  input: { categoryId: "chairs", sort: "newest", pageSize: 18, deliveryContextId: "destination-1" },
  defer: groups,
};

void test(
  "compiled reference refuses a seventh optional delivery before dispatch while six physical operations remain held",
  { timeout: 30000 },
  async () => {
    const fixture = await applicationFixture("pg17", {
      ...applicationCoreOptions,
      deliveryBarrier: true,
    });
    let accepted: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
    let released = false;

    async function release() {
      if (released) {
        return;
      }

      await writeFile(join(fixture.provider.signals, "release"), "release\n", {
        flag: "wx",
        mode: 0o600,
      });
      released = true;
    }

    try {
      const worker = await fixture.launch();
      const authorization = await fixture.token(1);
      const readMetrics = async () =>
        metricsSchema.parse(
          await fixture.call(
            worker.origin,
            "/metrics",
            undefined,
            `Bearer ${worker.metricsCredential}`,
          ),
        );
      const request = () => fixture.call(worker.origin, "/v1/query/json", envelope, authorization);
      accepted = Promise.allSettled(Array.from({ length: 6 }, request));
      const barrierDeadline = performance.now() + 800;
      let entered = 0;

      while (performance.now() < barrierDeadline) {
        entered = (await readdir(fixture.provider.signals)).filter((name) =>
          name.startsWith("entered-"),
        ).length;
        if (entered === 6) {
          break;
        }

        await setTimeout(5);
      }

      assert.equal(entered, 6, "All six real provider operations must reach the private barrier");
      const rejected = validatePublicSnapshot(catalogContract, groups, await request());
      const held = await readMetrics();
      await release();

      assert.equal(rejected.initial?.page.items.length, 18);
      assert.equal(rejected.completion?.status, "partial");
      assert.equal(rejected.completion.summary.error, 0);
      assert.equal(rejected.completion.summary.skipped, 18);
      assert.equal(rejected.patches.length, 1);
      assert.equal(rejected.patches[0]?.group, "delivery");
      assert.ok(
        rejected.patches[0]?.items.every(
          ({ result }) => result.status === "skipped" && result.reason === "overloaded",
        ),
      );
      assert.equal(held.resources.delivery.businessRequests, 6);
      assert.equal(held.resources.delivery.active, 6);
      assert.deepEqual(
        held.resources.sources.find((source) => source.id === "delivery"),
        {
          id: "delivery",
          active: 6,
          queued: 0,
          debt: 0,
        },
      );

      for (const outcome of await accepted) {
        if (outcome.status !== "fulfilled") {
          throw new Error("ACCEPTED_DELIVERY_REQUEST_FAILED", { cause: outcome.reason });
        }

        const completed = validatePublicSnapshot(catalogContract, groups, outcome.value);
        assert.equal(completed.completion?.status, "full");
        assert.equal(completed.completion.summary.ready, 18);
      }

      const quietDeadline = performance.now() + 1500;
      let quiet = false;

      while (performance.now() < quietDeadline) {
        const { resources } = await readMetrics();
        assert.equal(resources.delivery.businessRequests, 6);
        quiet =
          resources.owned === 0 &&
          resources.preparations === 0 &&
          resources.executions === 0 &&
          resources.memoryBytes === 0 &&
          resources.quarantine === 0 &&
          resources.physical.active === 0 &&
          resources.physical.debt === 0 &&
          resources.delivery.active === 0 &&
          resources.delivery.debt === 0 &&
          resources.sources.every(
            (source) => source.active === 0 && source.queued === 0 && source.debt === 0,
          );

        if (quiet) {
          break;
        }

        await setTimeout(5);
      }

      assert.equal(quiet, true, "Every accepted physical operation must settle without debt");
      assert.equal(
        (await readdir(fixture.provider.signals)).filter((name) => name.startsWith("entered-"))
          .length,
        6,
      );
      await fixture.retire(worker);
    } finally {
      try {
        await release();
        await accepted;
      } finally {
        await fixture.close();
      }
    }
  },
);
