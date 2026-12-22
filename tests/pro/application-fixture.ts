import {
  executeQualificationFile as execute,
  isCiComponentMode,
  qualificationFencerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { Agent } from "node:https";
import { Client } from "pg";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { runtimeNodeFlags } from "../../scripts/qualification/runtime-node-policy.mjs";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { FileFencingJournal } from "../../src/execution/infrastructure/coordination/fencing-journal.ts";
import { PostgresSettlementProbe } from "../../src/execution/infrastructure/coordination/postgres-settlement.ts";
import { SourceSettlementProbe } from "../../src/execution/infrastructure/coordination/source-settlement.ts";
import type { ControlEndpoint } from "../../src/execution/application/coordination-service.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { boundedHttps } from "../../src/execution/infrastructure/http/bounded-https.ts";
import type { RuntimeBinding } from "../../src/execution/application/distributed-ports.ts";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import { sourceConfig } from "./config.ts";
import { guardProfile, connectionConfig } from "./profiles.mjs";
import { providerFixture } from "./provider-fixture.ts";
import { applicationControl } from "./application-control.ts";
import { runtimeArtifacts } from "./runtime-artifacts.ts";
import { ownedProviderWorkerEndpoint, type ProviderTransport } from "./provider-worker-endpoint.ts";
import {
  cpuProfilingFlags,
  profilingStartupLogBytes,
  profiledWorkerStartupOutput,
} from "./runtime-profiling.ts";
import { withFixtureStartup } from "./fixture-startup.ts";
import {
  workerStartupLogEvidence,
  workerControllerStartupDiagnosticSchema,
} from "./worker-startup-evidence.ts";
import {
  ApplicationFixtureCleanupError,
  validateApplicationCleanupReport,
  validateTrustedWorkerFence,
  type ApplicationCleanupStage,
  type ApplicationCleanupCompletion,
  type ApplicationCleanupFailure,
} from "./application-cleanup.ts";

export const applicationCoreOptions = isCiComponentMode()
  ? ({
      compiledControl: true,
      controllerTransport: "owned_bridge",
      providerTransport: "owned_bridge",
    } as const)
  : {};

const inspectSchema = z
  .array(
    z.object({
      Id: z.string().regex(/^[a-f0-9]{64}$/u),
      Image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
      Config: z.object({ Labels: z.record(z.string(), z.string()) }),
      State: z.object({ Running: z.boolean() }),
      NetworkSettings: z.object({
        Networks: z.record(z.string(), z.object({ IPAddress: z.string() })),
        Ports: z.record(
          z.string(),
          z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
        ),
      }),
    }),
  )
  .length(1);
async function inspect(id: string) {
  const raw: unknown = JSON.parse((await execute("docker", ["inspect", id])).stdout);
  return inspectSchema.parse(raw)[0];
}
export async function applicationFixture(
  profile: "pg17" | "pg18",
  options: {
    readonly wrap?: (endpoint: ControlEndpoint) => ControlEndpoint;
    readonly deliveryBarrier?: boolean;
    readonly compiledControl?: boolean;
    readonly controlFaults?: boolean;
    readonly controllerTransport?: "host" | "owned_bridge";
    readonly providerTransport?: ProviderTransport;
    readonly qualificationDiagnostics?: boolean;
    readonly connectionTiming?: boolean;
    readonly cpuProfiling?: boolean;
    readonly controlCpuProfiling?: boolean;
  } = {},
) {
  if (
    options.controllerTransport === "owned_bridge" &&
    (!options.compiledControl || options.controlFaults)
  ) {
    throw new Error("OWNED_CONTROLLER_BRIDGE_REQUIRES_UNINTERRUPTED_COMPILED_CONTROL");
  }
  return await withFixtureStartup(async (startup) => {
    const artifacts = await runtimeArtifacts();

    if (
      (options.cpuProfiling || options.controlCpuProfiling) &&
      (!options.qualificationDiagnostics ||
        !artifacts.production ||
        !options.compiledControl ||
        options.controlFaults ||
        options.controllerTransport !== "owned_bridge")
    ) {
      throw new Error("CPU_PROFILING_REQUIRES_DIAGNOSTIC_PRODUCTION_FIXTURE");
    }

    if (options.cpuProfiling && options.controlCpuProfiling) {
      throw new Error("CONTROL_CPU_CANNOT_COMBINE_PROFILERS");
    }

    if (options.connectionTiming && (!options.qualificationDiagnostics || !artifacts.production)) {
      throw new Error("CONNECTION_TIMING_REQUIRES_DIAGNOSTIC_PRODUCTION_WORKER");
    }
    if (artifacts.production && (!options.compiledControl || options.deliveryBarrier)) {
      throw new Error("PRODUCTION_IMAGES_REQUIRE_COMPILED_CONTROL_WITHOUT_FIXTURE_BARRIERS");
    }
    const workerArtifact = artifacts.worker;
    const image = workerArtifact.image;
    const source = await guardProfile(profile);
    const control = await guardProfile("control");
    const generation = randomUUID();
    const providerOwner = await providerFixture({
      ...(options.deliveryBarrier
        ? { blockProductId: "00000000-0000-4000-8000-000000025000", releaseBarrier: true }
        : {}),
      destinations: [1, 2, 3, 4].map(
        (tenant) =>
          [
            `private-destination-${tenant}`,
            { version: "v1", days: tenant, feeMinor: "450", currency: "GEL" },
          ] as const,
      ),
      artifact: artifacts.provider,
    });
    const closeProvider = startup.defer("provider_close", () => providerOwner.close());
    const provider = await providerOwner.launch();
    const sourceCfg = await sourceConfig(profile, "data", generation);
    const providerCfg = {
      id: "delivery",
      generation,
      endpoint: provider.origin,
      servername: "localhost",
      ca: providerOwner.ca,
      token: providerOwner.credential,
      capacity: 6,
      // The reference delivery source serves optional groups; required roots use PostgreSQL.
      rootReserve: 0,
      maxQueuedTasks: 32,
      maxDurationMs: 1500,
      maxBodyBytes: 65536,
      capacityScope: "local_and_remote" as const,
      providerId: providerOwner.providerId,
      conformanceDigest: providerOwner.digest,
      remoteDurationMs: 1000,
      guardMs: 100,
    };
    const pgProbe = new PostgresSettlementProbe([sourceCfg]);
    const closePostgresProbe = startup.defer("postgres_probe_close", () => pgProbe.close());
    const probe = new SourceSettlementProbe(pgProbe, [providerCfg], systemClock);
    const closeSourceProbe = startup.defer("source_probe_close", () => probe.close());
    const artifactHash = workerArtifact.artifactHash;
    const key = await readFile(join(control.directory, "fencer-key"));
    const fencer = new DockerRuntimeFencer(
      key,
      new Map(
        [artifacts.worker, artifacts.control, artifacts.provider].map((artifact) => [
          artifact.artifactHash,
          artifact.image,
        ]),
      ),
      new FileFencingJournal(join(control.directory, "fencing"), key),
      qualificationFencerTarget(),
    );
    const tls = {
      cert: await readFile(join(source.directory, "server.crt"), "utf8"),
      key: await readFile(join(source.directory, "server.key"), "utf8"),
    };
    const coordination = await applicationControl({
      artifactHash,
      fencer,
      probe,
      tls,
      ca: sourceCfg.ca,
      compiled: options.compiledControl ?? false,
      cpuProfiling: options.cpuProfiling ?? false,
      controlCpuProfiling: options.controlCpuProfiling ?? false,
      servers: [source.id, providerOwner.providerId],
      faultTransport: options.controlFaults ?? false,
      controlArtifact: artifacts.control,
      acceptedArtifacts: artifacts.production
        ? [artifacts.worker, artifacts.control, artifacts.provider]
        : [artifacts.worker],
      ...(options.wrap ? { wrap: options.wrap } : {}),
    });
    const closeCoordination = startup.defer("coordination_close", () => coordination.close());
    const store = coordination.store;
    await store.configureBudget(coordination.token(), randomUUID(), {
      serverId: source.id,
      maxUnits: 64,
      operationsReserve: 8,
      controllerUnits: 3,
      generationUnits: 13,
    });
    await store.configureBudget(coordination.token(), randomUUID(), {
      serverId: providerOwner.providerId,
      maxUnits: 24,
      operationsReserve: 0,
      controllerUnits: 0,
      generationUnits: 6,
    });
    const controllerPort = coordination.port;
    const relayGateway = coordination.faults?.gateway;
    let controllerEndpoint = `https://host.docker.internal:${controllerPort}`;
    if (options.controllerTransport === "owned_bridge") {
      assert.ok("controllerBinding" in coordination);
      const binding = coordination.controllerBinding();
      assert.ok(binding);
      const controller = await inspect(binding.containerId);
      assert.ok(controller);
      assert.equal(controller.Id, binding.containerId);
      assert.equal(controller.Image, artifacts.control.image);
      assert.equal(controller.State.Running, true);
      assert.equal(controller.Config.Labels["org.pqe.project"], "progressive-query-engine");
      assert.equal(controller.Config.Labels["org.pqe.component"], "control");
      assert.equal(controller.Config.Labels["org.pqe.generation"], binding.generation);
      assert.equal(controller.Config.Labels["org.pqe.artifact"], binding.artifactHash);
      assert.equal(binding.artifactHash, artifacts.control.artifactHash);
      assert.equal(binding.runtimeId, await fencer.runtimeId());
      const controllerIp = Object.values(controller.NetworkSettings.Networks).find(
        (network) => network.IPAddress,
      )?.IPAddress;
      assert.ok(controllerIp);
      controllerEndpoint = `https://${controllerIp}:4435`;
    }

    const runtimeId = await fencer.runtimeId();
    let workerProviderEndpoint = provider.origin.replace("127.0.0.1", "host.docker.internal");

    if (options.providerTransport === "owned_bridge" || relayGateway !== undefined) {
      workerProviderEndpoint = ownedProviderWorkerEndpoint(
        await inspect(provider.binding.containerId),
        provider.binding,
        providerOwner.artifact,
        runtimeId,
      );
    }

    const sourceNetwork = (await inspect(source.containerId))?.NetworkSettings.Networks;
    const sourceIp = Object.values(sourceNetwork ?? {}).find(
      (network) => network.IPAddress,
    )?.IPAddress;
    assert.ok(sourceIp);
    const pair = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "reference-test", alg: "ES256" };
    const agent = new Agent({ keepAlive: true, maxSockets: 128, maxTotalSockets: 128 });
    const closeAgent = startup.defer("agent_close", () => agent.destroy());
    const workers: {
      binding: RuntimeBinding;
      metricsCredential: string;
      origin: string;
      retired: boolean;
    }[] = [];
    const admin = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    const closeAdmin = startup.defer("admin_close", () => admin.end());
    await admin.connect();
    async function token(tenant = 1) {
      return (
        "Bearer " +
        (await new SignJWT({
          tenant_id: `tenant-${tenant}`,
          scope_version: "v1",
          catalog: { priceListId: "retail", currency: "GEL" },
          work: { workspaceRole: "editor" },
        })
          .setProtectedHeader({ kid: "reference-test", alg: "ES256", typ: "JWT" })
          .setSubject(`principal-${tenant}`)
          .setIssuer("https://identity.pqe.test")
          .setAudience("pqe-reference")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(pair.privateKey))
      );
    }
    async function launch(
      shutdown = { drainMs: 1500, hardCutoffMs: 5000 },
      startupFault?: "cursor" | "http_contract" | "listener_bind",
    ) {
      const generation = randomUUID();
      const credential = randomBytes(32).toString("hex");
      const metricsCredential = randomBytes(32).toString("hex");
      const directory = resolve(".runtime/application-components", generation);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (options.connectionTiming) {
        for (const name of ["connection-timing-preload.mjs", "control-transport-observation.mjs"]) {
          await writeFile(join(directory, name), await readFile(resolve("tests/pro", name)), {
            flag: "wx",
            mode: 0o600,
          });
        }
      }
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      assert.ok(uid && gid !== undefined);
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
          "--user",
          `${uid}:${gid}`,
          "--memory",
          "768m",
          "--cpus",
          "1.5",
          "--read-only",
          "--tmpfs",
          "/tmp:rw,noexec,nosuid,size=16m",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--publish",
          "127.0.0.1::4434",
          ...(relayGateway === undefined
            ? []
            : ["--add-host", `host.docker.internal:${relayGateway}`]),
          "--workdir",
          workerArtifact.production ? "/opt/pqe" : "/app",
          "--entrypoint",
          "node",
          ...(options.connectionTiming ? ["--env", "PQE_CONNECTION_TIMING=1"] : []),
          ...(workerArtifact.production
            ? []
            : [
                "--mount",
                `type=bind,src=${resolve("dist")},dst=/app/dist,readonly`,
                "--mount",
                `type=bind,src=${resolve("node_modules")},dst=/app/node_modules,readonly`,
                "--mount",
                `type=bind,src=${resolve("package.json")},dst=/app/package.json,readonly`,
              ]),
          "--mount",
          `type=bind,src=${directory},dst=/private,readonly`,
          image,
          ...(workerArtifact.production ? runtimeNodeFlags("worker") : []),
          ...(options.qualificationDiagnostics ? ["--expose-gc", "--inspect=127.0.0.1:9229"] : []),
          ...(options.connectionTiming ? ["--import=/private/connection-timing-preload.mjs"] : []),
          "--max-old-space-size=320",
          "--max-semi-space-size=8",
          ...(options.cpuProfiling ? cpuProfilingFlags : []),
          workerArtifact.production ? "entrypoint.mjs" : "dist/reference/main.js",
          "/private/config.json",
        ])
      ).stdout.trim();
      const binding = { generation, runtimeId, containerId, artifactHash };
      try {
        await store.admit(coordination.token(), randomUUID(), {
          id: generation,
          tokenHash: createHash("sha256").update(credential).digest("hex"),
          runtimeId: binding.runtimeId,
          containerId: binding.containerId,
          artifactHash: binding.artifactHash,
          allocations: [
            { serverId: source.id, units: 13 },
            { serverId: providerOwner.providerId, units: 6 },
          ],
        });
      } catch (error) {
        if (error instanceof AuthorityError && error.disposition === "not_started") {
          const admission = (
            await providerOwner.admin.query<Record<string, unknown>>({
              text: "SELECT count(*)::integer AS count FROM pqe_control.generations WHERE id=$1",
              values: [generation],
            })
          ).rows[0]?.count;
          assert.equal(
            admission,
            0,
            "Only a positively rejected admission can remove this never-started test actor",
          );
          const created = z
            .array(
              z.object({
                Id: z.literal(containerId),
                Image: z.literal(image),
                Config: z.object({ Labels: z.record(z.string(), z.string()) }),
                State: z.object({
                  Status: z.literal("created"),
                  Running: z.literal(false),
                  StartedAt: z.string().regex(/^0001-01-01T00:00:00(?:\.0+)?Z$/u),
                }),
              }),
            )
            .length(1)
            .parse(JSON.parse((await execute("docker", ["inspect", containerId])).stdout))[0];
          assert.equal(created?.Config.Labels["org.pqe.project"], "progressive-query-engine");
          assert.equal(created?.Config.Labels["org.pqe.generation"], generation);
          assert.equal(created?.Config.Labels["org.pqe.artifact"], artifactHash);
          // No admission, configuration or start was issued. This removes no runtime reservation or journal row.
          await execute("docker", ["rm", containerId]);
          await writeFile(
            join(directory, "rejected-admission.json"),
            JSON.stringify({
              generation,
              containerId,
              code: error.code,
              disposition: error.disposition,
              noDurableAdmission: true,
              neverStarted: true,
            }) + "\n",
            { flag: "wx", mode: 0o600 },
          );
        }
        throw error;
      }
      const worker: {
        binding: RuntimeBinding;
        metricsCredential: string;
        origin: string;
        retired: boolean;
        startupExit: number | null;
      } = { binding, metricsCredential, origin: "", retired: false, startupExit: null };
      workers.push(worker);
      await writeFile(
        join(directory, "config.json"),
        JSON.stringify({
          binding,
          authority: {
            endpoint: controllerEndpoint,
            servername: "localhost",
            ca: coordination.ca,
            credential,
          },
          postgres: { ...sourceCfg, host: sourceIp, port: 5432, generation },
          delivery: {
            ...providerCfg,
            endpoint: workerProviderEndpoint,
            generation,
            ...(startupFault === "http_contract" ? { conformanceDigest: "0".repeat(64) } : {}),
          },
          oidc: {
            issuer: "https://identity.pqe.test",
            audience: "pqe-reference",
            jwks: { keys: [jwk] },
          },
          cursor: {
            active: startupFault === "cursor" ? "missing" : "reference",
            keys: [{ kid: "reference", secret: randomBytes(32).toString("base64url") }],
            ttlMs: 60000,
          },
          tls,
          listen: { host: startupFault === "listener_bind" ? "192.0.2.1" : "0.0.0.0", port: 4434 },
          metricsCredential,
          shutdown,
        }),
        { flag: "wx", mode: 0o600 },
      );
      await execute("docker", ["start", containerId]);
      const mapping = (await inspect(containerId))?.NetworkSettings.Ports["4434/tcp"]?.[0];
      assert.equal(mapping?.HostIp, "127.0.0.1");
      assert.ok(mapping);
      worker.origin = `https://127.0.0.1:${mapping.HostPort}`;
      if (startupFault) {
        const stateSchema = z.object({
          Running: z.boolean(),
          ExitCode: z.number().int(),
          OOMKilled: z.boolean(),
        });
        let exited = false;
        for (let attempt = 0; attempt < 80; attempt++) {
          const state = stateSchema.parse(
            JSON.parse(
              (await execute("docker", ["inspect", "--format", "{{json .State}}", containerId]))
                .stdout,
            ),
          );
          if (!state.Running) {
            assert.equal(state.OOMKilled, false);
            assert.equal(state.ExitCode, 2);
            worker.startupExit = state.ExitCode;
            exited = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(
          exited,
          true,
          "A failed startup must close known local resources and exit without a forced stop",
        );
        const log = await execute("docker", ["logs", containerId]);
        assert.equal(log.stdout, "");
        assert.equal(log.stderr.trim(), "REFERENCE_WORKER_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY");
        return worker;
      }
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          await call(worker.origin, "/health/ready");
          ready = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if ((!ready || options.connectionTiming) && process.env.PQE_EVIDENCE_DIR) {
        const evidence: {
          binding: RuntimeBinding;
          rawLogsPersisted: false;
          logs: ReturnType<typeof workerStartupLogEvidence> | null;
          captureFailed: boolean;
          control: z.infer<typeof workerControllerStartupDiagnosticSchema> | null;
          controlCaptureFailed: boolean;
        } = {
          binding,
          rawLogsPersisted: false,
          logs: null,
          captureFailed: false,
          control: null,
          controlCaptureFailed: false,
        };

        try {
          const output = await execute("docker", ["logs", containerId], {
            timeout: 2000,
            maxBuffer: options.cpuProfiling ? profilingStartupLogBytes : 16384,
          });
          const startupOutput = options.cpuProfiling
            ? profiledWorkerStartupOutput(output.stdout, output.stderr)
            : output.stdout + output.stderr;
          evidence.logs = workerStartupLogEvidence(startupOutput);
        } catch {
          evidence.captureFailed = true;
        }

        const controlMetrics = coordination.metrics();
        if (controlMetrics) {
          try {
            evidence.control = workerControllerStartupDiagnosticSchema.parse(
              await boundedHttps({
                url: new URL("/diagnostics", controlMetrics.origin),
                ca: controlMetrics.ca,
                token: controlMetrics.credential,
                method: "GET",
                maxBytes: 16384,
                signal: new AbortController().signal,
                deadline: systemClock.now() + 1000,
                clock: systemClock,
                agent,
              }),
            );
          } catch {
            evidence.controlCaptureFailed = true;
          }
        }

        await writeFile(
          join(process.env.PQE_EVIDENCE_DIR, `worker-startup-${generation}.json`),
          JSON.stringify(evidence, null, 2) + "\n",
          { flag: "wx", mode: 0o600 },
        );
      }

      assert.equal(ready, true, "Admitted compiled worker must become ready");
      return worker;
    }
    function call(
      origin: string,
      path: string,
      input?: unknown,
      authorization = "",
      deadline = 3000,
      signal = new AbortController().signal,
    ) {
      return boundedHttps({
        url: new URL(path, origin),
        ca: sourceCfg.ca,
        token: authorization.startsWith("Bearer ") ? authorization.slice(7) : authorization,
        method: input === undefined ? "GET" : "POST",
        ...(input === undefined ? {} : { input }),
        maxBytes: 65536,
        signal,
        deadline: systemClock.now() + deadline,
        clock: systemClock,
        agent,
      });
    }
    const trustedWorkerFences = new Map<string, ReturnType<typeof validateTrustedWorkerFence>>();
    async function fenceWorker(worker: (typeof workers)[number]) {
      const receipt = await fencer.fence(worker.binding);
      const confirmed = validateTrustedWorkerFence(worker.binding, receipt);
      trustedWorkerFences.set(worker.binding.generation, confirmed);
      return confirmed;
    }
    type ObserveCleanup = <T>(
      stage: ApplicationCleanupStage,
      generation: string | null,
      action: () => Promise<T>,
    ) => Promise<T>;
    async function retire(
      worker: (typeof workers)[number],
      graceful = true,
      observe?: ObserveCleanup,
    ) {
      async function step<T>(stage: ApplicationCleanupStage, action: () => Promise<T>): Promise<T> {
        return observe ? await observe(stage, worker.binding.generation, action) : await action();
      }
      await step("worker_transition_draining", async () => {
        await coordination.ensureOwner();
        await store.transition(
          coordination.token(),
          randomUUID(),
          worker.binding.generation,
          "draining",
        );
      });
      if (graceful) {
        await step("worker_stop", () =>
          execute("docker", ["stop", "--time", "6", worker.binding.containerId]),
        );
      }
      const receipt = await step("worker_fence", () => fenceWorker(worker));
      await step("worker_transition_orphan", async () => {
        await coordination.ensureOwner();
        await store.transition(
          coordination.token(),
          randomUUID(),
          worker.binding.generation,
          "orphan",
        );
      });
      await step("worker_retire", async () => {
        await coordination.ensureOwner();
        await store.retire(coordination.token(), randomUUID(), receipt);
      });
      worker.retired = true;
      return receipt;
    }
    let closing: Promise<void> | undefined;
    return {
      ownerId: generation,
      launch,
      retire: (worker: (typeof workers)[number], graceful = true) => retire(worker, graceful),
      call,
      token,
      admin,
      store,
      coordination,
      fencer,
      workers,
      provider,
      workerProviderEndpoint,
      artifactHash,
      artifacts,
      sourceServerId: source.id,
      providerServerId: providerOwner.providerId,
      ca: sourceCfg.ca,
      async retireProvider() {
        await providerOwner.stop(provider.binding);
        return await providerOwner.fence(provider.binding);
      },
      async operationCount(generation: string) {
        z.uuid().parse(generation);
        const result = await providerOwner.admin.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1",
          values: [generation],
        });
        return z.number().int().nonnegative().parse(result.rows[0]?.count);
      },
      close() {
        return (closing ??= (async () => {
          const failures: ApplicationCleanupFailure[] = [];
          const completed: ApplicationCleanupCompletion[] = [];
          let providerFencingConfirmed = false;
          const failure = (
            stage: ApplicationCleanupStage,
            generation: string | null,
            error: unknown,
          ) => {
            failures.push({
              stage,
              generation,
              code:
                error instanceof Error && /^[A-Z][A-Z0-9_]{1,127}$/u.test(error.message)
                  ? error.message
                  : "QUALIFICATION_CLEANUP_UNCONFIRMED",
            });
          };
          async function observe<T>(
            stage: ApplicationCleanupStage,
            generation: string | null,
            action: () => Promise<T>,
          ): Promise<T> {
            try {
              const result = await action();
              completed.push({ stage, generation });
              return result;
            } catch (error) {
              failure(stage, generation, error);
              throw error;
            }
          }
          let canRetire = true;
          if (workers.some((worker) => !worker.retired)) {
            try {
              await observe("authority", null, () => coordination.ensureOwner());
            } catch {
              canRetire = false;
            }
          } else {
            completed.push({ stage: "authority_not_required", generation: null });
          }
          for (const worker of workers) {
            if (!worker.retired) {
              const previousFailureCount = failures.length;
              try {
                if (canRetire) {
                  await retire(worker, true, observe);
                } else {
                  await observe("worker_fence", worker.binding.generation, () =>
                    fenceWorker(worker),
                  );
                }
              } catch (error) {
                if (failures.length === previousFailureCount) {
                  failure("worker_cleanup", worker.binding.generation, error);
                }
                try {
                  await observe("worker_fence_fallback", worker.binding.generation, () =>
                    fenceWorker(worker),
                  );
                } catch {
                  // The observed failure stays in the sole failure list; no fallback erases it.
                }
              }
            }
          }
          for (const [stage, close] of [
            ["coordination_close", closeCoordination],
            ["source_probe_close", closeSourceProbe],
            ["postgres_probe_close", closePostgresProbe],
            ["agent_close", closeAgent],
            ["admin_close", closeAdmin],
            [
              "provider_close",
              async () => {
                await closeProvider();
                // This port resolves only after its existing trusted provider-fencing and admin-close contract.
                providerFencingConfirmed = true;
              },
            ],
          ] satisfies readonly (readonly [ApplicationCleanupStage, () => void | Promise<void>])[]) {
            try {
              await observe(stage, null, () => Promise.resolve().then(close));
            } catch {
              // Continue every remaining close; observe has already retained the exact failed stage.
            }
          }
          const reportInput = () => ({
            version: 1,
            fixtureOwnerId: generation,
            workers: workers.map((worker) => ({
              binding: worker.binding,
              retired: worker.retired,
              trustedFence: trustedWorkerFences.get(worker.binding.generation) ?? null,
            })),
            provider: {
              providerId: providerOwner.providerId,
              binding: provider.binding,
              fencingConfirmed: providerFencingConfirmed,
            },
            completed,
            failures,
            unconfirmedCapacityReleased: false,
          });
          const directory = process.env.PQE_EVIDENCE_DIR;
          if (directory) {
            try {
              await writeFile(
                join(directory, `cleanup-${generation}.json`),
                JSON.stringify(validateApplicationCleanupReport(reportInput()), null, 2) + "\n",
                { flag: "wx", mode: 0o600 },
              );
            } catch (error) {
              failure("evidence_write", null, error);
            }
          }
          if (failures.length) {
            throw new ApplicationFixtureCleanupError(reportInput());
          }
        })());
      },
    };
  });
}
