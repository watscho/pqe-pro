import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { HttpSource } from "../../src/execution/infrastructure/http/source.ts";
import { catalogDeliveryCodec } from "../../src/catalog/infrastructure/delivery-codec.ts";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import { callContext } from "../../src/execution/application/task-boundary.ts";
import { providerFixture } from "./provider-fixture.ts";
void test("durable cooperative provider: cancel tombstone, no replay, SIGKILL recovery and explicit debt", async () => {
  const fixture = await providerFixture({
    blockProductId: "00000000-0000-4000-8000-000000000001",
    destinations: [
      ["component-destination", { version: "v1", days: 2, feeMinor: "450", currency: "GEL" }],
    ],
  });
  const { launch, admin, providerId, ca, credential, digest } = fixture;
  const clientGeneration = randomUUID();
  try {
    const first = await launch();
    const tombstone = createHash("sha256").update(`${clientGeneration}:tombstone`).digest("hex");
    await first.call(`/v1/operations/${tombstone}/cancel`, {
      operationId: tombstone,
      generation: clientGeneration,
    });
    const cancelled = await first.call(`/v1/operations/${tombstone}`, {
      operationId: tombstone,
      generation: clientGeneration,
      expiresAt: Date.now() + 1000,
      input: {
        product_ids: ["sku-1"],
        destination_token: "component-destination",
        context_version: "v1",
      },
    });
    assert.equal(z.object({ outcome: z.string() }).parse(cancelled).outcome, "cancelled");
    const operationId = createHash("sha256").update(`${clientGeneration}:operation`).digest("hex");
    const input = {
      product_ids: ["sku-1"],
      destination_token: "component-destination",
      context_version: "v1",
    };
    const dispatch = {
      operationId,
      generation: clientGeneration,
      expiresAt: Date.now() + 1500,
      input,
    };
    const result = await first.call(`/v1/operations/${operationId}`, dispatch);
    assert.equal(z.object({ outcome: z.string() }).parse(result).outcome, "ready");
    assert.deepEqual(
      await first.call(`/v1/operations/${operationId}`, {
        ...dispatch,
        expiresAt: Date.now() + 1500,
      }),
      result,
    );
    await assert.rejects(
      first.call(`/v1/operations/${operationId}`, {
        ...dispatch,
        input: { ...input, product_ids: ["different"] },
      }),
    );
    const source = new HttpSource(
      {
        id: "delivery",
        generation: clientGeneration,
        endpoint: first.origin,
        ca,
        token: credential,
        capacity: 2,
        rootReserve: 0,
        maxQueuedTasks: 2,
        maxDurationMs: 1500,
        maxBodyBytes: 65536,
        capacityScope: "local_and_remote",
        providerId,
        conformanceDigest: digest,
        remoteDurationMs: 1000,
        guardMs: 100,
      },
      systemClock,
      catalogDeliveryCodec,
    );
    await source.verify();
    const context = {
      ...callContext({
        requestId: "restart",
        operationId: "restart",
        tenantId: "tenant-1",
        kind: "group",
        signal: new AbortController().signal,
        deadlineAtMs: systemClock.now() + 1500,
        clock: systemClock,
      }),
      async acquired() {
        /* Native provider component ownership is checked independently below. */
      },
    };
    const pending = source.start(
      {
        ids: ["00000000-0000-4000-8000-000000000001"],
        destinationToken: "component-destination",
        contextVersion: "v1",
      },
      context,
    );
    const rejected = assert.rejects(pending.result);
    let active = 0;
    for (let attempt = 0; attempt < 60; attempt++) {
      active = z.number().parse(
        (
          await admin.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pqe_control.provider_operations WHERE provider_id=$1 AND state='running'",
            values: [providerId],
          })
        ).rows[0]?.count,
      );
      if (active === 1) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(active, 1);
    let entered = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      entered =
        (await readFile(join(first.signals, "entered"), "utf8").catch(() => "")) === "entered\n";
      if (entered) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(entered, true, "Business computation must reach the owned barrier before SIGKILL");
    const proof = await fixture.fence(first.binding);
    await rejected;
    assert.deepEqual(await pending.settled, {
      state: "debt",
      unknownRemoteOutcomes: 1,
      resourceIdentity: {
        providerId,
        operationId: createHash("sha256")
          .update(JSON.stringify([clientGeneration, context.operationId]))
          .digest("hex"),
        generation: clientGeneration,
        capacityScope: "local_and_remote",
      },
    });
    assert.equal(source.healthy(), false);
    const durable = z.number().parse(
      (
        await admin.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pqe_control.provider_operations WHERE provider_id=$1 AND state<>'settled'",
          values: [providerId],
        })
      ).rows[0]?.count,
    );
    assert.equal(durable, 1);
    const next = await launch(proof);
    const remaining = z.number().parse(
      (
        await admin.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pqe_control.provider_operations WHERE provider_id=$1 AND state<>'settled'",
          values: [providerId],
        })
      ).rows[0]?.count,
    );
    assert.equal(remaining, 0);
    await fixture.stop(next.binding);
    await fixture.fence(next.binding);
  } finally {
    await fixture.close();
  }
});
