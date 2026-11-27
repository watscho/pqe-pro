import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  captureWorkerCpu,
  expectedWorkerCpuArguments,
  expectedControlCpuArguments,
  validateWorkerCpuOutput,
  validateWorkerCpuTarget,
  validateControlCpuTarget,
  workerCpuMaximumCaptureMs,
  workerCpuSelection,
} from "./pro/performance/worker-cpu-profile.ts";

const binding = {
  generation: "11111111-1111-4111-8111-111111111111",
  runtimeId: "22222222-2222-4222-8222-222222222222",
  containerId: "c".repeat(64),
  artifactHash: "a".repeat(64),
};
const image = `sha256:${"b".repeat(64)}`;

function target() {
  return {
    Id: binding.containerId,
    Image: image,
    Config: {
      Entrypoint: ["node"],
      Cmd: [...expectedWorkerCpuArguments],
      Labels: {
        "org.pqe.project": "progressive-query-engine",
        "org.pqe.role": "pro-worker",
        "org.pqe.generation": binding.generation,
        "org.pqe.artifact": binding.artifactHash,
      },
    },
    HostConfig: {
      Memory: 805306368,
      NanoCpus: 1500000000,
      ReadonlyRootfs: true,
      PortBindings: { "4434/tcp": [{ HostIp: "127.0.0.1", HostPort: "49152" }] },
    },
    State: { Running: true },
  };
}

function records(role: "worker" | "control" = "worker") {
  return [
    { type: `${role}_cpu_started`, wallMs: 1000 },
    {
      type: `${role}_cpu_profile`,
      reason: "supervisor",
      profile: {
        startTime: 1,
        endTime: 10001,
        nodes: [
          {
            id: 1,
            callFrame: { functionName: "boundedWork", url: "file:///opt/pqe/entrypoint.mjs" },
          },
        ],
        samples: [1, 1],
        timeDeltas: [5000, 5000],
      },
    },
    { type: `${role}_cpu_result`, ok: true, retainedProfile: true, validation: { valid: true } },
  ];
}

function wire(value: readonly unknown[]): Buffer {
  return Buffer.from(value.map((record) => JSON.stringify(record) + "\n").join(""));
}

await test("Control CPU target cannot borrow worker identity, capacity or a published inspector", () => {
  function controlTarget() {
    const worker = target();
    return {
      ...worker,
      Config: {
        ...worker.Config,
        Cmd: [...expectedControlCpuArguments],
        Labels: { ...worker.Config.Labels, "org.pqe.component": "control" },
      },
      HostConfig: {
        ...worker.HostConfig,
        Memory: 201326592,
        NanoCpus: 1000000000,
        PortBindings: {
          "4435/tcp": [{ HostIp: "127.0.0.1", HostPort: "49153" }],
          "4436/tcp": [{ HostIp: "127.0.0.1", HostPort: "49154" }],
        },
      },
    };
  }

  validateControlCpuTarget([controlTarget()], binding, image);
  assert.throws(() => validateControlCpuTarget([target()], binding, image));
  assert.throws(() => validateWorkerCpuTarget([controlTarget()], binding, image));

  for (const change of [
    (value: ReturnType<typeof controlTarget>) => {
      value.Id = "d".repeat(64);
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.Image = `sha256:${"d".repeat(64)}`;
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.Config.Labels["org.pqe.component"] = "provider";
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.Config.Labels["org.pqe.generation"] = "foreign";
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.Config.Cmd = [...expectedWorkerCpuArguments];
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.HostConfig.Memory++;
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.HostConfig.NanoCpus++;
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.HostConfig.ReadonlyRootfs = false;
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.HostConfig.PortBindings["4435/tcp"][0] = { HostIp: "0.0.0.0", HostPort: "4435" };
    },
    (value: ReturnType<typeof controlTarget>) => {
      Object.assign(value.HostConfig.PortBindings, {
        "9229/tcp": [{ HostIp: "127.0.0.1", HostPort: "9229" }],
      });
    },
    (value: ReturnType<typeof controlTarget>) => {
      value.State.Running = false;
    },
  ]) {
    const value = controlTarget();
    change(value);
    assert.throws(() => validateControlCpuTarget([value], binding, image));
  }
});

await test("Control CPU records reject a worker capture or a collector that exhausted its cap", () => {
  validateWorkerCpuOutput(wire(records("control")), "control");
  assert.throws(() => validateWorkerCpuOutput(wire(records()), "control"));
  assert.throws(() => validateWorkerCpuOutput(wire(records("control"))));
  const ended = records("control").map((record) =>
    record.type === "control_cpu_profile" ? { ...record, reason: "lifetime" } : record,
  );
  assert.throws(() => validateWorkerCpuOutput(wire(ended), "control"));
});

await test("Worker CPU capture is disabled by default and limited to one fixed control diagnostic", () => {
  for (const mode of ["comparison", "stress", "soak", "skew", "smoke", "control-witness"]) {
    assert.equal(workerCpuSelection(mode, undefined, undefined), undefined);

    if (mode !== "control-witness") {
      assert.throws(() => workerCpuSelection(mode, 120, "1"));
      assert.throws(() => workerCpuSelection(mode, 600, "1"));
    }
  }

  for (const [raw, expected] of [
    ["0", 0],
    ["1", 1],
    ["2", 2],
  ] as const) {
    assert.equal(workerCpuSelection("control-witness", 120, raw), expected);
    assert.equal(workerCpuSelection("control-witness", 600, raw), expected);
  }

  for (const raw of [1, "3", "01", "", null, "all"]) {
    assert.throws(() => workerCpuSelection("control-witness", 120, raw));
  }

  for (const duration of [0, 121, 599, 601, 600000]) {
    assert.throws(() => workerCpuSelection("control-witness", duration, "1"));
  }
});

await test("Worker CPU coverage follows only the original 120 or 600 second diagnostic", () => {
  assert.equal(workerCpuMaximumCaptureMs(undefined), 90000);
  assert.equal(workerCpuMaximumCaptureMs(120), 90000);
  assert.equal(workerCpuMaximumCaptureMs(600), 600000);

  for (const duration of [0, 90, 121, 599, 601, 600000]) {
    assert.throws(() => workerCpuMaximumCaptureMs(duration));
  }
});

await test("Worker CPU target requires its exact artifact, resources and private inspector composition", () => {
  validateWorkerCpuTarget([target()], binding, image);

  for (const change of [
    (value: ReturnType<typeof target>) => {
      value.Id = "d".repeat(64);
    },
    (value: ReturnType<typeof target>) => {
      value.Image = `sha256:${"d".repeat(64)}`;
    },
    (value: ReturnType<typeof target>) => {
      value.Config.Labels["org.pqe.generation"] = "foreign";
    },
    (value: ReturnType<typeof target>) => {
      value.Config.Cmd.push("--inspect=0.0.0.0:9229");
    },
    (value: ReturnType<typeof target>) => {
      value.HostConfig.Memory++;
    },
    (value: ReturnType<typeof target>) => {
      value.HostConfig.NanoCpus++;
    },
    (value: ReturnType<typeof target>) => {
      value.HostConfig.ReadonlyRootfs = false;
    },
    (value: ReturnType<typeof target>) => {
      value.HostConfig.PortBindings["4434/tcp"] = [{ HostIp: "0.0.0.0", HostPort: "4434" }];
    },
    (value: ReturnType<typeof target>) => {
      value.State.Running = false;
    },
  ]) {
    const value = target();
    change(value);
    assert.throws(() => validateWorkerCpuTarget([value], binding, image));
  }

  assert.throws(() => validateWorkerCpuTarget([target(), target()], binding, image));
});

await test("Worker CPU output validates the retained semantic profile independently of success labels", () => {
  validateWorkerCpuOutput(wire(records()));

  for (const mutate of [
    (profile: { samples: number[]; timeDeltas: number[] }) => {
      profile.samples[0] = 99;
    },
    (profile: { samples: number[]; timeDeltas: number[] }) => {
      profile.timeDeltas[0] = -1;
    },
    (profile: { samples: number[]; timeDeltas: number[] }) => {
      profile.timeDeltas.pop();
    },
  ]) {
    const value = {
      startTime: 1,
      endTime: 10001,
      nodes: [{ id: 1, callFrame: { functionName: "fixed", url: "" } }],
      samples: [1, 1],
      timeDeltas: [5000, 5000],
    };
    mutate(value);
    const [start, , end] = records();
    assert.throws(() =>
      validateWorkerCpuOutput(wire([start, { type: "worker_cpu_profile", profile: value }, end])),
    );
  }

  assert.throws(() => validateWorkerCpuOutput(wire(records()).subarray(0, -1)));
  assert.throws(() => validateWorkerCpuOutput(wire([...records(), { extra: true }])));
  assert.throws(() => validateWorkerCpuOutput(Buffer.alloc(0)));
});

async function childScenario(
  options: {
    readonly exitCode?: number;
    readonly corrupt?: boolean;
    readonly invalidStart?: boolean;
    readonly maximumCaptureMs?: 90000 | 600000;
    readonly role?: "worker" | "control";
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "pqe-worker-cpu-parent-"));
  const path = join(directory, "capture.jsonl");
  const role = options.role ?? "worker";
  const value = records(role);

  if (options.corrupt) {
    const invalid = {
      type: `${role}_cpu_profile`,
      reason: "supervisor",
      profile: { startTime: 1, endTime: 2, nodes: [], samples: [99], timeDeltas: [1] },
    };
    value.splice(1, 1, invalid);
  }

  const payload = wire(value);
  const code = `
    const records = JSON.parse(Buffer.from(${JSON.stringify(Buffer.from(JSON.stringify(value)).toString("base64"))}, "base64").toString("utf8"));
    process.stdout.write(JSON.stringify(${options.invalidStart ? '{type:"foreign"}' : "records[0]"})+"\\n");
    process.stdin.once("data", () => {
      process.stdout.write(records.slice(1).map(record=>JSON.stringify(record)+"\\n").join(""));
      process.exitCode=${options.exitCode ?? 0};
      process.stdin.destroy();
    });
    process.stdin.resume();
  `;
  let launches = 0;

  try {
    const file = await open(path, "wx+", 0o600);
    const maximumCaptureMs = options.maximumCaptureMs ?? 90000;
    const pending = captureWorkerCpu("unused", binding.containerId, file, {
      maximumCaptureMs,
      role,
      launch(source, containerId, duration) {
        assert.equal(source, "unused");
        assert.equal(containerId, binding.containerId);
        assert.equal(duration, maximumCaptureMs);
        launches++;
        return spawn(process.execPath, ["--input-type=module", "-e", code], {
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
    });

    if (role === "control" && maximumCaptureMs !== 90000) {
      await assert.rejects(pending, /CONTROL_CPU_CAPTURE_DURATION/u);
      assert.equal(launches, 0);
      await file.close();
      return;
    }

    if (options.invalidStart) {
      await assert.rejects(pending, /WORKER_CPU_START_RECORD_INVALID/u);
      assert.match(await readFile(path, "utf8"), /foreign/u);
      return;
    }

    const capture = await pending;
    capture.stop();
    capture.stop();

    if (options.exitCode || options.corrupt) {
      await assert.rejects(capture.finish());
      await assert.rejects(capture.completion);
    } else {
      await Promise.all([capture.finish(), capture.finish(), capture.completion]);
    }

    assert.equal(launches, 1);
    assert.deepEqual(await readFile(path), payload);

    if (!options.corrupt) {
      validateWorkerCpuOutput(await readFile(path), role);
    }
  } finally {
    await rm(directory, { recursive: true });
  }
}

await test("Worker CPU parent joins its owned child and retains the exact successful prefix", async () => {
  await childScenario();
});

await test("Worker CPU parent retains a received profile when the child exits unsuccessfully", async () => {
  await childScenario({ exitCode: 2 });
});

await test("Worker CPU parent retains an invalid semantic profile before rejecting it", async () => {
  await childScenario({ corrupt: true });
});

await test("Worker CPU parent rejects a foreign start marker and joins the child", async () => {
  await childScenario({ invalidStart: true });
});

await test("Worker CPU parent joins an early-stopped long capture without replay or extra children", async () => {
  await childScenario({ maximumCaptureMs: 600000 });
});

await test("Control CPU parent joins and retains its role-framed success and failure profiles", async () => {
  await childScenario({ role: "control" });
  await childScenario({ role: "control", exitCode: 2 });
  await childScenario({ role: "control", corrupt: true });
  await childScenario({ role: "control", invalidStart: true });
  await childScenario({ role: "control", maximumCaptureMs: 600000 });
});
