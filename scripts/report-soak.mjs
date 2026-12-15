import { readFile, writeFile, access } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolve, relative, sep } from "node:path";

const directory = resolve(process.argv[2] ?? "");
const base = resolve("artifacts/delivery/soak");
if (!directory.startsWith(base + sep)) {
  throw new Error("REPORT_REQUIRES_OWNED_SOAK_RUN");
}
const read = async (name) => {
  try {
    return JSON.parse(await readFile(`${directory}/${name}`, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
};
const result = await read("result.json");
const manifest = await read("manifest.json");
const checkpoints = (await read("checkpoints.json")) ?? [];
if (!result || !manifest) {
  throw new Error("Missing run result/manifest");
}
const f = (value) => (Number.isFinite(value) ? value.toFixed(2) : "n/a");
const mib = (value) => value / 1048576;
const totals = {
  B: {
    offered: 0,
    full: 0,
    partial: 0,
    cancelled: 0,
    rejected: 0,
    unexpected_error: 0,
    generator_drop: 0,
    httpCalls: 0,
    plannedCancel: 0,
    cancelFired: 0,
    latency: [],
  },
  C: {
    offered: 0,
    full: 0,
    partial: 0,
    cancelled: 0,
    rejected: 0,
    unexpected_error: 0,
    generator_drop: 0,
    httpCalls: 0,
    plannedCancel: 0,
    cancelFired: 0,
    latency: [],
  },
  D: {
    offered: 0,
    full: 0,
    partial: 0,
    cancelled: 0,
    rejected: 0,
    unexpected_error: 0,
    generator_drop: 0,
    httpCalls: 0,
    plannedCancel: 0,
    cancelFired: 0,
    latency: [],
  },
};
const present = async (name) => {
  try {
    await access(`${directory}/${name}`);
    return true;
  } catch {
    return false;
  }
};
const auditExists = await present("audit.json");
let requestRows = 0;
const indices = new Set();
let duplicateIndices = 0;
if (await present("requests.jsonl")) {
  for await (const line of createInterface({
    input: createReadStream(`${directory}/requests.jsonl`),
    crlfDelay: Infinity,
  })) {
    const row = JSON.parse(line);
    requestRows++;
    if (indices.has(row.index)) {
      duplicateIndices++;
    }
    indices.add(row.index);
    if (row.phase === "warmup") {
      continue;
    }
    const group = totals[row.variant];
    if (!group) {
      throw new Error("Invalid variant in evidence");
    }
    group.offered++;
    group[row.outcome]++;
    group.httpCalls += row.httpCalls;
    group.plannedCancel += Number(row.plannedCancel);
    group.cancelFired += Number(row.cancelFired);
    if (row.outcome === "full") {
      group.latency.push(row.durationMs);
    }
  }
}
const samples = [];
if (await present("samples.jsonl")) {
  for await (const line of createInterface({
    input: createReadStream(`${directory}/samples.jsonl`),
    crlfDelay: Infinity,
  })) {
    samples.push(JSON.parse(line));
  }
}
const expectedRows = result.phases.reduce((sum, phase) => sum + phase.offered, 0);
const evidenceValid = requestRows === expectedRows && duplicateIndices === 0;
const qualified =
  result.kind === "soak" &&
  result.outcome === "passed" &&
  evidenceValid &&
  result.retainedHeap.length === 7;
const q = (values, ratio) =>
  [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * ratio) - 1)] ?? 0;
const independentRemotePeak = Math.max(
  0,
  ...samples.map((row) => row.application.status.simulator.peakActive),
);
const maximumSampleGapSeconds = Math.max(
  0,
  ...samples.slice(1).map((row, index) => row.elapsedSeconds - samples[index].elapsedSeconds),
);
const analysis = {
  qualifiedLocalSoak: qualified,
  evidenceValid,
  requestRows,
  expectedRows,
  duplicateIndices,
  samples: samples.length,
  independentRemotePeak,
  maximumSampleGapSeconds,
  mainByVariant: Object.fromEntries(
    Object.entries(totals).map(([key, value]) => [
      key,
      {
        ...value,
        latency: undefined,
        fullMedianMs: q(value.latency, 0.5),
        fullP95Ms: q(value.latency, 0.95),
      },
    ]),
  ),
};
await writeFile(`${directory}/analysis.json`, JSON.stringify(analysis, null, 2) + "\n");
const checkpointTable = checkpoints
  .map(
    (point) =>
      `| ${point.index} | ${f(point.activeSeconds / 60)} | ${f(mib(point.postGc.memory.heapUsed))} | ${f(mib(point.postGc.memory.rss))} | ${point.database.total} | ${point.postGc.ownedRequests} | ${point.postGc.status.catalog.debt ?? "n/a"} | ${f(point.cleanupMs)} |`,
  )
  .join("\n");
const table = Object.entries(totals)
  .map(
    ([key, value]) =>
      `| ${key} | ${value.offered} | ${value.full} | ${value.partial} | ${value.cancelled} | ${value.rejected} | ${value.unexpected_error} | ${value.generator_drop} | ${value.httpCalls} | ${f(q(value.latency, 0.5))} | ${f(q(value.latency, 0.95))} |`,
  )
  .join("\n");
const sum = (key) => Object.values(totals).reduce((value, group) => value + group[key], 0);
const nativeCancels = checkpoints.reduce((sum, point) => sum + point.native.cancellations, 0);
function chart(name, series) {
  const width = 1000;
  const height = 330;
  const left = 70;
  const right = 24;
  const top = 42;
  const bottom = 45;
  const xMax = Math.max(1, ...samples.map((value) => value.elapsedSeconds / 60));
  const yMax =
    Math.max(1, ...series.flatMap((line) => line.points.map((point) => point[1]))) * 1.15;
  const x = (value) => left + (value / xMax) * (width - left - right);
  const y = (value) => height - bottom - (value / yMax) * (height - top - bottom);
  const axes = Array.from({ length: 6 }, (_, index) => {
    const value = (yMax * index) / 5;
    return `<line x1="${left}" y1="${y(value)}" x2="${width - right}" y2="${y(value)}" stroke="#e5e7eb"/><text x="${left - 10}" y="${y(value) + 4}" text-anchor="end">${value.toFixed(yMax < 10 ? 1 : 0)}</text>`;
  }).join("");
  const lines = series
    .map(
      (line, index) =>
        `<polyline points="${line.points.map((point) => `${x(point[0]).toFixed(2)},${y(point[1]).toFixed(2)}`).join(" ")}" fill="none" stroke="${line.color}" stroke-width="2"/><text x="${left + index * 265}" y="23" fill="${line.color}">${line.label}</text>`,
    )
    .join("");
  const ticks = Array.from({ length: 7 }, (_, index) => {
    const value = (xMax * index) / 6;
    return `<text x="${x(value)}" y="${height - 23}" text-anchor="middle">${value.toFixed(1)}</text>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="white"/><g font-family="system-ui,sans-serif" font-size="12" fill="#374151">${axes}${lines}${ticks}<text x="${width / 2}" y="${height - 5}" text-anchor="middle">Elapsed monotonic run minutes (warmup/checkpoints included)</text><text transform="translate(18 ${height / 2}) rotate(-90)" text-anchor="middle">${name}</text></g></svg>\n`;
}
await writeFile(
  `${directory}/memory.svg`,
  chart("MiB", [
    {
      label: "Application RSS",
      color: "#2563eb",
      points: samples.map((row) => [row.elapsedSeconds / 60, mib(row.application.memory.rss)]),
    },
    {
      label: "Application heap used",
      color: "#0f766e",
      points: samples.map((row) => [row.elapsedSeconds / 60, mib(row.application.memory.heapUsed)]),
    },
  ]),
);
await writeFile(
  `${directory}/connections.svg`,
  chart("Connections / leases", [
    {
      label: "Observed PostgreSQL backends",
      color: "#2563eb",
      points: samples.map((row) => [row.elapsedSeconds / 60, row.database.total]),
    },
    {
      label: "Source pool connections",
      color: "#0f766e",
      points: samples.map((row) => [
        row.elapsedSeconds / 60,
        row.application.status.catalog.pool?.total ?? 0,
      ]),
    },
    {
      label: "PostgreSQL debt",
      color: "#b91c1c",
      points: samples.map((row) => [
        row.elapsedSeconds / 60,
        row.application.status.catalog.debt ?? 0,
      ]),
    },
  ]),
);
await writeFile(
  `${directory}/samples.csv`,
  "elapsed_seconds,phase,rss_mib,heap_used_mib,observed_pg_backends,pg_pool,debt,owned_requests,remote_http\n" +
    samples
      .map((row) =>
        [
          row.elapsedSeconds,
          row.phase,
          mib(row.application.memory.rss),
          mib(row.application.memory.heapUsed),
          row.database.total,
          row.application.status.catalog.pool?.total ?? 0,
          row.application.status.catalog.debt ?? 0,
          row.application.ownedRequests,
          row.application.status.simulator.active,
        ].join(","),
      )
      .join("\n") +
    "\n",
);
const last = checkpoints.at(-1);
const date = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Tbilisi",
  dateStyle: "long",
}).format(new Date(result.finishedAt));
const render = (prefix) => `# Local mixed-load soak report

Date: ${date} (Asia/Tbilisi). Run: ${result.runId}. Kind: **${result.kind}**. Outcome: **${result.outcome}**. Qualified for the declared local soak envelope: **${qualified}**. Failure: ${result.failure ?? "none"}.

## Predeclared method and gates

The [manifest](${prefix}manifest.json) was written before traffic and records exact source hashes and limits. Main traffic: ${result.configuration.cycles} cycles × ${result.configuration.cycleSeconds} seconds, excluding ${result.configuration.warmupSeconds} seconds warmup and checkpoint pauses. Elapsed run including setup/pauses/teardown: ${f(result.elapsedSeconds / 60)} minutes. Open-loop arrivals: ${result.configuration.rate} logical queries/s; equal B/C/D mix; 30% scheduled cancellations at 100 ms. Client cap 64, common first-fetch budget 1500 ms including D's second request. No hidden retry or catch-up burst; cap/scheduler drops fail the run. Each variant must actually execute cancellations in every phase. Delivery remains the same 600 ms HTTP simulator.

The application and simulator run in one dedicated Node child process; generator, observer, file writers and analysis run outside that process. Real Nginx is separate, PostgreSQL is the guarded project-owned 127.0.0.1:55432/pqe_local_test cluster. Environment: ${result.environment.node}, ${result.environment.postgres}, ${result.environment.driver}, ${result.environment.os}. Only read/observe and owned native cancellation probes are performed; no database shutdown, schema migration, reset or external service is part of this soak.

Predeclared limits: application RSS high-water mark ≤768 MiB, sampled heap used ≤384 MiB, final retained-heap growth ≤16 MiB, retained-heap OLS slope ≤0.5 MiB/minute for the full soak. Natural GC runs during traffic. Every five minutes, offered traffic stops, all original requests/source work must settle, then a 12-second idle window lets connection keepalives/pool idle timers expire. Explicit GC runs only after quiescence, never during active traffic. Heap-slope points use main active minutes, not checkpoint time. A timer alone never releases a source lease/debt.

Cleanup must finish within 10 seconds; each checkpoint requires zero source/gate/quarantine activity, owned requests, remote simulator work, idle transactions, source pool/waiters, app/simulator accepted sockets and independently observed application database backends. Any PostgreSQL debt, persistent idle transaction (>1 second), unexpected rejection/protocol/transport error, generator drop, unhandled rejection or MaxListeners warning fails the run. No reconciliation is called to erase anomalies. A separate four-query observed PgSleep cancellation probe runs at each checkpoint and validates the next tenant read.

## Main traffic outcomes

Warmup is excluded from this table. Controlled cancellations are distinct from full/partial outcomes. Planned cancellation may finish early as an explicit partial overload before its timer fires; both intent and actual firing are in the raw records. Full completion latencies exclude cancelled/partial requests and describe this mixed workload, not browser paint or a transport ranking.

| Variant | Offered | Full | Partial | Cancelled | Rejected | Unexpected errors | Generator drops | HTTP calls | Full median ms | Full p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${table}

Main scheduled cancel intents: ${sum("plannedCancel")}; fired: ${sum("cancelFired")}; cancelled outcomes: ${sum("cancelled")}. Independently observed native SQL cancellations across warmup/main checkpoints: ${nativeCancels}. Request evidence rows including warmup: ${requestRows}; expected: ${expectedRows}; duplicate sequence indices: ${duplicateIndices}; evidence census valid: ${evidenceValid}.

All completed streams use the real bounded framing/parser/reducer, request IDs, contiguous sequences, atomic batch ID checks, summary validation and EOF completion rules. D root and enrichment share the same deadline. Cancelled streams are interrupted and are not mislabeled as completed protocol executions.

## Memory, connections and checkpoints

Application RSS high-water mark: ${f(mib(result.peak.rss))} MiB. Sampled heap-used peak: ${f(mib(result.peak.heapUsed))} MiB. Retained-heap drift: ${f(result.retainedHeapDriftMiB)} MiB; OLS slope: ${f(result.heapSlopeMiBPerMinute)} MiB/min. These are the isolated application-plus-simulator process; generator memory is logged separately and excluded. PostgreSQL/Nginx process RSS is not qualified. Five-second samples are in [samples.jsonl](${prefix}samples.jsonl) and [samples.csv](${prefix}samples.csv).

![Application memory timeline](${prefix}memory.svg)

![Observed database connections and debt](${prefix}connections.svg)

| Checkpoint | Main active minutes | Post-GC heap MiB | Post-GC RSS MiB | Observed DB backends | Owned requests | PG debt | Cleanup ms |
|---|---:|---:|---:|---:|---:|---:|---:|
${checkpointTable}

Warmup checkpoint 0 establishes the retained baseline. Post-GC RSS need not fall with heap; heap trend and resident memory are separate measurements. The RSS high-water mark comes from the application process resource usage, not only periodic samples. Finite point count, local synthetic data and forced GC between cycles limit inference: this does not prove zero memory leaks at every scale or for unlimited runtime.

Five-second sampled maxima: observed application PostgreSQL connections ${result.peak.appDb}, app accepted sockets ${result.peak.appSockets}, simulator accepted sockets ${result.peak.sourceSockets}, and active remote HTTP work ${result.peak.remoteHttp}. The simulator's own event-updated peakActive counter reached **${independentRemotePeak}**, independently of sampling; do not interpret the sampled value as a hard remote maximum. Maximum observed sample gap: ${f(maximumSampleGapSeconds)} seconds. Delivery is explicitly local_io: cancelled fetches can leave observed remote work until its own settlement; it is counted separately from PostgreSQL cancellation debt. Latest checkpoint cumulative unknown remote HTTP outcomes: ${last?.postGc?.status?.counters?.unknownRemoteOutcomes ?? "n/a"}. Cancellation before dispatch can make client cancellation counts differ from dispatched-provider unknown-outcome counts. No provider-stop or provider-wide concurrency cap is inferred from a local fetch abort.

## Final teardown and provenance

Final child reply/resources: ${JSON.stringify(result.closed)}. Independently observed owned soak backends after all pools close: ${result.remainingBackends}. Parent unhandled rejections: ${result.parentUnhandled.length}; parent listener warnings: ${result.parentWarnings.length}. Application warnings/rejections are recorded in each sample and final reply. The application exits naturally after server/pool closure; a forced exit fails teardown. Owned run lock and listeners are released. Database remains running.

Read [result.json](${prefix}result.json), [analysis.json](${prefix}analysis.json), [checkpoints.json](${prefix}checkpoints.json), [phases.json](${prefix}phases.json), [raw per-request observations](${prefix}requests.jsonl), and [manifest/source hashes](${prefix}manifest.json). Append-only run folders preserve failed/smoke evidence. Smoke is always preflight and never qualifies as the long soak. Current production gates remain in [implementation status](${prefix ? "../../" : "../../../"}implementation-status.md).

${auditExists ? `For this reviewed full run, [audit.json](${prefix}audit.json) records the post-run reporting revision: sampled maxima are labeled explicitly and the event-owned provider peak is reported separately. Traffic, telemetry, thresholds, execution result and manifest-listed runtime/harness source did not change. The original renderer and as-produced report are preserved beside the reviewed exports.` : ""}

Native probe snapshots are taken after the successful tenant B read but before their dedicated pool closes; the awaited finally closes that pool and independently observes zero native-name backends before persisting the checkpoint.

## Limits and references

${result.kind === "smoke" ? "This is a short harness preflight, not a long soak qualification." : "This is one 30-minute local single-application-process workload on small seeded data."} It does not close multi-day soak, fleet debt across application death, multiple replicas/fair tenant admission, production authentication/providers, PgBouncer/TLS/PG18, packet-loss/failover, browser paint, sustained maximum capacity or production SLO/release gates. The earlier local fault matrix remains separate evidence; no outage is silently added to this soak.

- [Node 24.13.0 memory/resource metrics](https://nodejs.org/download/release/v24.13.0/docs/api/process.html#processmemoryusage) and [event-loop delay](https://nodejs.org/download/release/v24.13.0/docs/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions).
- [PostgreSQL 17 activity observation](https://www.postgresql.org/docs/17/monitoring-stats.html).
`;
await writeFile(`${directory}/report.md`, render(""));
const prefix = relative(base, directory) + "/";
await writeFile(
  `${base}/${result.kind === "smoke" ? "smoke-report.md" : "report.md"}`,
  render(prefix),
);
await writeFile(
  `${base}/${result.kind === "smoke" ? "latest-smoke.json" : "latest.json"}`,
  JSON.stringify(
    {
      runId: result.runId,
      path: relative(base, directory),
      outcome: result.outcome,
      qualifiedLocalSoak: qualified,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  `[pqe] ${result.kind} report saved: ${relative(process.cwd(), directory)}/report.md; qualified=${qualified}`,
);
if (!evidenceValid) {
  process.exitCode = 1;
}
