import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { once } from "node:events";
import {
  captureCpuProfile,
  cpuCheckpointReceipt,
  isCpuStopRecord,
  nativeCpuArguments,
} from "../pro/performance/worker-cpu-collector.mjs";

const endpoint = "ws://127.0.0.1:9229/11111111-1111-4111-8111-111111111111";
const maximumBytes = 16 * 1024 * 1024;
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function smallProfile() {
  return {
    startTime: 1000,
    endTime: 11000,
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "" }, children: [2] },
      { id: 2, callFrame: { functionName: "observe", url: "file:///opt/pqe/entrypoint.mjs" } },
    ],
    samples: [2, 2],
    timeDeltas: [5000, 5000],
  };
}

function largeProfile() {
  const profile = smallProfile();
  profile.nodes = Array.from({ length: 20000 }, (_, index) => ({
    id: index + 1,
    callFrame: {
      functionName: `fixed_function_${index}_${"f".repeat(128)}`,
      scriptId: "1",
      url: `file:///opt/pqe/dist/${"public/".repeat(12)}module.js`,
      lineNumber: 1,
      columnNumber: 1,
    },
  }));
  profile.nodes[0].children = profile.nodes.slice(1).map((node) => node.id);
  profile.samples = Array.from({ length: 100000 }, (_, index) => (index % 20000) + 1);
  profile.timeDeltas = Array.from({ length: 100000 }, () => 5000);
  profile.endTime = profile.startTime + 5000 * 100000;
  return profile;
}

async function scenario(profile, options = {}) {
  const role = options.role ?? "worker";
  const input = new PassThrough();
  const output = new EventEmitter();
  const records = [];
  const methods = [];
  let socket;
  let drains = 0;
  output.write = (line) => {
    const record = JSON.parse(line);
    if (options.failRawWrite && record.type === `${role}_cpu_profile`) {
      throw new Error("private-write-error-must-not-escape");
    }
    records.push(record);
    if (record.type === `${role}_cpu_started`) {
      input.write("stop\n");
    }
    if (options.backpressure && record.type === `${role}_cpu_profile`) {
      queueMicrotask(() => {
        drains++;
        output.emit("drain");
      });
      return false;
    }
    return true;
  };

  class InspectorDouble extends EventTarget {
    readyState = 0;
    closes = 0;

    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }

    send(message) {
      const command = JSON.parse(message);
      methods.push(command.method);
      let reply = { id: command.id, result: {} };
      if (command.method === "Profiler.stop") {
        reply.result.profile = profile;
        if (options.remoteStopError) {
          reply = { id: command.id, error: { code: -32000, message: "private-remote-error" } };
        }
        if (options.oversized) {
          reply.result.padding = "s".repeat(maximumBytes);
        }
      }
      if (options.disableError && command.method === "Profiler.disable") {
        reply = { id: command.id, error: { code: -32000, message: "private-disable-error" } };
      }
      queueMicrotask(() => {
        const data =
          options.binaryStop && command.method === "Profiler.stop"
            ? new Uint8Array([1, 2])
            : JSON.stringify(reply);
        this.dispatchEvent(new MessageEvent("message", { data }));
      });
    }

    close() {
      if (this.readyState === 3) {
        return;
      }
      this.closes++;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }

  const outcome = await captureCpuProfile(endpoint, options.durationMs ?? 2000, output, {
    input,
    role,
    socketFactory() {
      socket = new InspectorDouble();
      return socket;
    },
  });
  assert.equal(socket.closes, 1);
  assert.equal(socket.readyState, 3);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(input.listenerCount("end"), 0);
  input.destroy();
  assert.ok(records.every((record) => Buffer.byteLength(JSON.stringify(record)) <= maximumBytes));

  return { outcome, records, methods, drains };
}

await test("valid CPU snapshot is retained before its successful validation result", async () => {
  const profile = smallProfile();
  const result = await scenario(profile);
  assert.deepEqual(
    result.records.map((record) => record.type),
    ["worker_cpu_started", "worker_cpu_profile", "worker_cpu_result"],
  );
  assert.equal(hash(result.records[1].profile), hash(profile));
  assert.equal(result.outcome.ok, true);
  assert.equal(result.outcome.validation.valid, true);
  assert.deepEqual(result.methods, [
    "Profiler.enable",
    "Profiler.setSamplingInterval",
    "Profiler.start",
    "Profiler.stop",
    "Profiler.disable",
  ]);
});

await test("coordinator collection uses only profiler commands and preserves failed capture evidence", async () => {
  const result = await scenario(smallProfile(), { role: "control", durationMs: 90000 });
  assert.deepEqual(
    result.records.map((record) => record.type),
    ["control_cpu_started", "control_cpu_profile", "control_cpu_result"],
  );
  assert.equal(result.outcome.ok, true);
  assert.equal(result.records[1].reason, "supervisor");
  assert.deepEqual(result.methods, [
    "Profiler.enable",
    "Profiler.setSamplingInterval",
    "Profiler.start",
    "Profiler.stop",
    "Profiler.disable",
  ]);
  const failed = await scenario(smallProfile(), {
    role: "control",
    durationMs: 90000,
    disableError: true,
  });
  assert.equal(failed.outcome.ok, false);
  assert.equal(failed.outcome.type, "control_cpu_failure");
  assert.equal(failed.outcome.retainedProfile, true);
  assert.equal(hash(failed.records[1].profile), hash(smallProfile()));
  assert.deepEqual(nativeCpuArguments("control"), [
    "node",
    "--max-old-space-size=96",
    "--max-semi-space-size=4",
    "--single-threaded",
    "--inspect=127.0.0.1:9229",
    "entrypoint.mjs",
    "/private/config.json",
  ]);
  assert.throws(() => nativeCpuArguments("provider"));
  await assert.rejects(captureCpuProfile(endpoint, 600000, undefined, { role: "control" }));
});

await test("the fixed long capture retains a full 600-second sample set within the original bounds", async () => {
  const profile = smallProfile();
  profile.samples = Array.from({ length: 120000 }, () => 2);
  profile.timeDeltas = Array.from({ length: 120000 }, () => 5000);
  profile.endTime = profile.startTime + 600000000;
  const result = await scenario(profile, { durationMs: 600000 });

  assert.equal(result.outcome.ok, true);
  assert.equal(result.records[1].profile.samples.length, 120000);
  assert.equal(result.records[1].reason, "supervisor");
  assert.equal(hash(result.records[1].profile), hash(profile));
  assert.deepEqual(result.methods, [
    "Profiler.enable",
    "Profiler.setSamplingInterval",
    "Profiler.start",
    "Profiler.stop",
    "Profiler.disable",
  ]);
});

await test("the long capture retains but rejects a profile beyond the original 150000-sample bound", async () => {
  const profile = smallProfile();
  profile.samples = Array.from({ length: 150001 }, () => 2);
  profile.timeDeltas = Array.from({ length: 150001 }, () => 5000);
  profile.endTime = profile.startTime + 750005000;
  const result = await scenario(profile, { durationMs: 600000 });

  assert.equal(result.outcome.ok, false);
  assert.equal(result.outcome.retainedProfile, true);
  assert.equal(result.outcome.validation.code, "CPU_PROFILE_INVALID");
  assert.equal(hash(result.records[1].profile), hash(profile));
});

for (const [name, corrupt] of [
  [
    "negative delta",
    (profile) => {
      profile.timeDeltas[0] = -1;
    },
  ],
  [
    "duplicate node",
    (profile) => {
      profile.nodes[1].id = 1;
    },
  ],
  [
    "foreign sample",
    (profile) => {
      profile.samples[0] = 99;
    },
  ],
  [
    "missing delta",
    (profile) => {
      profile.timeDeltas.pop();
    },
  ],
]) {
  await test(`invalid CPU snapshot retains original ${name} and fails validation`, async () => {
    const profile = smallProfile();
    corrupt(profile);
    const expectedHash = hash(profile);
    const result = await scenario(profile);
    assert.equal(result.outcome.ok, false);
    assert.equal(result.outcome.validation.code, "CPU_PROFILE_INVALID");
    assert.equal(result.outcome.retainedProfile, true);
    assert.equal(hash(result.records[1].profile), expectedHash);
    assert.equal(result.records.at(-1).type, "worker_cpu_result");
  });
}

await test("representative multi-megabyte CPU snapshot survives output and validation", async () => {
  const profile = largeProfile();
  const bytes = Buffer.byteLength(JSON.stringify(profile));
  assert.ok(bytes >= 4 * 1024 * 1024 && bytes < maximumBytes);
  const expectedHash = hash(profile);
  const result = await scenario(profile);
  assert.equal(result.outcome.ok, true);
  assert.equal(result.records[1].profile.nodes.length, 20000);
  assert.equal(result.records[1].profile.samples.length, 100000);
  assert.equal(hash(result.records[1].profile), expectedHash);
});

await test("profiler disable failure preserves the previously received snapshot", async () => {
  const profile = smallProfile();
  const result = await scenario(profile, { disableError: true });
  assert.equal(result.outcome.ok, false);
  assert.equal(result.outcome.phase, "disable");
  assert.equal(result.outcome.code, "CPU_INSPECTOR_REMOTE_ERROR");
  assert.equal(result.outcome.retainedProfile, true);
  assert.equal(hash(result.records[1].profile), hash(profile));
  assert.equal(JSON.stringify(result.records).includes("private-disable-error"), false);
});

await test("oversized inspector reply retains bounded size facts without accepting the body", async () => {
  const result = await scenario(smallProfile(), { oversized: true });
  assert.equal(result.outcome.ok, false);
  assert.equal(result.outcome.code, "CPU_INSPECTOR_REPLY_BOUND");
  assert.ok(result.outcome.lastReplyBytes > maximumBytes);
  assert.equal(result.outcome.retainedProfile, false);
  assert.equal(result.records.length, 2);
  assert.ok(Buffer.byteLength(JSON.stringify(result.records)) < 8192);
});

await test("binary inspector reply fails with typed facts and closes the observer", async () => {
  const result = await scenario(smallProfile(), { binaryStop: true });
  assert.equal(result.outcome.ok, false);
  assert.equal(result.outcome.code, "CPU_INSPECTOR_NON_TEXT_REPLY");
  assert.equal(result.records.length, 2);
});

await test("remote stop errors are sanitized and never become a successful capture", async () => {
  const result = await scenario(smallProfile(), { remoteStopError: true });
  assert.equal(result.outcome.ok, false);
  assert.equal(result.outcome.code, "CPU_INSPECTOR_REMOTE_ERROR");
  assert.equal(JSON.stringify(result.records).includes("private-remote-error"), false);
});

await test("profile output backpressure is drained before the terminal result", async () => {
  const result = await scenario(smallProfile(), { backpressure: true });
  assert.equal(result.outcome.ok, true);
  assert.equal(result.drains, 1);
  assert.equal(result.records.at(-1).type, "worker_cpu_result");
});

await test("failed profile writes produce fixed failure facts and do not leak exceptions", async () => {
  const result = await scenario(smallProfile(), { failRawWrite: true });
  assert.equal(result.outcome.ok, false);
  assert.equal(result.outcome.phase, "retaining");
  assert.equal(result.outcome.retainedProfile, false);
  assert.equal(JSON.stringify(result.records).includes("private-write-error"), false);
});

await test("early CPU stop uses record semantics independently of JSON field order", () => {
  assert.equal(
    isCpuStopRecord(
      JSON.parse('{"stage":"first_failure","index":19,"type":"attempt_failure_diagnostics"}'),
    ),
    true,
  );
  assert.equal(isCpuStopRecord({ type: "failure" }), true);
  assert.equal(isCpuStopRecord({ type: "attempt_failure_diagnostics", stage: "final" }), false);
  assert.equal(isCpuStopRecord({ type: "attempt", outcome: "full" }), false);
  assert.equal(isCpuStopRecord(null), false);
});

await test("guard checkpoints cannot erase observer failures", () => {
  const receipt = cpuCheckpointReceipt(
    { observerFailures: ["CPU_CAPTURE_INVALID"], noDebtReleased: true },
    { guardReleaseAuthorized: true, failures: [] },
  );
  assert.deepEqual(receipt.observerFailures, ["CPU_CAPTURE_INVALID"]);
  assert.deepEqual(receipt.guardCheckpoint.failures, []);
  assert.equal(receipt.guardCheckpoint.guardReleaseAuthorized, true);
  assert.equal(receipt.noDebtReleased, true);
});

// Qualification already pins Playwright; reuse its bundled server in test fixtures only.
const require = createRequire(import.meta.url);
const playwrightRoot = dirname(require.resolve("playwright-core/package.json"));
const { wsServer: FixtureWebSocketServer } = require(join(playwrightRoot, "lib/utilsBundle.js"));

for (const [fragmented, role] of [
  [false, "worker"],
  [true, "worker"],
  [true, "control"],
]) {
  await test(`native WebSocket retains a multi-megabyte ${fragmented ? "fragmented" : "single-frame"} ${role} profiler reply`, async () => {
    const profile = largeProfile();
    const expectedHash = hash(profile);
    const input = new PassThrough();
    const output = new EventEmitter();
    const records = [];
    const sockets = new Set();
    let serverFailure;
    const server = new FixtureWebSocketServer({
      host: "127.0.0.1",
      port: 0,
      perMessageDeflate: false,
      maxPayload: 4096,
    });
    output.write = (line) => {
      const record = JSON.parse(line);
      records.push(record);
      if (record.type === `${role}_cpu_started`) {
        input.write("stop\n");
      }
      return true;
    };
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => {
        serverFailure = "CPU_FIXTURE_SOCKET_FAILED";
      });
      socket.on("message", (data) => {
        try {
          const command = JSON.parse(data.toString("utf8"));
          const reply = JSON.stringify({
            id: command.id,
            result: command.method === "Profiler.stop" ? { profile } : {},
          });
          if (fragmented && command.method === "Profiler.stop") {
            for (let offset = 0; offset < reply.length; offset += 32768) {
              socket.send(reply.slice(offset, offset + 32768), {
                fin: offset + 32768 >= reply.length,
              });
            }
          } else {
            socket.send(reply);
          }
        } catch {
          serverFailure = "CPU_FIXTURE_SERVER_FAILED";
          socket.terminate();
        }
      });
    });
    try {
      await once(server, "listening");
      const address = server.address();
      assert.equal(address.address, "127.0.0.1");
      const target = `ws://127.0.0.1:${address.port}/11111111-1111-4111-8111-111111111111`;
      const duration = role === "control" ? 90000 : 2000;
      const outcome = await captureCpuProfile(target, duration, output, { input, role });
      assert.equal(serverFailure, undefined);
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      assert.equal(outcome.retainedProfile, true);
      assert.equal(hash(records[1].profile), expectedHash);
      assert.equal(input.listenerCount("data"), 0);
      assert.equal(input.listenerCount("end"), 0);
    } finally {
      input.destroy();
      for (const socket of sockets) {
        socket.terminate();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
