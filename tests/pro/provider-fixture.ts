import {
  executeQualificationFile as execute,
  qualificationFencerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { Agent } from "node:https";
import { Client } from "pg";
import { z } from "zod";
import { runtimeNodeFlags } from "../../scripts/qualification/runtime-node-policy.mjs";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { FileFencingJournal } from "../../src/execution/infrastructure/coordination/fencing-journal.ts";
import { boundedHttps } from "../../src/execution/infrastructure/http/bounded-https.ts";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import type {
  RuntimeBinding,
  RuntimeReceipt,
} from "../../src/execution/application/distributed-ports.ts";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { compiledArtifactHash, fixtureFiles, referenceNodeImage } from "./artifact-fixture.ts";
import type { RuntimeArtifact } from "./runtime-artifacts.ts";
import { attemptFixtureReleases, withFixtureStartup } from "./fixture-startup.ts";
import { providerStartupLogEvidence } from "./provider-startup-evidence.ts";
export async function providerFixture(options: {
  readonly artifact?: RuntimeArtifact;
  readonly blockProductId?: string;
  readonly releaseBarrier?: boolean;
  readonly cancellationBarrier?: boolean;
  readonly onCreated?: (binding: RuntimeBinding) => void;
  readonly recoveryArtifacts?: readonly { readonly hash: string; readonly image: string }[];
  readonly destinations: readonly (readonly [
    string,
    {
      readonly version: string;
      readonly days: number;
      readonly feeMinor: string;
      readonly currency: string;
    },
  ])[];
}) {
  return await withFixtureStartup(async (startup) => {
    const artifact = options.artifact ?? {
      artifactHash: await compiledArtifactHash(),
      image: referenceNodeImage,
      production: false,
    };
    const image = artifact.image;
    const qualificationBarrier = options.blockProductId !== undefined;
    if (options.cancellationBarrier && !qualificationBarrier) {
      throw new Error("CANCELLATION_BARRIER_REQUIRES_QUALIFICATION_ONLY_BUSINESS");
    }
    if (artifact.production && qualificationBarrier) {
      throw new Error("PRODUCTION_PROVIDER_IMAGE_CANNOT_INCLUDE_FIXTURE_CONTROLS");
    }
    const recoveryArtifacts = z
      .array(
        z.strictObject({
          hash: z.string().regex(/^[a-f0-9]{64}$/u),
          image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        }),
      )
      .max(3)
      .parse(options.recoveryArtifacts ?? []);
    if (recoveryArtifacts.length && !qualificationBarrier) {
      throw new Error("SOURCE_PROVIDER_RECOVERY_ARTIFACTS_ARE_QUALIFICATION_ONLY");
    }
    const profile = await guardProfile("control");
    const certificates = await guardProfile("pg17");
    const role = z
      .strictObject({
        serverId: z.literal(profile.id),
        role: z.literal("pqe_provider_writer_1"),
        password: z.string(),
      })
      .parse(
        JSON.parse(await readFile(join(profile.directory, "pqe_provider_writer_1.json"), "utf8")),
      );
    const admin = new Client(await connectionConfig("control", "pqe_pro_owner"));
    const closeAdmin = startup.defer("admin_close", () => admin.end());
    await admin.connect();
    const providerId = z
      .uuid()
      .parse(
        (
          await admin.query<Record<string, unknown>>(
            "SELECT provider_id::text FROM pqe_control.provider_identity WHERE singleton",
          )
        ).rows[0]?.provider_id,
      );
    const dockerInfo: unknown = JSON.parse(
      (await execute("docker", ["inspect", profile.containerId])).stdout,
    );
    const address = z
      .array(
        z.object({
          NetworkSettings: z.object({
            Networks: z.record(z.string(), z.object({ IPAddress: z.string() })),
          }),
        }),
      )
      .length(1)
      .parse(dockerInfo)[0];
    const dbHost = Object.values(address?.NetworkSettings.Networks ?? {}).find(
      (value) => value.IPAddress,
    )?.IPAddress;
    assert.ok(dbHost);
    let artifactHash = artifact.artifactHash;
    if (qualificationBarrier) {
      const hash = createHash("sha256");
      for (const path of [...(await fixtureFiles("src")), "tests/pro/provider-worker.ts"].sort()) {
        hash.update(path);
        hash.update(await readFile(path));
      }
      artifactHash = hash.digest("hex");
    }
    const key = await readFile(join(profile.directory, "fencer-key"));
    const fencer = new DockerRuntimeFencer(
      key,
      new Map([[artifactHash, image]]),
      new FileFencingJournal(join(profile.directory, "fencing"), key),
      qualificationFencerTarget(),
    );
    const runtimeId = await fencer.runtimeId();
    const ca = await readFile(join(certificates.directory, "ca.crt"), "utf8");
    const cert = await readFile(join(certificates.directory, "server.crt"), "utf8");
    const tlsKey = await readFile(join(certificates.directory, "server.key"), "utf8");
    const credential = randomBytes(32).toString("hex");
    const digest = createHash("sha256").update(artifactHash).digest("hex");
    const bindings: RuntimeBinding[] = [];
    const receipts = new Map<string, RuntimeReceipt>();
    const agent = new Agent({ keepAlive: true, maxSockets: 2 });
    const closeAgent = startup.defer("agent_close", () => agent.destroy());
    let closing: Promise<void> | undefined;
    async function launch(
      recoveryProof?: RuntimeReceipt,
      additionalRecoveryProofs: readonly RuntimeReceipt[] = [],
    ) {
      if (
        additionalRecoveryProofs.length > 3 ||
        (!qualificationBarrier && additionalRecoveryProofs.length)
      ) {
        throw new Error("ADDITIONAL_PROVIDER_RECOVERY_IS_QUALIFICATION_ONLY");
      }
      const generation = randomUUID();
      const metricsCredential = randomBytes(32).toString("hex");
      const privateDirectory = resolve(".runtime/provider-components", generation);
      await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
      const signals = join(privateDirectory, "signals");
      await mkdir(signals, { mode: 0o700 });
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      assert.ok(uid && gid !== undefined);
      const args = [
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
        "192m",
        "--cpus",
        "1",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=16m",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--publish",
        "127.0.0.1::4433",
        ...(qualificationBarrier ? [] : ["--publish", "127.0.0.1::4437"]),
        "--workdir",
        artifact.production ? "/opt/pqe" : "/app",
        "--entrypoint",
        "node",
        ...(artifact.production
          ? []
          : [
              "--mount",
              `type=bind,src=${resolve("node_modules")},dst=/app/node_modules,readonly`,
              "--mount",
              `type=bind,src=${resolve("package.json")},dst=/app/package.json,readonly`,
            ]),
        "--mount",
        `type=bind,src=${privateDirectory},dst=/private,readonly`,
      ];
      if (qualificationBarrier) {
        args.push(
          "--mount",
          `type=bind,src=${resolve("src")},dst=/app/src,readonly`,
          "--mount",
          `type=bind,src=${resolve("tests/pro/provider-worker.ts")},dst=/app/tests/pro/provider-worker.ts,readonly`,
          "--mount",
          `type=bind,src=${signals},dst=/signals`,
        );
      } else if (!artifact.production) {
        args.push("--mount", `type=bind,src=${resolve("dist")},dst=/app/dist,readonly`);
      }
      let main = "dist/reference-provider/main.js";
      if (qualificationBarrier) {
        main = "tests/pro/provider-worker.ts";
      } else if (artifact.production) {
        main = "entrypoint.mjs";
      }
      args.push(
        image,
        ...(artifact.production ? runtimeNodeFlags("provider") : []),
        "--max-old-space-size=96",
        "--max-semi-space-size=4",
        main,
        "/private/config.json",
      );
      const containerId = (await execute("docker", args)).stdout.trim();
      const binding = { generation, runtimeId, containerId, artifactHash };
      bindings.push(binding);
      options.onCreated?.(binding);
      const store = {
        host: dbHost,
        port: 5432,
        database: profile.database,
        user: role.role,
        password: role.password,
        ca: await readFile(join(profile.directory, "ca.crt"), "utf8"),
        servername: "localhost",
        serverId: profile.id,
        providerId,
        owner: binding,
      };
      const common = {
        store,
        credential,
        destinations: options.destinations,
        ...(recoveryProof ? { recoveryProof } : {}),
      };
      const configuration = qualificationBarrier
        ? {
            ...common,
            publicKey: fencer.publicKey(),
            image,
            artifactHash,
            recoveryArtifacts,
            cert,
            key: tlsKey,
            digest,
            additionalRecoveryProofs,
            ...(options.blockProductId ? { blockProductId: options.blockProductId } : {}),
            ...(options.releaseBarrier ? { releaseBarrier: true } : {}),
            ...(options.cancellationBarrier ? { cancellationBarrier: true } : {}),
          }
        : {
            ...common,
            receiptVerification: {
              publicKey: fencer.publicKey(),
              artifacts: [{ hash: artifactHash, image }],
            },
            tls: { cert, key: tlsKey },
            listen: { host: "0.0.0.0", port: 4433 },
            conformanceDigest: digest,
            computationMs: 600,
            metrics: {
              credential: metricsCredential,
              listen: { host: "0.0.0.0", port: 4437 },
            },
          };
      await writeFile(join(privateDirectory, "config.json"), JSON.stringify(configuration), {
        flag: "wx",
        mode: 0o600,
      });
      await execute("docker", ["start", containerId]);
      const inspect = z
        .array(
          z.object({
            NetworkSettings: z.object({
              Ports: z.record(
                z.string(),
                z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
              ),
            }),
          }),
        )
        .parse(JSON.parse((await execute("docker", ["inspect", containerId])).stdout))[0];
      const port = inspect?.NetworkSettings.Ports["4433/tcp"]?.[0];
      assert.equal(port?.HostIp, "127.0.0.1");
      assert.ok(port && /^[0-9]+$/u.test(port.HostPort));
      const origin = `https://127.0.0.1:${port.HostPort}`;
      let metrics: { origin: string; credential: string; ca: string } | null = null;
      if (!qualificationBarrier) {
        const metricsPort = inspect?.NetworkSettings.Ports["4437/tcp"]?.[0];
        assert.equal(metricsPort?.HostIp, "127.0.0.1");
        assert.ok(metricsPort && /^[0-9]+$/u.test(metricsPort.HostPort));
        metrics = {
          origin: `https://127.0.0.1:${metricsPort.HostPort}`,
          credential: metricsCredential,
          ca,
        };
      }
      const call = (path: string, input?: unknown) =>
        boundedHttps({
          url: new URL(path, origin),
          ca,
          token: credential,
          method: input === undefined ? "GET" : "POST",
          ...(input === undefined ? {} : { input }),
          maxBytes: 65536,
          signal: new AbortController().signal,
          deadline: systemClock.now() + 1500,
          clock: systemClock,
          agent,
        });
      let ready = false;
      const evidenceFailures: unknown[] = [];
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          await call("/ready");
          ready = true;
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if (!ready && process.env.PQE_EVIDENCE_DIR) {
        const diagnostics: Record<string, unknown> = {
          version: 1,
          binding,
          observedAt: new Date().toISOString(),
          readinessAttempts: 60,
          rawLogsPersisted: false,
        };
        try {
          const state = await execute("docker", ["inspect", containerId], {
            timeout: 2000,
            maxBuffer: 65536,
          });
          diagnostics.state = z
            .array(
              z.object({
                Id: z.literal(containerId),
                State: z.object({
                  Running: z.boolean(),
                  OOMKilled: z.boolean(),
                  ExitCode: z.number().int(),
                  StartedAt: z.string().max(64),
                  FinishedAt: z.string().max(64),
                }),
              }),
            )
            .length(1)
            .parse(JSON.parse(state.stdout))[0]?.State;
          const logs = await execute("docker", ["logs", "--tail", "32", containerId], {
            timeout: 2000,
            maxBuffer: 32768,
          });
          diagnostics.logs = providerStartupLogEvidence(logs.stdout + logs.stderr);
        } catch {
          diagnostics.captureUnavailable = true;
        }
        try {
          await writeFile(
            join(process.env.PQE_EVIDENCE_DIR, `provider-startup-${generation}.json`),
            JSON.stringify(diagnostics, null, 2) + "\n",
            { flag: "wx", mode: 0o600 },
          );
        } catch (error) {
          evidenceFailures.push(error);
        }
      }
      try {
        assert.equal(ready, true, "Owned provider must become ready");
      } catch (error) {
        if (evidenceFailures.length) {
          throw new AggregateError(
            [error, ...evidenceFailures],
            "PROVIDER_STARTUP_EVIDENCE_FAILED",
            {
              cause: error,
            },
          );
        }
        throw error;
      }
      return { binding, origin, call, signals, metrics };
    }
    return {
      artifact: { ...artifact, artifactHash },
      providerId,
      ca,
      credential,
      digest,
      launch,
      admin,
      async fence(binding: RuntimeBinding) {
        const proof = await fencer.fence(binding);
        receipts.set(binding.generation, proof);
        return proof;
      },
      async stop(binding: RuntimeBinding) {
        await execute("docker", ["stop", "--time", "5", binding.containerId]);
      },
      close() {
        return (closing ??= (async () => {
          const failures = await attemptFixtureReleases([
            { stage: "agent_close", release: closeAgent },
            {
              stage: "provider_fencing",
              async release() {
                const failures: unknown[] = [];
                for (const binding of bindings) {
                  if (!receipts.has(binding.generation)) {
                    // Graceful stop stays best-effort; only a positive trusted fence confirms exit.
                    await execute("docker", ["stop", "--time", "5", binding.containerId]).catch(
                      () => undefined,
                    );
                    try {
                      const proof = await fencer.fence(binding);
                      receipts.set(binding.generation, proof);
                    } catch (error) {
                      failures.push(error);
                    }
                  }
                }
                if (failures.length) {
                  throw new AggregateError(failures, "PROVIDER_FIXTURE_FENCING_UNCONFIRMED");
                }
              },
            },
            { stage: "admin_close", release: closeAdmin },
          ]);
          if (failures.length) {
            throw new AggregateError(
              failures.map((failure) => failure.error),
              "PROVIDER_FIXTURE_FENCING_UNCONFIRMED",
            );
          }
        })());
      },
    };
  });
}
