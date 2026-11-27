import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { HttpSource } from "../../src/execution/infrastructure/http/source.ts";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import { callContext } from "../../src/execution/application/task-boundary.ts";
import { catalogDeliveryCodec } from "../../src/catalog/infrastructure/delivery-codec.ts";
import { providerFixture } from "./provider-fixture.ts";
import { attemptFixtureReleases } from "./fixture-startup.ts";

async function waitForSignal(directory: string, name: string, expected: string): Promise<void> {
  const deadline = systemClock.now() + 2000;
  while (systemClock.now() < deadline) {
    if ((await readFile(join(directory, name), "utf8").catch(() => "")) === expected) {
      return;
    }
    await pause(5);
  }

  throw new Error("PROVIDER_CANCELLATION_SIGNAL_NOT_OBSERVED");
}

void test("provider cancellation joins durable finish while the unchanged HTTP cancel cutoff proceeds to independent status", async () => {
  const productId = "00000000-0000-4000-8000-000000000001";
  const fixture = await providerFixture({
    blockProductId: productId,
    cancellationBarrier: true,
    destinations: [
      ["cancel-destination", { version: "v1", days: 2, feeMinor: "450", currency: "GEL" }],
    ],
  });
  let launched: Awaited<ReturnType<typeof fixture.launch>> | undefined;
  let source: HttpSource | undefined;
  const owned: Promise<unknown>[] = [];
  const failures: unknown[] = [];

  try {
    launched = await fixture.launch();
    const generation = randomUUID();
    const requestId = "cancel-transport-cutoff";
    source = new HttpSource(
      {
        id: "delivery",
        generation,
        endpoint: launched.origin,
        ca: fixture.ca,
        token: fixture.credential,
        capacity: 2,
        rootReserve: 0,
        maxQueuedTasks: 2,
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
    await source.verify();
    const abort = new AbortController();
    const context = {
      ...callContext({
        requestId,
        operationId: requestId,
        tenantId: "tenant-1",
        kind: "group",
        signal: abort.signal,
        deadlineAtMs: systemClock.now() + 1500,
        clock: systemClock,
      }),
      async acquired() {
        return;
      },
    };
    const pending = source.start(
      {
        ids: [productId],
        destinationToken: "cancel-destination",
        contextVersion: "v1",
      },
      context,
    );
    owned.push(pending.result, pending.settled);
    const rejected = assert.rejects(pending.result);
    let settled = false;
    void pending.settled.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitForSignal(launched.signals, "entered", "entered\n");
    abort.abort(new Error("QUALIFICATION_EXPLICIT_CANCEL"));
    await waitForSignal(launched.signals, "cancel-observed", "observed\n");
    await waitForSignal(launched.signals, "status-observed", "observed\n");
    assert.equal(settled, false);

    const operationId = createHash("sha256")
      .update(JSON.stringify([generation, requestId]))
      .digest("hex");
    const ownerGeneration = launched.binding.generation;
    const readOperation = async () =>
      z
        .strictObject({
          generation: z.literal(generation),
          owner_generation: z.literal(ownerGeneration),
          state: z.enum(["running", "unknown", "settled"]),
          outcome: z.enum(["ready", "cancelled", "rejected"]).nullable(),
          revision: z.number().int().positive(),
        })
        .parse(
          (
            await fixture.admin.query<Record<string, unknown>>({
              text: "SELECT generation::text,owner_generation::text,state,outcome,revision::integer FROM pqe_control.provider_operations WHERE provider_id=$1 AND operation_id=$2",
              values: [fixture.providerId, operationId],
            })
          ).rows[0],
        );
    const running = await readOperation();
    assert.equal(running.state, "running");
    assert.equal(running.outcome, null);
    assert.equal(running.revision, 1);

    await writeFile(join(launched.signals, "release"), "release\n", { flag: "wx", mode: 0o600 });
    await rejected;
    const settlement = await pending.settled;
    assert.equal(settlement.state, "settled");
    assert.equal(settlement.unknownRemoteOutcomes, 0);
    const terminal = await readOperation();
    assert.equal(terminal.state, "settled");
    assert.equal(terminal.outcome, "cancelled");
    assert.equal(terminal.revision, 2);
    assert.deepEqual(source.snapshot(), {
      active: 0,
      businessRequests: 1,
      debt: 0,
      verified: true,
      capacityScope: "local_and_remote",
    });
  } catch (error) {
    failures.push(error);
  }

  const cleanup = await attemptFixtureReleases([
    {
      stage: "source_probe_close",
      async release() {
        if (launched) {
          await writeFile(join(launched.signals, "release"), "release\n", { mode: 0o600 });
        }
        await Promise.allSettled(owned);
      },
    },
    { stage: "source_probe_close", release: () => source?.close() },
    { stage: "provider_close", release: () => fixture.close() },
  ]);
  failures.push(...cleanup.map((entry) => entry.error));
  if (failures.length) {
    throw new AggregateError(failures, "PROVIDER_CANCELLATION_CONFORMANCE_FAILED");
  }
});
