import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { ClientConfig, QueryConfig } from "pg";
import {
  FirstDatabaseFailure,
  databaseDiagnosticNow,
} from "../../src/shared/infrastructure/database-diagnostic.ts";
import {
  CoordinationService,
  type ControlEndpoint,
} from "../../src/execution/application/coordination-service.ts";
import type {
  AuthorityToken,
  SettlementProbe,
} from "../../src/execution/application/distributed-ports.ts";
import { PostgresCoordinationStore } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import type { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { ControlServer } from "../../src/execution/presentation/node/control-server.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { controlConfig } from "./config.ts";
import { controlFixture } from "./control-fixture.ts";
import { controlFaultRelay } from "./control-fault-relay.ts";
import { FixtureStoreVerificationError } from "./fixture-startup.ts";
import type { RuntimeArtifact } from "./runtime-artifacts.ts";
import { CleanupAuthority } from "./cleanup-authority.ts";
import { rawHttps } from "./http-client.ts";

const tokenSchema = z.strictObject({ owner: z.uuid(), epoch: z.string().regex(/^[1-9][0-9]*$/u) });
const readinessSchema = z.strictObject({ ready: z.boolean() });
const ownershipRowsSchema = z.array(z.strictObject({ current: z.boolean() })).length(1);

/** Infrastructure-owner fixture; compiled coordinators receive no source credentials or runtime signing access. */
export async function applicationControl(options: {
  readonly artifactHash: string;
  readonly fencer: DockerRuntimeFencer;
  readonly probe: SettlementProbe;
  readonly tls: { readonly cert: string; readonly key: string };
  readonly ca: string;
  readonly compiled: boolean;
  readonly cpuProfiling?: boolean;
  readonly controlCpuProfiling?: boolean;
  readonly servers: readonly string[];
  readonly faultTransport?: boolean;
  readonly controlArtifact?: RuntimeArtifact;
  readonly acceptedArtifacts?: readonly RuntimeArtifact[];
  readonly wrap?: (endpoint: ControlEndpoint) => ControlEndpoint;
}) {
  if (
    (options.cpuProfiling || options.controlCpuProfiling) &&
    (!options.compiled || options.faultTransport)
  ) {
    throw new Error("CPU_PROFILING_REQUIRES_UNINTERRUPTED_COMPILED_CONTROL");
  }

  const store = new PostgresCoordinationStore(
    await controlConfig(options.compiled ? 3 : 1),
    options.fencer,
    options.probe,
  );
  const startupCleanup: (() => Promise<void>)[] = [() => store.close()];
  async function transport<
    T extends { readonly port: number; readonly ca: string; close(): Promise<void> },
  >(control: T) {
    const faults = options.faultTransport
      ? await controlFaultRelay({
          origin: `https://127.0.0.1:${control.port}`,
          ca: control.ca,
          tls: options.tls,
        })
      : undefined;
    if (faults) {
      startupCleanup.push(() => faults.close());
    }
    return {
      ...control,
      port: faults?.port ?? control.port,
      ca: faults ? options.ca : control.ca,
      faults,
      async close() {
        try {
          await faults?.close();
        } finally {
          await control.close();
        }
      },
    };
  }
  try {
    const verificationStartedAt = databaseDiagnosticNow();

    try {
      await store.verify();
    } catch (error) {
      const firstFailure = store.diagnostics().pool.firstFailure;
      const fallback = new FirstDatabaseFailure();

      if (firstFailure === null) {
        fallback.record("query", error, verificationStartedAt);
      }

      throw new FixtureStoreVerificationError(error, firstFailure ?? fallback.snapshot());
    }

    if (options.compiled) {
      assert.equal(
        options.wrap,
        undefined,
        "Compiled control faults use the private transport boundary",
      );
      const controllers = await controlFixture(options.artifactHash, options.fencer, {
        servers: options.servers,
        cpuProfiling: options.cpuProfiling ?? false,
        controlCpuProfiling: options.controlCpuProfiling ?? false,
        ...(options.controlArtifact ? { artifact: options.controlArtifact } : {}),
        ...(options.acceptedArtifacts ? { acceptedArtifacts: options.acceptedArtifacts } : {}),
      });
      startupCleanup.push(() => controllers.close());
      let current = await controllers.launch(1);
      const port = current.port;
      let replaced = false;
      async function takeover() {
        assert.equal(current.stopped, true, "The exact previous runtime must be fenced first");
        assert.equal(replaced, false, "A role slot is never reused within this fault fixture");
        const deadline = performance.now() + 6000;
        let expired = false;
        while (performance.now() < deadline) {
          const row = (
            await controllers.observer.query<Record<string, unknown>>(
              "SELECT lease_until<=clock_timestamp() AS expired FROM pqe_control.authority WHERE singleton",
            )
          ).rows[0];
          if (row?.expired === true) {
            expired = true;
            break;
          }
          await setTimeout(20);
        }
        assert.equal(
          expired,
          true,
          "Lease expiry permits election only; worker allocations remain charged",
        );
        current = await controllers.launch(2, port);
        replaced = true;
        return current.token;
      }
      const cleanupAuthority = new CleanupAuthority({
        state: () => ({
          generation: current.binding.generation,
          stopped: current.stopped,
          replacementUsed: replaced,
        }),
        async isCurrent(generation) {
          const actor = current;
          assert.equal(actor.binding.generation, generation, "CLEANUP_AUTHORITY_CHANGED");
          const response = await rawHttps(actor.origin, "/ready", controllers.ca, {
            deadlineMs: 1000,
          });
          const readiness = readinessSchema.parse(response.body);
          const readyResponse = response.status === 200 && readiness.ready;
          const unavailableResponse = response.status === 503 && !readiness.ready;

          if (!readyResponse && !unavailableResponse) {
            throw new Error("CLEANUP_AUTHORITY_READINESS_INVALID");
          }

          // pg 8.23.1 supports per-query read timeouts; keep other observer operations unchanged.
          const ownershipQuery = {
            text: "SELECT owner=$1::uuid AND epoch=$2::bigint AND lease_until>clock_timestamp() AS current FROM pqe_control.authority WHERE singleton",
            values: [actor.token.owner, actor.token.epoch],
            query_timeout: 1000,
          } satisfies QueryConfig<string[]> & Pick<ClientConfig, "query_timeout">;
          const rows = (await controllers.observer.query<Record<string, unknown>>(ownershipQuery))
            .rows;
          const ownership = ownershipRowsSchema.parse(rows)[0];
          assert.ok(ownership);
          assert.equal(current, actor, "CLEANUP_AUTHORITY_CHANGED");

          return readiness.ready && ownership.current;
        },
        async fence(generation) {
          assert.equal(current.binding.generation, generation, "CLEANUP_AUTHORITY_CHANGED");
          await controllers.fence(current);
        },
        async takeover(generation) {
          assert.equal(current.binding.generation, generation, "CLEANUP_AUTHORITY_CHANGED");
          await takeover();
        },
      });
      return await transport({
        store,
        port,
        ca: controllers.ca,
        token: () => current.token,
        async crash() {
          assert.equal(current.stopped, false);
          return await controllers.crash(current);
        },
        async fenceController(graceful = true) {
          assert.equal(current.stopped, false);
          return await controllers.fence(current, graceful);
        },
        controllerBinding: () => current.binding,
        metrics: () => current.metrics,
        takeover,
        ensureOwner: () => cleanupAuthority.ensureOwner(),
        async close() {
          try {
            await cleanupAuthority.close();
          } finally {
            try {
              await controllers.close();
            } finally {
              await store.close();
            }
          }
        },
      });
    }

    const service = new CoordinationService(store, systemClock, 1000);
    startupCleanup.push(() => service.close());
    assert.equal(await service.elect(randomUUID()), true);
    const endpoint = options.wrap ? options.wrap(service) : service;
    const server = new ControlServer(endpoint, systemClock, options.tls);
    startupCleanup.push(async () => {
      if (server.server.listening) {
        await server.close();
      }
    });
    await server.listen("0.0.0.0", 0);
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    return await transport({
      store,
      port: address.port,
      ca: options.ca,
      token: () => tokenSchema.parse(service.token),
      async crash() {
        throw new Error("COMPILED_COORDINATOR_REQUIRED");
      },
      async fenceController(): Promise<never> {
        throw new Error("COMPILED_COORDINATOR_REQUIRED");
      },
      controllerBinding: () => null,
      metrics: () => null,
      async takeover(): Promise<AuthorityToken> {
        throw new Error("COMPILED_COORDINATOR_REQUIRED");
      },
      async ensureOwner() {
        assert.equal(service.ready, true);
      },
      async close() {
        try {
          await server.close();
        } finally {
          try {
            await service.close();
          } finally {
            await store.close();
          }
        }
      },
    });
  } catch (error) {
    let failed = false;
    for (const close of startupCleanup.reverse()) {
      try {
        await close();
      } catch {
        failed = true;
      }
    }
    if (failed) {
      throw new Error("APPLICATION_CONTROL_STARTUP_CLEANUP_UNCONFIRMED", { cause: error });
    }
    throw error;
  }
}
