import assert from "node:assert/strict";
import test from "node:test";
import {
  captureRuntimeResourceBoundary,
  parseRuntimeResourceCounters,
  type RuntimeResourceTarget,
} from "./performance/runtime-resources.ts";

const runtimeId = "runtime-test";
const roles = ["worker", "worker", "worker", "control", "provider"] as const;
const targets: RuntimeResourceTarget[] = roles.map((role, index) => ({
  role,
  image: `sha256:${"a".repeat(64)}`,
  binding: {
    generation: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    runtimeId,
    containerId: String(index + 1).repeat(64),
    artifactHash: "b".repeat(64),
  },
}));
const keys = [
  "cpu.usage_usec",
  "cpu.user_usec",
  "cpu.system_usec",
  "cpu.nr_periods",
  "cpu.nr_throttled",
  "cpu.throttled_usec",
  "events.low",
  "events.high",
  "events.max",
  "events.oom",
  "events.oom_kill",
  "memory.pgfault",
  "memory.pgmajfault",
];
const counters = keys.map((key) => `${key} 0`).join("\n") + "\n";

function reader(change?: (actual: Record<string, unknown>) => void) {
  const recorded: string[][] = [];
  async function read(args: readonly string[]) {
    recorded.push([...args]);
    if (args[0] === "info") {
      return runtimeId + "\n";
    }
    const target = targets.find((value) => value.binding.containerId === args[1]);
    assert.ok(target);
    if (args[0] === "inspect") {
      const actual = {
        Id: target.binding.containerId,
        Image: target.image,
        Config: {
          Labels: {
            "org.pqe.project": "progressive-query-engine",
            "org.pqe.role": "pro-worker",
            "org.pqe.generation": target.binding.generation,
            "org.pqe.artifact": target.binding.artifactHash,
            ...(target.role === "control" ? { "org.pqe.component": "control" } : {}),
          },
        },
        State: { Running: true },
      };
      change?.(actual);
      return JSON.stringify([actual]);
    }

    assert.equal(args[0], "exec");
    assert.deepEqual(args.slice(2, 4), ["/bin/sh", "-c"]);
    return counters;
  }

  return { read, calls: recorded };
}

await test("Runtime boundaries preserve exact counters and verify every actor before read-only exec", async () => {
  const docker = reader();
  const result = await captureRuntimeResourceBoundary(targets, "before_active", docker.read);
  assert.equal(result.observations.length, 5);
  assert.ok(result.observations.every((value) => value.status === "captured"));
  assert.equal(docker.calls.filter((args) => args[0] === "exec").length, 5);
  assert.ok(docker.calls.every((args) => ["info", "inspect", "exec"].includes(args[0] ?? "")));
  assert.equal(
    parseRuntimeResourceCounters(
      counters.replace("cpu.usage_usec 0", "cpu.usage_usec 9007199254740993"),
    )["cpu.usage_usec"],
    "9007199254740993",
  );
});

for (const name of ["duplicate", "overflow", "missing", "unknown", "truncated"] as const) {
  await test(`Runtime resource counters reject ${name} frames atomically`, () => {
    const invalid = {
      duplicate: counters + "cpu.nr_periods 1\n",
      overflow: counters.replace("cpu.usage_usec 0", `cpu.usage_usec ${"9".repeat(31)}`),
      missing: counters.replace("events.oom 0\n", ""),
      unknown: counters + "private.secret 1\n",
      truncated: counters.slice(0, -1),
    }[name];
    assert.throws(() => parseRuntimeResourceCounters(invalid));
  });
}

await test("Duplicate runtime targets fail before any Docker call", async () => {
  let calls = 0;
  const first = targets[0];
  assert.ok(first);
  await assert.rejects(
    captureRuntimeResourceBoundary([...targets.slice(0, 4), first], "before_active", async () => {
      calls++;
      return "";
    }),
  );
  assert.equal(calls, 0);
});

await test("Foreign images remain unknown and are never exec targets", async () => {
  const docker = reader((actual) => {
    actual.Image = `sha256:${"c".repeat(64)}`;
  });
  const result = await captureRuntimeResourceBoundary(targets, "after_failure", docker.read);
  assert.ok(result.observations.every((value) => value.status === "unavailable"));
  assert.equal(docker.calls.filter((args) => args[0] === "exec").length, 0);
});

await test("Foreign Docker runtime fails before inspect or exec", async () => {
  const calls: string[][] = [];
  await assert.rejects(
    captureRuntimeResourceBoundary(targets, "before_active", async (args) => {
      calls.push([...args]);
      return "foreign-runtime\n";
    }),
    /RUNTIME_RESOURCE_DAEMON_MISMATCH/u,
  );
  assert.deepEqual(calls, [["info", "--format", "{{.ID}}"]]);
});

await test("Unavailable runtime lookup produces explicit unknown counters without retrying or masking finalization", async () => {
  const calls: string[][] = [];
  const result = await captureRuntimeResourceBoundary(targets, "after_active", async (args) => {
    calls.push([...args]);
    throw new Error("private-fixture-token");
  });

  assert.equal(result.stage, "after_active");
  assert.equal(result.observations.length, 5);
  assert.ok(
    result.observations.every(
      (value) => value.status === "unavailable" && value.unavailableAt === "runtime_lookup",
    ),
  );
  assert.ok(result.observations.every((value) => !Object.hasOwn(value, "counters")));
  assert.equal(JSON.stringify(result).includes("private-fixture-token"), false);
  assert.deepEqual(calls, [["info", "--format", "{{.ID}}"]]);
});

await test("Empty runtime identity remains a guard failure before actor access", async () => {
  const calls: string[][] = [];

  await assert.rejects(
    captureRuntimeResourceBoundary(targets, "after_active", async (args) => {
      calls.push([...args]);
      return "\n";
    }),
    /RUNTIME_RESOURCE_DAEMON_MISMATCH/u,
  );

  assert.deepEqual(calls, [["info", "--format", "{{.ID}}"]]);
});

await test("One failed actor read retains the other captures and identifies its unavailable boundary", async () => {
  const docker = reader();
  const first = targets[0];
  assert.ok(first);
  const result = await captureRuntimeResourceBoundary(targets, "after_active", async (args) => {
    if (args[0] === "inspect" && args[1] === first.binding.containerId) {
      throw new Error("fixture-inspect-failure");
    }

    return await docker.read(args);
  });

  const unavailable = result.observations.filter((value) => value.status === "unavailable");
  assert.equal(unavailable.length, 1);
  assert.ok(unavailable.every((value) => value.unavailableAt === "target_read"));
  assert.equal(result.observations.filter((value) => value.status === "captured").length, 4);
  assert.equal(docker.calls.filter((args) => args[0] === "exec").length, 4);
});
