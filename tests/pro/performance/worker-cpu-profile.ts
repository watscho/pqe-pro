import {
  executeQualificationFile as execute,
  qualificationDockerArguments,
} from "../../../scripts/qualification/docker-host.mjs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RuntimeBinding } from "../../../src/execution/application/distributed-ports.ts";

const maximumOutputBytes = 16 * 1024 * 1024 + 8192;
const maximumLineBytes = 16 * 1024 * 1024;
const workerIndexSchema = z.enum(["0", "1", "2"]);
const captureDurationSchema = z.union([z.literal(90000), z.literal(600000)]);
const bindingSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().regex(/^[a-f0-9-]{36}$/u),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
});

export function workerCpuSelection(mode: string, duration: number | undefined, raw: unknown) {
  if (raw === undefined) {
    return undefined;
  }

  if (
    mode !== "control-witness" ||
    (duration !== undefined && duration !== 120 && duration !== 600)
  ) {
    throw new Error("WORKER_CPU_REQUIRES_FIXED_CONTROL_DIAGNOSTIC");
  }

  return Number(workerIndexSchema.parse(raw));
}

export function workerCpuMaximumCaptureMs(duration: number | undefined): 90000 | 600000 {
  const selected = z
    .union([z.literal(120), z.literal(600)])
    .optional()
    .parse(duration);

  return selected === 600 ? 600000 : 90000;
}

export const expectedWorkerCpuArguments = Object.freeze([
  "--single-threaded",
  "--expose-gc",
  "--inspect=127.0.0.1:9229",
  "--import=/private/connection-timing-preload.mjs",
  "--max-old-space-size=320",
  "--max-semi-space-size=8",
  "entrypoint.mjs",
  "/private/config.json",
]);

export const expectedControlCpuArguments = Object.freeze([
  "--max-old-space-size=96",
  "--max-semi-space-size=4",
  "--single-threaded",
  "--inspect=127.0.0.1:9229",
  "entrypoint.mjs",
  "/private/config.json",
]);

export function validateWorkerCpuTarget(
  raw: unknown,
  binding: RuntimeBinding,
  image: string,
): void {
  validateCpuTarget(raw, binding, image, "worker");
}

export function validateControlCpuTarget(
  raw: unknown,
  binding: RuntimeBinding,
  image: string,
): void {
  validateCpuTarget(raw, binding, image, "control");
}

function validateCpuTarget(
  raw: unknown,
  binding: RuntimeBinding,
  image: string,
  role: "worker" | "control",
): void {
  bindingSchema.parse(binding);
  z.string()
    .regex(/^sha256:[a-f0-9]{64}$/u)
    .parse(image);

  const target = z
    .array(
      z.object({
        Id: z.literal(binding.containerId),
        Image: z.literal(image),
        Config: z.object({
          Entrypoint: z.tuple([z.literal("node")]),
          Cmd: z.array(z.string()),
          Labels: z.record(z.string(), z.string()),
        }),
        HostConfig: z.object({
          Memory: z.literal(role === "worker" ? 805306368 : 201326592),
          NanoCpus: z.literal(role === "worker" ? 1500000000 : 1000000000),
          ReadonlyRootfs: z.literal(true),
          PortBindings: z.record(
            z.string(),
            z.array(z.strictObject({ HostIp: z.literal("127.0.0.1"), HostPort: z.string() })),
          ),
        }),
        State: z.object({ Running: z.literal(true) }),
      }),
    )
    .length(1)
    .parse(raw)[0];

  if (
    target?.Config.Labels["org.pqe.project"] !== "progressive-query-engine" ||
    target.Config.Labels["org.pqe.role"] !== "pro-worker" ||
    target.Config.Labels["org.pqe.component"] !== (role === "control" ? "control" : undefined) ||
    target.Config.Labels["org.pqe.generation"] !== binding.generation ||
    target.Config.Labels["org.pqe.artifact"] !== binding.artifactHash ||
    JSON.stringify(target.Config.Cmd) !==
      JSON.stringify(
        role === "worker" ? expectedWorkerCpuArguments : expectedControlCpuArguments,
      ) ||
    JSON.stringify(Object.keys(target.HostConfig.PortBindings).sort()) !==
      (role === "worker" ? '["4434/tcp"]' : '["4435/tcp","4436/tcp"]')
  ) {
    throw new Error(
      role === "worker" ? "WORKER_CPU_TARGET_MISMATCH" : "CONTROL_CPU_TARGET_MISMATCH",
    );
  }
}

export interface CpuProfile {
  readonly completion: Promise<void>;
  stop(): void;
  finish(): Promise<void>;
}

/** One current worker; only local profiler commands, with raw output retained before validation. */
export async function startWorkerCpuProfile(options: {
  readonly binding: RuntimeBinding;
  readonly image: string;
  readonly outputPath: string;
  readonly maximumCaptureMs: 90000 | 600000;
}): Promise<CpuProfile> {
  return await startCpuProfile(options, "worker");
}

/** Same bounded transport, restricted to the current compiled coordinator and a 90-second cap. */
export async function startControlCpuProfile(options: {
  readonly binding: RuntimeBinding;
  readonly image: string;
  readonly outputPath: string;
}): Promise<CpuProfile> {
  return await startCpuProfile({ ...options, maximumCaptureMs: 90000 }, "control");
}

async function startCpuProfile(
  options: {
    readonly binding: RuntimeBinding;
    readonly image: string;
    readonly outputPath: string;
    readonly maximumCaptureMs: 90000 | 600000;
  },
  role: "worker" | "control",
): Promise<CpuProfile> {
  captureDurationSchema.parse(options.maximumCaptureMs);
  const runtime = await execute("docker", ["info", "--format", "{{.ID}}"], {
    timeout: 3000,
    maxBuffer: 4096,
  });

  if (runtime.stdout.trim() !== options.binding.runtimeId) {
    throw new Error("WORKER_CPU_RUNTIME_MISMATCH");
  }

  const inspected = await execute("docker", ["inspect", options.binding.containerId], {
    timeout: 3000,
    maxBuffer: 65536,
  });
  const rawTarget: unknown = JSON.parse(inspected.stdout);
  validateCpuTarget(rawTarget, options.binding, options.image, role);

  const source = await readFile(
    fileURLToPath(new URL("./worker-cpu-collector.mjs", import.meta.url)),
    "utf8",
  );
  const file = await open(options.outputPath, "wx+", 0o600);

  try {
    return await captureWorkerCpu(source, options.binding.containerId, file, {
      maximumCaptureMs: options.maximumCaptureMs,
      role,
      launch: (source, containerId, duration) =>
        spawnWorkerCpu(source, containerId, duration, role),
    });
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
}

function spawnWorkerCpu(
  source: string,
  containerId: string,
  maximumCaptureMs: 90000 | 600000,
  role: "worker" | "control" = "worker",
): ChildProcessWithoutNullStreams {
  let mode = maximumCaptureMs === 600000 ? "--native-worker-600" : "--native-worker";

  if (role === "control") {
    mode = "--native-control";
  }

  return spawn(
    "docker",
    qualificationDockerArguments([
      "exec",
      "--interactive",
      containerId,
      "node",
      "--input-type=module",
      "-e",
      source,
      "--",
      mode,
    ]),
    { stdio: ["pipe", "pipe", "pipe"] },
  );
}

export async function captureWorkerCpu(
  source: string,
  containerId: string,
  file: FileHandle,
  options: {
    readonly maximumCaptureMs?: 90000 | 600000;
    readonly role?: "worker" | "control";
    readonly launch?: (
      source: string,
      containerId: string,
      maximumCaptureMs: 90000 | 600000,
    ) => ChildProcessWithoutNullStreams;
  } = {},
): Promise<CpuProfile> {
  const maximumCaptureMs = options.maximumCaptureMs ?? 90000;
  const role = options.role ?? "worker";
  const launch =
    options.launch ??
    ((source, containerId, duration) => spawnWorkerCpu(source, containerId, duration, role));
  captureDurationSchema.parse(maximumCaptureMs);

  if (role === "control" && maximumCaptureMs !== 90000) {
    throw new Error("CONTROL_CPU_CAPTURE_DURATION");
  }
  const child = launch(source, containerId, maximumCaptureMs);
  let bytes = 0;
  let firstLine = "";
  let stderr = "";
  let failure: Error | undefined;
  let writes = Promise.resolve();
  let stopping = false;
  let closed = false;
  let resolveStarted: () => void = () => undefined;
  let rejectStarted: (error: Error) => void = () => undefined;
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  // Start rejection remains observed even if the child closes before its caller awaits it.
  void started.catch(() => undefined);

  const stop = () => {
    if (!stopping && !closed) {
      stopping = true;
      child.stdin.end("stop\n");
    }
  };
  const fail = (error: Error) => {
    failure ??= error;
    rejectStarted(error);
    stop();
  };
  const startTimer = setTimeout(() => fail(new Error("WORKER_CPU_START_TIMEOUT")), 10000);
  child.once("error", () => fail(new Error("WORKER_CPU_CHILD_START_FAILED")));
  child.stdin.once("error", () => fail(new Error("WORKER_CPU_CHILD_INPUT_FAILED")));
  child.stderr.on("data", (chunk: Buffer) => {
    if (Buffer.byteLength(stderr) + chunk.byteLength <= 4096) {
      stderr += chunk.toString("utf8");
    }

    fail(new Error("WORKER_CPU_CHILD_STDERR"));
  });
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.byteLength;

    if (bytes > maximumOutputBytes) {
      fail(new Error("WORKER_CPU_OUTPUT_BOUND"));
      return;
    }

    writes = writes
      .then(async () => {
        await file.writeFile(chunk);
      })
      .catch(() => fail(new Error("WORKER_CPU_RETENTION_FAILED")));

    if (firstLine.includes("\n")) {
      return;
    }

    firstLine += chunk.toString("utf8");
    const newline = firstLine.indexOf("\n");

    if ((newline < 0 && firstLine.length > 4096) || newline > 4096) {
      fail(new Error("WORKER_CPU_START_RECORD_BOUND"));
      return;
    }

    if (newline >= 0) {
      try {
        const record: unknown = JSON.parse(firstLine.slice(0, newline));
        z.object({ type: z.literal(`${role}_cpu_started`) }).parse(record);
        firstLine = firstLine.slice(0, newline + 1);
        clearTimeout(startTimer);
        resolveStarted();
      } catch {
        fail(new Error("WORKER_CPU_START_RECORD_INVALID"));
      }
    }
  });
  const exit = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("close", (code, signal) => {
      closed = true;
      clearTimeout(startTimer);
      rejectStarted(new Error("WORKER_CPU_CHILD_CLOSED_BEFORE_START"));
      resolve({ code, signal });
    });
  });
  const completion = (async () => {
    const result = await exit;

    try {
      await writes;
      await file.sync();
      // The original semantic profile stays on disk even if validation or exit checks fail.
      const raw = Buffer.alloc(Math.min(bytes, maximumOutputBytes));
      let offset = 0;

      while (offset < raw.byteLength) {
        const read = await file.read(raw, offset, raw.byteLength - offset, offset);

        if (read.bytesRead === 0) {
          throw new Error("WORKER_CPU_RETENTION_INCOMPLETE");
        }

        offset += read.bytesRead;
      }

      validateWorkerCpuOutput(raw, role);

      if (result.code !== 0 || result.signal !== null || stderr || failure) {
        throw failure ?? new Error("WORKER_CPU_CHILD_FAILED");
      }
    } finally {
      await file.close();
    }
  })();
  void completion.catch(() => undefined);

  try {
    await started;
  } catch (error) {
    stop();
    await completion.catch(() => undefined);
    throw error;
  }

  return Object.freeze({
    completion,
    stop,
    async finish() {
      stop();
      await completion;
    },
  });
}

export function validateWorkerCpuOutput(raw: Buffer, role: "worker" | "control" = "worker"): void {
  if (raw.byteLength > maximumOutputBytes || raw.byteLength === 0 || raw.at(-1) !== 10) {
    throw new Error("WORKER_CPU_OUTPUT_FRAME");
  }

  const lines = raw.toString("utf8").trimEnd().split("\n");

  if (lines.length !== 3 || lines.some((line) => Buffer.byteLength(line) > maximumLineBytes)) {
    throw new Error("WORKER_CPU_OUTPUT_FRAME");
  }

  const records: unknown[] = lines.map((line): unknown => JSON.parse(line));
  z.object({ type: z.literal(`${role}_cpu_started`) }).parse(records[0]);
  const captured = z
    .object({
      type: z.literal(`${role}_cpu_profile`),
      ...(role === "control" ? { reason: z.literal("supervisor") } : {}),
      profile: z.object({
        startTime: z.number(),
        endTime: z.number(),
        nodes: z
          .array(
            z.object({
              id: z.number().int().positive(),
              callFrame: z.object({ functionName: z.string(), url: z.string() }),
            }),
          )
          .max(32768),
        samples: z.array(z.number().int().positive()).nonempty().max(150000),
        timeDeltas: z.array(z.number().int().nonnegative()).max(150000),
      }),
    })
    .parse(records[1]);
  const profile = captured.profile;
  const ids = new Set(profile.nodes.map((node) => node.id));

  if (
    profile.endTime < profile.startTime ||
    profile.samples.length !== profile.timeDeltas.length ||
    ids.size !== profile.nodes.length ||
    profile.samples.some((id) => !ids.has(id))
  ) {
    throw new Error("WORKER_CPU_PROFILE_INVALID");
  }
  z.object({
    type: z.literal(`${role}_cpu_result`),
    ok: z.literal(true),
    retainedProfile: z.literal(true),
    validation: z.object({ valid: z.literal(true) }),
  }).parse(records[2]);
}
