import assert from "node:assert/strict";
import { get } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";

const maximumMessageBytes = 16 * 1024 * 1024;
const allowedMethods = new Set([
  "Profiler.enable",
  "Profiler.setSamplingInterval",
  "Profiler.start",
  "Profiler.stop",
  "Profiler.disable",
]);
let nativePhase = "IDENTITY";

export function inspectorEndpoint(raw, port) {
  const url = new URL(raw);
  assert.equal(url.protocol, "ws:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.port, String(port));
  assert.equal(url.username + url.password + url.search + url.hash, "");
  assert.match(url.pathname, /^\/[a-f0-9-]{36}$/u);

  return url.href;
}

async function discovery() {
  return await new Promise((resolve, reject) => {
    const request = get("http://127.0.0.1:9229/json/list", (response) => {
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 8192) {
          response.destroy(new Error("CPU_DISCOVERY_BOUND"));
          return;
        }

        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          assert.equal(response.statusCode, 200);
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.setTimeout(1000, () => request.destroy(new Error("CPU_DISCOVERY_TIMEOUT")));
    request.on("error", reject);
  });
}

function validateProfile(profile) {
  assert.ok(profile && typeof profile === "object");
  assert.ok(Number.isFinite(profile.startTime) && Number.isFinite(profile.endTime));
  assert.ok(profile.endTime >= profile.startTime);
  assert.ok(Array.isArray(profile.nodes) && profile.nodes.length <= 32768);
  assert.ok(Array.isArray(profile.samples) && profile.samples.length <= 150000);
  assert.ok(Array.isArray(profile.timeDeltas));
  assert.equal(profile.samples.length, profile.timeDeltas.length);
  const ids = new Set();

  for (const node of profile.nodes) {
    assert.ok(Number.isSafeInteger(node.id) && node.id > 0 && !ids.has(node.id));
    ids.add(node.id);
    assert.equal(typeof node.callFrame?.functionName, "string");
    assert.equal(typeof node.callFrame?.url, "string");
  }

  for (const id of profile.samples) {
    assert.ok(ids.has(id));
  }

  for (const value of profile.timeDeltas) {
    assert.ok(Number.isSafeInteger(value) && value >= 0);
  }
}

export function profileFacts(profile) {
  const samples = Array.isArray(profile?.samples) ? profile.samples.length : null;
  const nodes = Array.isArray(profile?.nodes) ? profile.nodes.length : null;
  const deltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas.length : null;
  let negativeDeltas = null;

  if (deltas !== null && deltas <= 150000) {
    negativeDeltas = profile.timeDeltas.filter(
      (value) => typeof value === "number" && value < 0,
    ).length;
  }

  return { samples, nodes, deltas, negativeDeltas };
}

export function profileVerdict(profile) {
  try {
    validateProfile(profile);
    return { valid: true, code: null, facts: profileFacts(profile) };
  } catch {
    return { valid: false, code: "CPU_PROFILE_INVALID", facts: profileFacts(profile) };
  }
}

/** A terminal failure or the first failed attempt ends sampling, never the workload. */
export function isCpuStopRecord(record) {
  return (
    record?.type === "failure" ||
    (record?.type === "attempt_failure_diagnostics" && record.stage === "first_failure")
  );
}

/** Observer outcomes and guard cleanup have different owners and cannot shadow one another. */
export function cpuCheckpointReceipt(receipt, guardCheckpoint) {
  return { ...receipt, guardCheckpoint };
}

/** Profiler commands only: no evaluation, breakpoints, heap capture or source extraction. */
export async function captureCpuProfile(
  endpoint,
  milliseconds,
  output = process.stdout,
  options = {},
) {
  assert.ok(milliseconds === 2000 || milliseconds === 90000 || milliseconds === 600000);
  const role = options.role ?? "worker";
  assert.ok(role === "worker" || role === "control");
  assert.ok(role !== "control" || milliseconds === 90000);
  const lifetimeMs = milliseconds === 600000 ? 620000 : 110000;
  const socket = options.socketFactory ? options.socketFactory(endpoint) : new WebSocket(endpoint);
  const input = options.input ?? process.stdin;
  let phase = "opening";
  let lastReplyBytes = 0;
  let retainedProfile = false;
  let receivedProfile;
  let transportFailure;
  const closed = new Promise((resolve) =>
    socket.addEventListener("close", resolve, { once: true }),
  );
  const hardStop = setTimeout(() => {
    process.stderr.write("WORKER_CPU_COLLECTOR_LIFETIME\n");
    process.exit(2);
  }, lifetimeMs);
  const pending = new Map();
  let nextId = 1;
  let waiting;
  let safety;
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const onInput = () => stop("supervisor");
  input.once("data", onInput);
  input.once("end", onInput);
  input.resume();

  function fail(error) {
    transportFailure ??= error;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    stop("transport_closed");
  }

  socket.addEventListener("error", () => fail(new Error("CPU_INSPECTOR_SOCKET")));
  socket.addEventListener("close", () => fail(new Error("CPU_INSPECTOR_CLOSED")));
  socket.addEventListener("message", (event) => {
    try {
      if (typeof event.data !== "string") {
        throw new Error("CPU_INSPECTOR_NON_TEXT_REPLY");
      }
      lastReplyBytes = Buffer.byteLength(event.data);
      if (lastReplyBytes > maximumMessageBytes) {
        throw new Error("CPU_INSPECTOR_REPLY_BOUND");
      }
      const reply = JSON.parse(event.data);
      const request = pending.get(reply.id);
      if (!request) {
        return;
      }

      if (reply.error !== undefined) {
        throw new Error("CPU_INSPECTOR_REMOTE_ERROR");
      }
      pending.delete(reply.id);
      clearTimeout(request.timer);
      request.resolve(reply.result);
    } catch (error) {
      fail(
        error instanceof Error && /^CPU_INSPECTOR_[A-Z_]+$/u.test(error.message)
          ? error
          : new Error("CPU_INSPECTOR_REPLY"),
      );
      socket.close();
    }
  });

  async function command(method, params) {
    assert.ok(allowedMethods.has(method));
    const id = nextId++;

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("CPU_INSPECTOR_COMMAND_TIMEOUT"));
        socket.close();
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function emit(record) {
    const line = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(line) > maximumMessageBytes) {
      throw new Error("CPU_PROFILE_OUTPUT_BOUND");
    }
    if (!output.write(line)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        await once(output, "drain", { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const startedAt = performance.now();
  const cpu = process.cpuUsage();
  try {
    await new Promise((resolve, reject) => {
      safety = setTimeout(() => reject(new Error("CPU_INSPECTOR_OPEN_TIMEOUT")), 3000);
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
      socket.addEventListener("close", reject, { once: true });
    });
    clearTimeout(safety);
    phase = "enable";
    await command("Profiler.enable");
    await command("Profiler.setSamplingInterval", { interval: 5000 });
    phase = "start";
    const startRequestedAtUnixMs = Date.now();
    await command("Profiler.start");
    await emit({
      type: `${role}_cpu_started`,
      startRequestedAtUnixMs,
      wallMs: Date.now(),
      monotonicMs: performance.now(),
    });
    phase = "collecting";
    waiting = setTimeout(() => stop("lifetime"), milliseconds);
    const reason = await stopped;
    clearTimeout(waiting);
    if (reason === "transport_closed") {
      throw transportFailure ?? new Error("CPU_INSPECTOR_CLOSED");
    }
    const stoppedAtUnixMs = Date.now();
    phase = "stop";
    const result = await command("Profiler.stop");
    receivedProfile = result?.profile;
    phase = "retaining";
    // Retain the bounded semantic JSON snapshot before validation or profiler disable can fail.
    await emit({ type: `${role}_cpu_profile`, stoppedAtUnixMs, reason, profile: receivedProfile });
    retainedProfile = true;
    phase = "validating";
    const validation = profileVerdict(receivedProfile);
    phase = "disable";
    await command("Profiler.disable");
    const usage = process.cpuUsage(cpu);
    const outcome = {
      type: `${role}_cpu_result`,
      ok: validation.valid,
      validation,
      retainedProfile,
      lastReplyBytes,
      elapsedMs: performance.now() - startedAt,
      collectorCpuMicroseconds: usage.user + usage.system,
    };
    await emit(outcome);
    return outcome;
  } catch (error) {
    const code =
      error instanceof Error && /^CPU_[A-Z_]{1,64}$/u.test(error.message)
        ? error.message
        : "CPU_CAPTURE_STAGE_FAILED";
    const failure = {
      type: `${role}_cpu_failure`,
      ok: false,
      phase,
      code,
      retainedProfile,
      lastReplyBytes,
      facts: profileFacts(receivedProfile),
      elapsedMs: performance.now() - startedAt,
    };
    await emit(failure);
    return failure;
  } finally {
    clearTimeout(waiting);
    clearTimeout(safety);
    input.removeListener("data", onInput);
    input.removeListener("end", onInput);
    input.pause();
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("CPU_INSPECTOR_DISPOSED"));
    }
    pending.clear();
    if (socket.readyState < WebSocket.CLOSING) {
      socket.close();
    }
    await closed;
    clearTimeout(hardStop);
  }
}

export function nativeCpuArguments(role) {
  assert.ok(role === "worker" || role === "control");

  if (role === "control") {
    return [
      "node",
      "--max-old-space-size=96",
      "--max-semi-space-size=4",
      "--single-threaded",
      "--inspect=127.0.0.1:9229",
      "entrypoint.mjs",
      "/private/config.json",
    ];
  }

  return [
    "node",
    "--single-threaded",
    "--expose-gc",
    "--inspect=127.0.0.1:9229",
    "--import=/private/connection-timing-preload.mjs",
    "--max-old-space-size=320",
    "--max-semi-space-size=8",
    "entrypoint.mjs",
    "/private/config.json",
  ];
}

async function nativeRuntime(milliseconds, role) {
  assert.deepEqual(
    (await readFile("/proc/1/cmdline", "utf8")).split("\0").filter(Boolean),
    nativeCpuArguments(role),
  );
  const before = await readFile("/proc/1/stat", "utf8");
  const birth = before
    .slice(before.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/u)[19];
  assert.match(birth, /^\d+$/u);
  const status = await readFile("/proc/1/status", "utf8");
  assert.equal(Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]), process.getuid());
  nativePhase = "DISCOVERY";
  const targets = await discovery();
  assert.ok(Array.isArray(targets) && targets.length === 1);
  assert.equal(targets[0].url, "file:///opt/pqe/entrypoint.mjs");
  const endpoint = inspectorEndpoint(targets[0].webSocketDebuggerUrl, 9229);
  const after = await readFile("/proc/1/stat", "utf8");
  assert.equal(
    after
      .slice(after.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/u)[19],
    birth,
  );
  nativePhase = "CAPTURE";
  return await captureCpuProfile(endpoint, milliseconds, process.stdout, { role });
}

if (["--native-worker", "--native-worker-600", "--native-control"].includes(process.argv[1])) {
  const role = process.argv[1] === "--native-control" ? "control" : "worker";
  const milliseconds = process.argv[1] === "--native-worker-600" ? 600000 : 90000;
  const lifecycle = setTimeout(
    () => {
      process.stderr.write("WORKER_CPU_NATIVE_LIFETIME\n");
      process.exit(2);
    },
    milliseconds === 600000 ? 620000 : 110000,
  );

  try {
    const outcome = await nativeRuntime(milliseconds, role);
    if (!outcome.ok) {
      process.exitCode = 2;
    }
  } catch {
    process.stderr.write(`WORKER_CPU_COLLECTION_FAILED_${nativePhase}\n`);
    process.exitCode = 2;
  } finally {
    clearTimeout(lifecycle);
  }
}
