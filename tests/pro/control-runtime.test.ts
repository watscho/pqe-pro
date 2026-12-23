import {
  executeQualificationFile as execute,
  qualificationFencerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { PostgresCoordinationStore } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresSettlementProbe } from "../../src/execution/infrastructure/coordination/postgres-settlement.ts";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { FileFencingJournal } from "../../src/execution/infrastructure/coordination/fencing-journal.ts";
import { AuthorityClient } from "../../src/execution/infrastructure/coordination/client.ts";
import { callContext } from "../../src/execution/application/task-boundary.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { compiledArtifactHash, referenceNodeImage } from "./artifact-fixture.ts";
import { controlConfig, sourceConfig } from "./config.ts";
import { guardProfile } from "./profiles.mjs";
import { controlFixture } from "./control-fixture.ts";

const snapshotSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number() })),
  operations: z.array(
    z.object({ generation: z.string(), operation_id: z.string(), phase: z.string() }),
  ),
});

void test(
  "compiled coordinator SIGKILL preserves allocation and unidentified intent; successor fences stale epochs",
  { timeout: 30000 },
  async () => {
    const source = await sourceConfig("pg17");
    const profile = await guardProfile("control");
    const artifactHash = await compiledArtifactHash();
    const key = await readFile(join(profile.directory, "fencer-key"));
    const fencer = new DockerRuntimeFencer(
      key,
      new Map([[artifactHash, referenceNodeImage]]),
      new FileFencingJournal(join(profile.directory, "fencing"), key),
      qualificationFencerTarget(),
    );
    const probe = new PostgresSettlementProbe([source]);
    const store = new PostgresCoordinationStore(await controlConfig(3), fencer, probe);
    const controllers = await controlFixture(artifactHash, fencer, {
      servers: [source.serverId],
    });
    let client: AuthorityClient | undefined;
    let idle:
      | { generation: string; runtimeId: string; containerId: string; artifactHash: string }
      | undefined;
    let idleStarted = false;
    let idleFenced = false;
    const failures: unknown[] = [];
    try {
      await store.verify();
      const first = await controllers.launch(1);
      await store.configureBudget(first.token, randomUUID(), {
        serverId: source.serverId,
        maxUnits: 64,
        operationsReserve: 8,
        controllerUnits: 3,
        generationUnits: 13,
      });
      const generation = randomUUID();
      const credential = randomBytes(32).toString("hex");
      const containerId = (
        await execute("docker", [
          "create",
          "--label",
          "org.pqe.project=progressive-query-engine",
          "--label",
          "org.pqe.role=pro-worker",
          "--label",
          `org.pqe.generation=${generation}`,
          "--label",
          `org.pqe.artifact=${artifactHash}`,
          "--restart",
          "no",
          "--network",
          "none",
          "--memory",
          "64m",
          "--cpus",
          "0.1",
          referenceNodeImage,
          "node",
          "-e",
          "setInterval(()=>{},1000)",
        ])
      ).stdout.trim();
      idle = { generation, runtimeId: await fencer.runtimeId(), containerId, artifactHash };
      await store.admit(first.token, randomUUID(), {
        id: generation,
        runtimeId: idle.runtimeId,
        containerId,
        artifactHash,
        tokenHash: createHash("sha256").update(credential).digest("hex"),
        allocations: [{ serverId: source.serverId, units: 13 }],
      });
      idleStarted = true;
      await execute("docker", ["start", containerId]);
      client = new AuthorityClient({
        endpoint: first.origin,
        ca: controllers.ca,
        credential,
        binding: { ...idle, bootId: randomUUID() },
        clock: systemClock,
      });
      await client.verify();
      const receipt = await client.begin(
        callContext({
          requestId: "controller-crash",
          operationId: "controller-crash:root",
          tenantId: "tenant-1",
          kind: "root",
          clock: systemClock,
          deadlineAtMs: systemClock.now() + 1500,
          signal: new AbortController().signal,
        }),
        "data",
      );
      const intentTiming = client
        .intentTimings()
        .records.find((record) => record.operationId === receipt.operationId);
      assert.ok(intentTiming);
      assert.equal(intentTiming.outcome, "success");
      assert.equal(intentTiming.requestId, "controller-crash");
      assert.equal(intentTiming.requestKind, "root");
      assert.equal(intentTiming.command, "begin");
      assert.equal(intentTiming.lookupMs, null);
      assert.equal(intentTiming.timingUnavailable, false);
      assert.ok(
        intentTiming.queueMs !== null &&
          intentTiming.rpcMs !== null &&
          intentTiming.totalMs !== null,
      );
      assert.ok(intentTiming.queueMs + intentTiming.rpcMs <= intentTiming.totalMs + 0.000001);
      // Metadata-only owned barrier: no data-source acquisition or business dispatch occurs in this test.
      const before = snapshotSchema.parse(await store.snapshot());
      assert.equal(
        before.budgets.find((budget) => budget.server_id === source.serverId)?.reserved,
        13,
      );
      assert.equal(
        before.operations.find((operation) => operation.generation === generation)?.phase,
        "acquiring",
      );
      const runtimeReceipt = await controllers.fence(first);
      const afterKill = snapshotSchema.parse(await store.snapshot());
      assert.deepEqual(afterKill.budgets, before.budgets);
      assert.equal(
        afterKill.operations.find((operation) => operation.generation === generation)?.phase,
        "acquiring",
      );
      let expired = false;
      for (let observation = 0; observation < 60; observation++) {
        expired =
          (
            await controllers.observer.query<Record<string, unknown>>(
              "SELECT lease_until<=clock_timestamp() AS expired FROM pqe_control.authority WHERE singleton",
            )
          ).rows[0]?.expired === true;
        if (expired) {
          break;
        }
        await setTimeout(100);
      }
      assert.equal(
        expired,
        true,
        "Election waits for lease expiry without releasing any worker reservation",
      );
      const next = await controllers.launch(2, first.port);
      assert.notEqual(next.token.epoch, first.token.epoch);
      await assert.rejects(store.renew(first.token), /STALE_AUTHORITY_EPOCH/u);
      assert.deepEqual(snapshotSchema.parse(await store.snapshot()).budgets, before.budgets);
      // The surviving metadata caller settles its original receipt through the successor endpoint.
      await client.settle(receipt, { state: "settled", unknownRemoteOutcomes: 0 });
      client.close();
      client = undefined;
      const neverDispatched = { ...receipt, operationId: "controller-crash:known-no-dispatch" };
      await store.begin(next.token, randomUUID(), neverDispatched);
      const idleReceipt = await fencer.fence(idle);
      idleFenced = true;
      await assert.rejects(
        store.retire(next.token, randomUUID(), idleReceipt),
        /UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED/u,
      );
      // Explicit infrastructure-owner settlement relies on this fixture's known no-dispatch barrier.
      await store.settle(next.token, randomUUID(), neverDispatched, {
        state: "settled",
        unknownRemoteOutcomes: 0,
      });
      await store.retire(next.token, randomUUID(), idleReceipt);
      assert.equal(
        snapshotSchema
          .parse(await store.snapshot())
          .budgets.find((budget) => budget.server_id === source.serverId)?.reserved,
        0,
      );
      await controllers.fence(next, true);
      process.stdout.write(
        JSON.stringify({
          coordinatorExit: "SIGKILL with verified exit/removal receipt",
          controllerBackends: first.backends,
          reservationAfterKill: 13,
          unidentifiedIntentRetained: true,
          staleEpochRejected: true,
          resumedMetadataCaller: true,
          finalReservation: 0,
          runtimeReceiptVerified: await fencer.verify(runtimeReceipt),
          scope:
            "Compiled control processes and durable metadata ownership; no business-source operation was dispatched",
        }) + "\n",
      );
    } catch (error) {
      failures.push(error);
    }
    try {
      client?.close();
    } catch {
      /* An unsettled caller remains represented in the durable journal. */
    }
    // Every owner closes even after an earlier failure; an open pool would keep the process alive.
    for (const close of [
      async () => {
        if (!idle || idleFenced) {
          return;
        }
        if (idleStarted) {
          await fencer.fence(idle);
        } else {
          // Never started, so there is no exit to fence. Docker refuses to remove a running
          // container without force, and an uncertain admission keeps its reservation.
          await execute("docker", ["rm", idle.containerId]);
        }
      },
      () => controllers.close(),
      () => store.close(),
      () => probe.close(),
    ]) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      const reasons = failures.map((failure) =>
        failure instanceof Error ? failure.message : "UNKNOWN",
      );
      throw new AggregateError(failures, `COORDINATOR_RECOVERY_FAILED: ${reasons.join("; ")}`);
    }
  },
);
