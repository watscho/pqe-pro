import { readFile, writeFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
import { renderVersions } from "./observed-versions.mjs";

const directory = resolve(process.argv[2] ?? "");
if (!directory.startsWith(resolve("artifacts/delivery/fleet") + "/")) {
  throw new Error("FLEET_REPORT_PATH_REQUIRED");
}
const result = JSON.parse(await readFile(`${directory}/result.json`, "utf8"));
const manifest = JSON.parse(await readFile(`${directory}/manifest.json`, "utf8"));
const samples = JSON.parse(await readFile(`${directory}/samples.json`, "utf8"));
const final = JSON.parse(await readFile(`${directory}/journal-final.json`, "utf8"));
const matching = [];
for (const [file, expected] of Object.entries(manifest.sourceSha256)) {
  const actual = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  matching.push({ file, expected, actual, match: actual === expected });
}
const passed =
  result.checks.length === 6 &&
  result.checks.every((value) => value.status === "passed") &&
  result.remainingReaderBackends === 0 &&
  !result.cleanupFailure &&
  !result.monitorError &&
  !result.runtimeFailures.length &&
  !result.proxyErrors.length &&
  final.reservations.length === 0;
const scenario = (index) => result.checks[index]?.details;
const traffic = scenario(0);
const sql = scenario(1);
const http = scenario(2);
const restart = scenario(5);
const cohorts = traffic && restart ? [traffic.two, traffic.three, restart.recovery] : [];
const peakReader = Math.max(0, ...samples.map((value) => value.readerBackends.length));
const peakCancel = Math.max(
  0,
  ...samples.flatMap((value) => value.workers.map((item) => item.value.cancelTransports.peak)),
);
const history = [];
for (const name of (await readdir("artifacts/delivery/fleet")).sort()) {
  try {
    const run = JSON.parse(await readFile(`artifacts/delivery/fleet/${name}/result.json`, "utf8"));
    history.push({
      runId: run.runId,
      passed: run.checks.length === 6 && run.checks.every((value) => value.status === "passed"),
      failures: run.checks
        .filter((value) => value.status !== "passed")
        .map((value) => ({ name: value.name, reason: value.details })),
      remainingReaderBackends: run.remainingReaderBackends,
      cleanupFailure: run.cleanupFailure,
    });
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
      throw error;
    }
  }
}
const audit = {
  generatedAt: new Date().toISOString(),
  runId: result.runId,
  qualified: passed,
  listedSourceHashesMatch: matching.every((value) => value.match),
  sourceVerification: matching,
  history,
  notes: [
    "The manifest records the executable profile and source hashes before traffic.",
    "Source verification covers exactly the manifest-listed files; it is not a full dependency-tree or signed release attestation.",
    "Earlier failed runs are retained. Proxy reload acknowledgement was strengthened to observe old owned Nginx worker exit; simulator profiles are restored between scenarios and drain ordering uses a latch.",
    "Each recorded attempt has its own cleanup result and remaining reader count in the history.",
  ],
};
await writeFile(`${directory}/audit.json`, JSON.stringify(audit, null, 2) + "\n");
const f = (value) => Number(value).toFixed(2);
const rowLabels = [
  "Two → three processes and shared admission",
  "Five simultaneous SQL cancellation waves",
  "Ten HTTP cancellation waves",
  "Default graceful SIGTERM",
  "Explicit short drain cutoff",
  "Worker SIGKILL, coordinator reload and orphan recovery",
];
const date = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Tbilisi",
  dateStyle: "long",
}).format(new Date(result.finishedAt));
const render = (prefix) => `# Local multi-instance PostgreSQL qualification

Date: ${date} (Asia/Tbilisi). Run: **${result.runId}**. Outcome: **${passed ? "PASSED" : "FAILED"}**, ${result.checks.filter((value) => value.status === "passed").length}/6 scenarios. Listed source hashes still match: **${audit.listedSourceHashesMatch}**.

## Scope and method

Two, then three separate Node application/simulator processes use the real Catalog and Query Execution composition and Nginx, with the versions recorded in the manifest: ${renderVersions(manifest.versions)}. The only database is the guarded project-owned 127.0.0.1:55432/pqe_local_test cluster. Proxy port 9680 routes to applications 9681/9691/9701; each owns its adjacent simulator port. The normal preview and other DB suites are stopped. No seed/schema reset, cluster stop or external service fault occurs.

The [manifest](${prefix}manifest.json) records the executable profile and scoped source hashes before traffic. A separate coordinator process owns one canonical cluster-bound journal under ignored .runtime/fleet/, not a fresh per-run ledger. A private owner directory and PostgreSQL session advisory lock reject duplicate local ownership. Mutations validate strict generation identities and persist with file fsync, atomic rename and directory fsync before acknowledging admission. Each worker is bound once to an OS PID before it may connect. Diagnostics/faults use trusted parent IPC, with no public coordination or fault endpoint. See the [decision](${prefix ? "../../../" : "../../../../"}docs/adr/002-local-fleet-reservations.md).

## Connection envelope

| Allocation | Conservative maximum |
|---|---:|
| Business/source leases, 3 × 6 | 18 |
| Independent settlement probes, 3 × 1 | 3 |
| Coordinator | 1 |
| Operations/observer reserve | 8 |
| Authenticated subtotal including reserve | 30 |
| Transient CancelRequest transports, 3 × 6 | 18 |
| Total including transient transports and reserve | **48 ≤ 64 server max_connections** |

Reservations count running, draining and exited/orphan generations together; no surge slot exists. An occupied slot and a fourth slot are rejected. A local operation keeps its lease until SQL/cancel/rollback settlement or debt transfer, so cancellation does not admit a replacement early. Sampled reader-backend peak: **${peakReader}**, including the coordinator; per-worker event-updated cancel transport peak: **${peakCancel}**. CancelRequest transports are not authenticated pg_stat_activity rows. The arithmetic is a reserved upper envelope, not an observed peak of 48 or a sustainable-capacity measurement. The unchanged standalone pool-20 entry point is outside this admitted pool-6 profile.

## Executed scenarios

| Scenario | Status | Elapsed ms |
|---|---|---:|
${result.checks.map((value, index) => `| ${rowLabels[index] ?? value.name} | ${value.status} | ${f(value.durationMs)} |`).join("\n")}

Normal/recovery B/C/D cohorts: **${cohorts.reduce((sum, value) => sum + value.offered, 0)} logical attempts**, all full, with 90 attempts at 30/s on two workers, 180 at 60/s on three, then 90 at 30/s after replacement. Every upstream is observed. B/C use one HTTP call and D two with one original 1500 ms client budget; schemas/framing/request IDs, exact batch membership and tenant-A root identity are validated. Generator cap 64; observed peak in flight ${Math.max(0, ...cohorts.map((value) => value.peakInFlight))}, maximum start lag ${f(Math.max(0, ...cohorts.map((value) => value.maxStartLagMs)))} ms. These short fast-provider cohorts test routing/recovery; earlier browser timing evidence remains the B/C/D latency comparison.

**SQL:** ${sql?.sqlCancellations ?? "n/a"} cancellations, five waves of 18 independently observed waiting PostgreSQL operations, saturating all three six-connection pools/source gates. One wave waits on an observer-owned advisory lock and four on PgSleep. Three excess HTTP roots return 503. Wave cancellation/physical-cleanup time ranges ${f(Math.min(...(sql?.waves ?? []).map((value) => value.elapsedMs)))}–${f(Math.max(0, ...(sql?.waves ?? []).map((value) => value.elapsedMs)))} ms. Each next tenant-B read returns its own expected product, followed by tenant-A public reads; no scope reuse is accepted.

**HTTP:** ${http?.httpCancellations ?? "n/a"} streamed requests are cancelled after initial publication, in ten waves across three workers. All local execution/source resources release; 12 remote simulator operations per wave remain independently visible until the owner releases them. Unknown remote HTTP outcomes increase by ${http?.unknownRemoteOutcomes ?? "n/a"}. This is explicit local_io behavior, separately accounted from PostgreSQL debt.

**Graceful shutdown:** remove the target from shared routing, reload Nginx and independently wait for every previously observed owned proxy worker to exit. One new-config response alone is insufficient: it can coexist with an old worker's connection/routing table. A deliberately accepted, latched C request is then allowed to finish after SIGTERM while B/C/D on survivors all complete. Default drain 1500 ms, transport hard cutoff 5000 ms; the worker exits 0 with no hard cutoff, owned requests or debt. Old capacity remains reserved at 18 until OS exit and positive DB absence permit explicit reconciliation to 12. A separate test-only 150 ms drain cancels a blocked group with a valid partial/server_shutdown complete, zero pending cells and exit 0. This exercises the cancellation branch before the normal group deadline; it is not the default policy. The 5000 ms destructive socket branch and arbitrary nonsettling adapters are not qualified by these runs.

**Crash and durable reservation:** one identity-verified owned PostgreSQL backend is SIGSTOPed while PgSleep runs; an independent child watchdog sends guarded SIGCONT on a 15-second deadline or parent disconnect. Native local cancellation cannot confirm remote settlement: source debt=1, held lease=1, readiness=503. The coordinator persists localDebt=1 while retaining all six generation units before the worker is SIGKILLed. Two survivors still complete B/C/D. A graceful coordinator restart uses a different OS process and reloads the exact same journal; reserve stays 18, slot reuse is refused, and a still-running journal record cannot reconcile. After explicit exited transition, the stopped old backend remains independently visible and reconciliation returns false. Only after SIGCONT and observed backend disappearance can reconciliation remove that generation (18→12) and admission create a new UUID generation (12→18). A new run path or cleared process-local map never resets this budget. Inspect the [orphan journal](${prefix}journal-during-orphan.json) and raw before/reloaded snapshots.

## Cleanup, evidence and review

${samples.length} observations/checkpoint witnesses are in [samples.json](${prefix}samples.json), with a one-in-flight 100 ms monitor after initial topology qualification; this is sampled evidence, not every transition. It is explicitly paused while the coordinator is absent. Final journal reservations: **${final.reservations.length}**; independently observed reader backends after all processes close: **${result.remainingReaderBackends}**. Cleanup error: ${result.cleanupFailure ?? "none"}; monitor error: ${result.monitorError ?? "none"}; runtime warnings/unhandled failures: ${result.runtimeFailures.length}; proxy errors: ${result.proxyErrors.length}. All worker processes exit before final independent PostgreSQL observation. The owned cluster is left running.

The [raw result](${prefix}result.json), [final journal](${prefix}journal-final.json), process logs, [source/history audit](${prefix}audit.json) and subsequent regression evidence are retained. The audit lists earlier attempts and their cleanup outcomes when present. The audit records the corrected simulator reset/latch ordering and the genuine old-proxy-worker handoff gap. No ledger reset, hidden retry, relaxed assertion or discarded failed run is part of qualification. Reproduce serially with npm run test:fleet, with the preview and other DB suites stopped, then npm run dev to restore the preview.

## Limits

This qualifies one trusted single-host, three-generation local profile. The durable unit is the whole reserved generation, deliberately conservative; per-operation cross-host debt storage, distributed consensus/fencing, coordinator SIGKILL/stale-owner takeover, split brain, power loss and failover are open. A stale journal owner fails closed and needs explicit ownership investigation. All controlled tests use the same canonical journal. A replacement never overlaps an unreconciled old generation, so this does not establish a surge budget or production zero-downtime rollout.

Unmanaged processes, altered pool maxima, production auth/providers/telemetry, representative data, PgBouncer/TLS, PostgreSQL 18, network partitions and server crashes are outside this result. The prior 30-minute soak applies to its recorded source hashes; the new lifecycle/coordinator changes were not soaked for 30 minutes. Delivery remains local_io and makes no remote cancellation guarantee. No production release or deployment is implied.
`;
await writeFile(`${directory}/report.md`, render(""));
await writeFile(
  "artifacts/delivery/fleet/report.md",
  render(relative(resolve("artifacts/delivery/fleet"), directory) + "/"),
);
console.log(
  JSON.stringify({
    runId: result.runId,
    qualified: passed,
    sourceMatch: audit.listedSourceHashesMatch,
    samples: samples.length,
    peakReader,
    drainExitMs: Math.round(scenario(3)?.exitedMs),
    proxyReloadMs: result.proxyReloadMs?.map(Math.round),
    history: history.length,
  }),
);
if (!passed || !audit.listedSourceHashesMatch) {
  process.exitCode = 1;
}
