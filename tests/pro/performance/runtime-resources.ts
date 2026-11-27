import { executeQualificationFile as execute } from "../../../scripts/qualification/docker-host.mjs";
import { z } from "zod";
import { runtimeBootSchema } from "../../../src/execution/domain/control-contracts.ts";

const counter = z.string().regex(/^(?:0|[1-9][0-9]{0,29})$/u);
const image = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const binding = runtimeBootSchema.omit({ bootId: true });
export const runtimeResourceTargetSchema = z.strictObject({
  role: z.enum(["worker", "control", "provider"]),
  binding,
  image,
});
export type RuntimeResourceTarget = z.infer<typeof runtimeResourceTargetSchema>;

const targetsSchema = z
  .array(runtimeResourceTargetSchema)
  .length(5)
  .superRefine((targets, context) => {
    if (
      new Set(targets.map((target) => target.binding.containerId)).size !== targets.length ||
      new Set(targets.map((target) => target.binding.generation)).size !== targets.length ||
      new Set(targets.map((target) => target.binding.runtimeId)).size !== 1 ||
      targets.filter((target) => target.role === "worker").length !== 3 ||
      targets.filter((target) => target.role === "control").length !== 1 ||
      targets.filter((target) => target.role === "provider").length !== 1
    ) {
      context.addIssue({ code: "custom", message: "Runtime resource target scope mismatch" });
    }
  });

const countersSchema = z.strictObject({
  "cpu.usage_usec": counter,
  "cpu.user_usec": counter,
  "cpu.system_usec": counter,
  "cpu.nr_periods": counter,
  "cpu.nr_throttled": counter,
  "cpu.throttled_usec": counter,
  "events.low": counter,
  "events.high": counter,
  "events.max": counter,
  "events.oom": counter,
  "events.oom_kill": counter,
  "memory.pgfault": counter,
  "memory.pgmajfault": counter,
});

export function parseRuntimeResourceCounters(raw: string) {
  if (Buffer.byteLength(raw) > 4096 || !raw.endsWith("\n")) {
    throw new Error("RUNTIME_RESOURCE_COUNTER_FRAME");
  }

  const values: Record<string, string> = {};
  for (const line of raw.slice(0, -1).split("\n")) {
    const match = /^([a-z_.]+) (0|[1-9][0-9]{0,29})$/u.exec(line);
    const key = match?.[1];
    const value = match?.[2];
    if (!key || value === undefined || Object.hasOwn(values, key)) {
      throw new Error("RUNTIME_RESOURCE_COUNTER_FRAME");
    }

    values[key] = value;
  }

  return countersSchema.parse(values);
}

const inspectSchema = z
  .array(
    z.object({
      Id: binding.shape.containerId,
      Image: image,
      Config: z.object({ Labels: z.record(z.string(), z.string()) }),
      State: z.object({ Running: z.literal(true) }),
    }),
  )
  .length(1);

const readCounters = `set -eu
while read -r key value rest; do
  case "$key" in usage_usec|user_usec|system_usec|nr_periods|nr_throttled|throttled_usec)
    printf 'cpu.%s %s\\n' "$key" "$value";; esac
done < /sys/fs/cgroup/cpu.stat
while read -r key value rest; do
  case "$key" in low|high|max|oom|oom_kill)
    printf 'events.%s %s\\n' "$key" "$value";; esac
done < /sys/fs/cgroup/memory.events
while read -r key value rest; do
  case "$key" in pgfault|pgmajfault)
    printf 'memory.%s %s\\n' "$key" "$value";; esac
done < /sys/fs/cgroup/memory.stat`;

type DockerRead = (args: readonly string[]) => Promise<string>;
type ResourceObservation = RuntimeResourceTarget &
  (
    | { readonly status: "captured"; readonly counters: z.infer<typeof countersSchema> }
    | { readonly status: "unavailable"; readonly unavailableAt: "runtime_lookup" | "target_read" }
  );
async function dockerRead(args: readonly string[]) {
  return (await execute("docker", [...args], { timeout: 2000, maxBuffer: 32768 })).stdout;
}

/** Boundary-only evidence: no active observer, new source connection or release inference. */
export async function captureRuntimeResourceBoundary(
  rawTargets: readonly RuntimeResourceTarget[],
  stage: "before_active" | "after_failure" | "after_active",
  read: DockerRead = dockerRead,
) {
  const targets = targetsSchema.parse(rawTargets);
  const started = performance.now();
  const record = (observations: readonly ResourceObservation[]) => ({
    type: "runtime_resource_boundary" as const,
    stage,
    recordedAtUnixMs: Date.now(),
    elapsedMs: performance.now() - started,
    scope:
      "Cumulative application cgroup counters; exec probe is included; no source settlement inference",
    observations,
  });
  let runtime: string;

  try {
    runtime = (await read(["info", "--format", "{{.ID}}"])).trim();
  } catch {
    return record(
      targets.map((target) => ({
        ...target,
        status: "unavailable",
        unavailableAt: "runtime_lookup",
      })),
    );
  }

  if (runtime !== targets[0]?.binding.runtimeId) {
    throw new Error("RUNTIME_RESOURCE_DAEMON_MISMATCH");
  }

  const observations = await Promise.all(
    targets.map(async (target): Promise<ResourceObservation> => {
      try {
        const raw: unknown = JSON.parse(await read(["inspect", target.binding.containerId]));
        const actual = inspectSchema.parse(raw)[0];
        if (
          actual?.Id !== target.binding.containerId ||
          actual.Image !== target.image ||
          actual.Config.Labels["org.pqe.project"] !== "progressive-query-engine" ||
          actual.Config.Labels["org.pqe.role"] !== "pro-worker" ||
          actual.Config.Labels["org.pqe.generation"] !== target.binding.generation ||
          actual.Config.Labels["org.pqe.artifact"] !== target.binding.artifactHash ||
          (target.role === "control" && actual.Config.Labels["org.pqe.component"] !== "control")
        ) {
          throw new Error("RUNTIME_RESOURCE_BINDING_MISMATCH");
        }

        const counters = parseRuntimeResourceCounters(
          await read(["exec", target.binding.containerId, "/bin/sh", "-c", readCounters]),
        );
        return { ...target, status: "captured", counters };
      } catch {
        return { ...target, status: "unavailable", unavailableAt: "target_read" };
      }
    }),
  );

  return record(observations);
}
