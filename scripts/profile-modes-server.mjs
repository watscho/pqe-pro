// The process that scripts/profile-modes.mjs and scripts/profile-stages.mjs measure: one createPqe() with
// one query in a plain Node server. The services it calls and the clients run in the parent, so the
// memory and the processor time are those of PQE alone.
import { createServer } from "node:http";
import { Session } from "node:inspector/promises";
import { performance } from "node:perf_hooks";
import { RestSource } from "../dist/exports/http.js";
import { createPqe } from "../dist/exports/node.js";
import { now } from "./profile-harness.mjs";
import { definition } from "./profile-modes-workloads.mjs";
import { summarizeProfile } from "./profile-stages-classify.mjs";

const { workload, values, memoryBytes, copies, url, ca, policy, trace } = JSON.parse(
  process.argv[2],
);
const { query, sources, plan, maxDurationMs } = definition(workload, values, policy);
const errors = [];

/** Several clients of one service behind one source, so that memory and not a source limits the load. */
function wideSource(id, host) {
  const settings = { id, url, ca, routes: { [id]: `GET /${id}` }, capacity: 32, rootReserve: 0 };
  const parts = Array.from(
    { length: 8 },
    () => new RestSource({ ...settings, maxDurationMs }, host),
  );
  const [{ kind, capacityScope, maxBatchSize }] = parts;
  let next = 0;
  return {
    ...{ id, kind, capacityScope, maxBatchSize, maxDurationMs },
    ...{ capacity: 32 * parts.length, rootReserve: 0, maxQueuedTasks: 0 },
    start: (input, context) => parts[next++ % parts.length].start(input, context),
    close: () => Promise.all(parts.map((part) => part.close())),
  };
}

/** Between `trace` and `traced`, every step of a request with the moments of its start and end. */
let steps;
function step(name, { requestId, elapsedMs }) {
  const end = now();
  steps?.push({ requestId, name, start: end - elapsedMs, end });
}
const telemetry = {
  emit: () => undefined,
  span(event) {
    if (event.phase === "logical") {
      step(event.sourceId, event);
    }
  },
  phase(event) {
    if (["preparation", "publication", "writer_accepted"].includes(event.phase)) {
      step(event.phase, event);
    }
  },
};
const profiler = new Session();
profiler.connect();

const pqe = await createPqe({
  ...(trace ? { telemetry } : {}),
  memoryBytes,
  queries: [query],
  identity: () => ({
    tenantId: "profile",
    principalId: null,
    authScopeVersion: "1",
    context: null,
  }),
  onError: ({ error, stage, group }) => {
    errors.push(`${stage}/${String(group)}: ${error instanceof Error ? error.message : "?"}`);
  },
  ...(copies ? { limits: { materializationOverheadFactor: copies } } : {}),
  sources: (host) => sources.map((id) => wideSource(id, host)),
});
const server = createServer((request, response) => {
  pqe.handler(request, response);
});
await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});

/** What the process keeps in memory. `external` contains the array buffers. */
function memory() {
  const { heapUsed, external, rss } = process.memoryUsage();
  return { heapUsed, external, rss };
}
function collected() {
  globalThis.gc();
  const { heapUsed, external } = memory();
  return heapUsed + external;
}

/** The processor share of the busiest half second. The mean hides a rush at the start. */
let busiest;
function watchProcessor() {
  const at = performance.now();
  if (at - busiest.at >= 500) {
    const { user, system } = process.cpuUsage(busiest.cpu);
    const share = Math.max(busiest.share, (user + system) / 1000 / (at - busiest.at));
    busiest = { share, at, cpu: process.cpuUsage() };
  }
}

let timer;
let baseline = 0;
let started;
let sampled;
let live;
const actions = {
  /** Without `collect` the process runs as in production; with it, only live memory remains. */
  start({ collect }) {
    baseline = collected();
    sampled = memory();
    live = { bytes: 0, reserved: 0, requests: 0 };
    started = { cpu: process.cpuUsage(), at: performance.now() };
    busiest = { share: 0, ...started };
    timer = setInterval(
      () => {
        if (!collect) {
          const now = memory();
          for (const key of Object.keys(now)) {
            sampled[key] = Math.max(sampled[key], now[key]);
          }
          watchProcessor();
          return;
        }
        const reserved = pqe.engine.memory.used;
        const requests = pqe.engine.executions.active;
        const bytes = collected() - baseline;
        if (bytes > live.bytes) {
          live = { bytes, reserved, requests };
        }
      },
      collect ? 100 : 10,
    );
  },
  async stop() {
    clearInterval(timer);
    const cpu = process.cpuUsage(started.cpu);
    const elapsedMs = performance.now() - started.at;
    const deadline = performance.now() + 5000;
    while (pqe.engine.owned > 0 && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return {
      baseline,
      sampled,
      live,
      cpuMs: (cpu.user + cpu.system) / 1000,
      busiestShare: busiest.share,
      elapsedMs,
      afterwards: {
        owned: pqe.engine.owned,
        reserved: pqe.engine.memory.used,
        quarantined: pqe.engine.quarantined,
        growth: collected() - baseline,
      },
      logical: pqe.engine.memory.snapshot(),
      errors: errors.splice(0).slice(0, 5),
    };
  },
  trace() {
    steps = [];
    started = {
      cpu: process.cpuUsage(),
      thread: process.threadCpuUsage(),
      at: performance.now(),
    };
  },
  traced() {
    const cpu = process.cpuUsage(started.cpu);
    const thread = process.threadCpuUsage(started.thread);
    const elapsedMs = performance.now() - started.at;
    const taken = steps;
    steps = undefined;
    const threadMs = (thread.user + thread.system) / 1000;
    return {
      steps: taken,
      threadShare: threadMs / elapsedMs,
      processMs: (cpu.user + cpu.system) / 1000,
      threadMs,
    };
  },
  async profile() {
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.setSamplingInterval", { interval: 250 });
    await profiler.post("Profiler.start");
  },
  async profiled() {
    const { profile } = await profiler.post("Profiler.stop");
    return { errors: errors.splice(0).slice(0, 5), processor: summarizeProfile(profile) };
  },
  async close() {
    server.close();
    server.closeAllConnections();
    await pqe.close();
    process.disconnect();
  },
};
// The parent has ended without a request to close.
process.on("disconnect", () => process.exit());
process.on("message", async ({ action, ...options }) => {
  const value = await actions[action](options);
  if (action !== "close") {
    process.send({ action, value });
  }
});
process.send({
  action: "ready",
  value: { port: server.address().port, plan: pqe.engine.memoryPlan(plan) },
});
