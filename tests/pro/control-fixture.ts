import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import type {
  AuthorityToken,
  RuntimeBinding,
} from "../../src/execution/application/distributed-ports.ts";
import type { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { guardProfile, connectionConfig } from "./profiles.mjs";
import { controlConfig } from "./config.ts";
import {
  cpuProfilingFlags,
  controlCpuInspectorFlags,
  controllerStartupLine,
  profilingStartupLogBytes,
} from "./runtime-profiling.ts";
import { referenceNodeImage } from "./artifact-fixture.ts";
import { rawHttps } from "./http-client.ts";
import type { RuntimeArtifact } from "./runtime-artifacts.ts";
import { runtimeNodeFlags } from "../../scripts/qualification/runtime-node-policy.mjs";

const networkSchema = z
  .array(
    z.object({
      NetworkSettings: z.object({
        Networks: z.record(z.string(), z.object({ IPAddress: z.string() })),
      }),
    }),
  )
  .length(1);
const portsSchema = z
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
  .length(1);
const authoritySchema = z.strictObject({
  owner: z.uuid(),
  epoch: z.string().regex(/^[1-9][0-9]*$/u),
});
const backendSchema = z.object({
  pid: z.number().int().positive(),
  started: z.string(),
  role: z.string(),
});

interface Controller {
  readonly binding: RuntimeBinding;
  readonly origin: string;
  readonly port: number;
  readonly token: AuthorityToken;
  readonly role: string;
  readonly metrics: { readonly origin: string; readonly credential: string; readonly ca: string };
  backends: readonly z.infer<typeof backendSchema>[];
  stopped: boolean;
}

/** Two fixed role slots, no automatic role reuse, no Docker/signing access inside the controller. */
export async function controlFixture(
  defaultArtifactHash: string,
  fencer: DockerRuntimeFencer,
  options: {
    readonly servers: readonly string[];
    readonly artifact?: RuntimeArtifact;
    readonly acceptedArtifacts?: readonly RuntimeArtifact[];
    readonly cpuProfiling?: boolean;
    readonly controlCpuProfiling?: boolean;
    readonly cpuExperiment?: "single_threaded_v8" | "background_v8";
  },
) {
  const artifact = options.artifact ?? {
    artifactHash: defaultArtifactHash,
    image: referenceNodeImage,
    production: false,
  };
  const image = artifact.image;

  if ((options.cpuProfiling || options.controlCpuProfiling) && !artifact.production) {
    throw new Error("CPU_PROFILING_REQUIRES_PRODUCTION_CONTROL_IMAGE");
  }

  if (
    options.controlCpuProfiling &&
    (options.cpuProfiling || options.cpuExperiment !== undefined)
  ) {
    throw new Error("CONTROL_CPU_CANNOT_COMBINE_PROFILERS_OR_EXPERIMENTS");
  }

  if (
    options.cpuExperiment !== undefined &&
    (!["single_threaded_v8", "background_v8"].includes(options.cpuExperiment) ||
      !artifact.production)
  ) {
    throw new Error("CPU_EXPERIMENT_REQUIRES_PRODUCTION_CONTROL_IMAGE");
  }

  // Explicit legacy selection belongs only to private A/B diagnostics.
  const nodeFlags =
    artifact.production && options.cpuExperiment !== "background_v8"
      ? runtimeNodeFlags("control")
      : [];

  const artifactHash = artifact.artifactHash;
  const profile = await guardProfile("control");
  const config = await controlConfig();
  const raw: unknown = JSON.parse(
    (await execute("docker", ["inspect", profile.containerId])).stdout,
  );
  const networks = networkSchema.parse(raw)[0]?.NetworkSettings.Networks ?? {};
  const host = Object.values(networks).find((network) => network.IPAddress)?.IPAddress;
  assert.ok(host);
  const tls = {
    cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
    key: await readFile(join(profile.directory, "server.key"), "utf8"),
  };
  const runtimeId = await fencer.runtimeId();
  const observer = new Client(await connectionConfig("control", "pqe_pro_owner"));
  await observer.connect();
  const controllers: Controller[] = [];
  const pending = new Map<string, { binding: RuntimeBinding; role: string }>();
  const usedSlots = new Set<number>();

  async function launch(slot: 1 | 2, port?: number): Promise<Controller> {
    assert.equal(
      usedSlots.has(slot),
      false,
      "A controller slot is not recycled inside a fault run",
    );
    usedSlots.add(slot);
    const role = `pqe_control_writer_${slot}`;
    const previous = await observer.query<Record<string, unknown>>({
      text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE usename=$1",
      values: [role],
    });
    assert.equal(previous.rows[0]?.count, 0, "No previous actor may occupy this fixed role slot");
    const generation = randomUUID();
    const metricsCredential = randomBytes(32).toString("hex");
    const directory = resolve(".runtime/control-components", generation);
    await mkdir(directory, { recursive: true, mode: 0o700 });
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
        "org.pqe.component=control",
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
        `127.0.0.1:${port ?? ""}:4435`,
        "--publish",
        "127.0.0.1::4436",
        "--workdir",
        artifact.production ? "/opt/pqe" : "/app",
        "--entrypoint",
        "node",
        ...(artifact.production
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
        "--max-old-space-size=96",
        "--max-semi-space-size=4",
        ...nodeFlags,
        ...(options.cpuProfiling ? cpuProfilingFlags : []),
        ...(options.controlCpuProfiling ? controlCpuInspectorFlags : []),
        artifact.production ? "entrypoint.mjs" : "dist/reference-control/main.js",
        "/private/config.json",
      ])
    ).stdout.trim();
    const binding = { generation, runtimeId, containerId, artifactHash };
    pending.set(containerId, { binding, role });
    await writeFile(join(directory, "binding.json"), JSON.stringify(binding), {
      flag: "wx",
      mode: 0o600,
    });
    await writeFile(
      join(directory, "config.json"),
      JSON.stringify({
        store: { ...(await controlConfig(slot)), host, port: 5432 },
        receiptVerification: {
          publicKey: fencer.publicKey(),
          artifacts: (options.acceptedArtifacts ?? [artifact]).map((entry) => ({
            hash: entry.artifactHash,
            image: entry.image,
          })),
        },
        tls,
        listen: { host: "0.0.0.0", port: 4435 },
        metrics: {
          credential: metricsCredential,
          listen: { host: "0.0.0.0", port: 4436 },
          servers: options.servers,
        },
      }),
      { flag: "wx", mode: 0o600 },
    );
    await execute("docker", ["start", containerId]);
    const inspected: unknown = JSON.parse(
      (await execute("docker", ["inspect", containerId])).stdout,
    );
    const mapping = portsSchema.parse(inspected)[0]?.NetworkSettings.Ports["4435/tcp"]?.[0];
    const metricsMapping = portsSchema.parse(inspected)[0]?.NetworkSettings.Ports["4436/tcp"]?.[0];
    const target = z
      .array(
        z.object({
          Id: z.literal(containerId),
          Image: z.literal(image),
          Config: z.object({ Labels: z.record(z.string(), z.string()) }),
          State: z.object({ Running: z.literal(true) }),
        }),
      )
      .length(1)
      .parse(inspected)[0];
    assert.equal(target?.Config.Labels["org.pqe.project"], "progressive-query-engine");
    assert.equal(target?.Config.Labels["org.pqe.generation"], generation);
    assert.equal(target?.Config.Labels["org.pqe.artifact"], artifactHash);
    assert.equal(mapping?.HostIp, "127.0.0.1");
    assert.ok(mapping);
    assert.equal(metricsMapping?.HostIp, "127.0.0.1");
    assert.ok(metricsMapping && /^[0-9]+$/u.test(metricsMapping.HostPort));
    const origin = `https://127.0.0.1:${mapping.HostPort}`;
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const result = await rawHttps(origin, "/ready", config.ca);
        ready = result.status === 200;
        if (ready) {
          break;
        }
      } catch {
        /* Wait only for this owned controller's bounded startup. */
      }
      await setTimeout(50);
    }
    assert.equal(ready, true, "Owned compiled controller must win its explicit election");
    const output = await execute(
      "docker",
      ["logs", containerId],
      options.cpuProfiling ? { maxBuffer: profilingStartupLogBytes } : {},
    );
    const log = controllerStartupLine(output.stdout, options.cpuProfiling ?? false);
    const record = z
      .object({ role: z.literal("pqe-reference-control"), authority: authoritySchema })
      .parse(JSON.parse(log));
    const current = authoritySchema.parse(
      (
        await observer.query<Record<string, unknown>>(
          "SELECT owner::text,epoch::text FROM pqe_control.authority WHERE singleton",
        )
      ).rows[0],
    );
    assert.deepEqual(record.authority, current);
    const backends = z.array(backendSchema).parse(
      (
        await observer.query<Record<string, unknown>>({
          text: "SELECT pid,backend_start::text AS started,usename AS role FROM pg_stat_activity WHERE usename=$1 AND application_name='pqe.pro.control'",
          values: [role],
        })
      ).rows,
    );
    assert.equal(
      backends.length,
      1,
      "Idle startup uses one positively identified control connection",
    );
    const controller = {
      binding,
      origin,
      port: Number(mapping.HostPort),
      token: current,
      role,
      metrics: {
        origin: `https://127.0.0.1:${metricsMapping.HostPort}`,
        credential: metricsCredential,
        ca: config.ca,
      },
      backends,
      stopped: false,
    };
    controllers.push(controller);
    pending.delete(containerId);
    return controller;
  }

  async function fence(controller: Controller, graceful = false) {
    const original = z.array(backendSchema).parse(
      (
        await observer.query<Record<string, unknown>>({
          text: "SELECT pid,backend_start::text AS started,usename AS role FROM pg_stat_activity WHERE usename=$1 AND application_name='pqe.pro.control'",
          values: [controller.role],
        })
      ).rows,
    );
    assert.ok(original.length <= 2, "The captured controller role cannot exceed its fixed pool");
    controller.backends = [...controller.backends, ...original].filter(
      (backend, index, all) =>
        all.findIndex(
          (candidate) => candidate.pid === backend.pid && candidate.started === backend.started,
        ) === index,
    );
    if (graceful) {
      await execute("docker", ["stop", "--time", "5", controller.binding.containerId]);
    }
    const receipt = await fencer.fence(controller.binding);
    const remaining = await observer.query<Record<string, unknown>>({
      text: "WITH original AS(SELECT unnest($1::integer[]) AS pid,unnest($2::text[])::timestamptz AS started) SELECT count(*)::integer AS count FROM pg_stat_activity a JOIN original o ON o.pid=a.pid AND o.started=a.backend_start",
      values: [
        controller.backends.map((backend) => backend.pid),
        controller.backends.map((backend) => backend.started),
      ],
    });
    assert.equal(
      remaining.rows[0]?.count,
      0,
      "Each original control backend must be positively absent after runtime fencing",
    );
    const roleRemaining = (
      await observer.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE usename=$1 AND datname=$2",
        values: [controller.role, profile.database],
      })
    ).rows[0]?.count;
    assert.equal(
      roleRemaining,
      0,
      "The dedicated role slot must have no unidentified replacement session",
    );
    controller.stopped = true;
    return receipt;
  }

  return {
    launch,
    fence,
    async crash(controller: Controller) {
      assert.ok(
        controllers.includes(controller),
        "Only this fixture's positively identified actor is a crash target",
      );
      assert.equal(controller.stopped, false);
      // Kill before collecting the slower receipt/DB-absence evidence; fixed business deadlines continue unchanged.
      await execute("docker", ["kill", "--signal", "KILL", controller.binding.containerId]);
      return await fence(controller);
    },
    observer,
    ca: config.ca,
    async close() {
      try {
        for (const controller of controllers) {
          if (!controller.stopped) {
            await fence(controller, true);
          }
        }
        for (const actor of pending.values()) {
          const state = z
            .array(
              z.object({
                Id: z.literal(actor.binding.containerId),
                Image: z.literal(image),
                Config: z.object({ Labels: z.record(z.string(), z.string()) }),
                State: z.object({
                  Status: z.string(),
                  Running: z.boolean(),
                  StartedAt: z.string(),
                }),
              }),
            )
            .length(1)
            .parse(
              JSON.parse((await execute("docker", ["inspect", actor.binding.containerId])).stdout),
            )[0];
          assert.ok(state);
          assert.equal(state.Config.Labels["org.pqe.project"], "progressive-query-engine");
          assert.equal(state.Config.Labels["org.pqe.generation"], actor.binding.generation);
          assert.equal(state.Config.Labels["org.pqe.artifact"], artifactHash);
          if (
            state.State.Status === "created" &&
            !state.State.Running &&
            /^0001-01-01T00:00:00(?:\.0+)?Z$/u.test(state.State.StartedAt)
          ) {
            // No start or role-slot reuse follows this verified never-started fixture removal.
            await execute("docker", ["rm", actor.binding.containerId]);
          } else {
            await fencer.fence(actor.binding);
          }
          const remaining = (
            await observer.query<Record<string, unknown>>({
              text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE usename=$1 AND datname=$2",
              values: [actor.role, profile.database],
            })
          ).rows[0]?.count;
          assert.equal(remaining, 0);
          pending.delete(actor.binding.containerId);
        }
      } finally {
        await observer.end();
      }
    },
  };
}
