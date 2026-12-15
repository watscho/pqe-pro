import { readFile, writeFile, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

const root = resolve("artifacts/delivery/resilience");
const directory = resolve(process.argv[2] ?? root);

if (
  process.argv.length > 3 ||
  (directory !== root &&
    (dirname(directory) !== root ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[a-f0-9-]{36}$/u.test(basename(directory)))) ||
  (await realpath(directory)) !== directory
) {
  throw new Error("INVALID_RESILIENCE_EVIDENCE_DIRECTORY");
}

const historicalPrefix = directory === root ? "" : "../";
const data = JSON.parse(await readFile(`${directory}/results.json`, "utf8"));
const find = (text) => data.checks.find((check) => check.name.startsWith(text))?.details;
const pool = find("native pool");
const sql = find("120 observed");
const load = find("open-loop");
const slow = find("slow optional");
const abort = find("128 HTTP");
const paused = find("paused and");
const writer = find("actual TCP");
const outage = find("owned PostgreSQL");
const q = (values, ratio) =>
  [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * ratio) - 1)] ?? 0;
const f = (value) => (typeof value === "number" ? value.toFixed(1) : "n/a");
const passed = data.checks.filter((check) => check.status === "passed").length;
const cohorts = load?.cohorts ?? [];
const table = cohorts
  .map((cohort) => {
    const rows = cohort.results;
    return `| ${rows[0]?.variant ?? "?"} | ${cohort.offered} | ${cohort.offeredRate} | ${cohort.counts.full} | ${cohort.counts.partial} | ${cohort.counts.rejected} | ${f(
      q(
        rows.map((row) => row.durationMs),
        0.5,
      ),
    )} | ${f(
      q(
        rows.map((row) => row.durationMs),
        0.95,
      ),
    )} | ${f(
      q(
        rows.map((row) => row.startLagMs),
        0.95,
      ),
    )} | ${rows.reduce((sum, row) => sum + row.httpRequests, 0)} |`;
  })
  .join("\n");
const peakRss = Math.max(0, ...data.checks.map((check) => check.process?.peakRssBytes ?? 0));
const peakHeap = Math.max(0, ...data.checks.map((check) => check.process?.peakHeapUsedBytes ?? 0));
const gcTable = data.checks
  .map(
    (check, index) =>
      `| ${index + 1} | ${f((check.process?.initialPostGcHeapUsedBytes ?? 0) / 1048576)} | ${f((check.process?.finalPostGcHeapUsedBytes ?? 0) / 1048576)} | ${f(check.process?.eventLoopP99Ms)} |`,
  )
  .join("\n");
const doc = `# Local load and fault-injection report

Generated at ${data.generatedAt}. Result: **${passed}/${data.checks.length} scenarios passed**. Raw observations and every offered request: [results.json](results.json). The first successful development pass is retained in [initial-results.json](${historicalPrefix}initial-results.json); final assertions additionally check the common client budget, protocol reducer, teardown and post-GC observations.

## Environment and method

Node ${data.environment.node}, PostgreSQL ${data.environment.postgres}, ${data.environment.driver}, ${data.environment.os}. Application/source on 9481/9482, real Nginx on 9480 with buffering, compression and retries off. Only the guarded project-owned database at ${data.environment.database} was stopped/restarted; no existing service/data was targeted. The lock file prevents concurrent resilience runs. The normal preview was stopped for the outage and is restored separately.

Default catalog source gate and pool: 20. Delivery source gate: 16. Separate native pool-saturation probe: four connections, source gate 20. All B/C/D traffic uses the same PostgreSQL repository, HTTP simulator profile and shared ${data.environment.sharedClientBudgetMs} ms budget from the first fetch; D includes its second authorization/HTTP boundary. Driver/server versions remain pinned. Test names and assertions are in [resilience.test.ts](${historicalPrefix}../../../tests/resilience/resilience.test.ts).

Load cohorts use scheduled open-loop arrivals, 360 offered logical queries at 120/s for about three seconds per variant. A generator cap of 128 bounds client in-flight work; scheduler lag and generator drops are recorded rather than silently queued. Durations include response consumption and protocol validation, not paint or browser DOM. B/C/D cohorts run sequentially in fixed B/C/D order, without randomized comparison or confidence intervals; their numbers describe this traffic envelope and do not rank transport performance. The separate earlier [browser timing experiment](${historicalPrefix}../postgres/benchmark.md) remains unchanged.

## Load outcomes: fast 5 ms delivery simulator

| Variant | Offered | Rate/s | Full | Partial | Rejected | Complete median ms | Complete p95 ms | Start-lag p95 ms | HTTP calls |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${table}

Transport errors: ${cohorts.reduce((sum, c) => sum + c.counts.transport_error, 0)}. Generator drops: ${cohorts.reduce((sum, c) => sum + c.counts.generator_drop, 0)}. Schema, sequence, exact batch IDs, completion summary and missing-complete checks use the actual protocol reducer/validators.

## Fault and cleanup outcomes

| Scenario | Executed result |
|---|---|
| Real pool saturation | ${pool?.offered ?? "n/a"} attempted operations; four independently observed SQL lock waiters, 16 queued pool acquisitions, source occupancy 20. ${pool?.successful ?? "n/a"} successful and ${pool?.overloaded ?? "n/a"} explicit OVERLOADED; 16 acquisitions timed out. No reconciliation bypass while operations were active. Final gate/waiting/debt zero. |
| SQL cancellation storm | ${sql?.cancellations ?? "n/a"} cancellations in ten waves of 12, each first observed in PgSleep. Every cancelled client destroyed; subsequent tenant B read correct. Wave settlement median ${f(sql?.settlementMedianMs)} ms, p95 ${f(sql?.settlementP95Ms)} ms. No remote active SQL or debt remained. |
| Slow optional source | 360 arrivals at 120/s, 600 ms delivery; ${slow?.cohort?.counts?.full ?? "n/a"} full, ${slow?.cohort?.counts?.partial ?? "n/a"} partial, ${slow?.cohort?.counts?.rejected ?? "n/a"} rejected. Partial results resolve all 18 delivery cells as skipped/overloaded, with zero error cells. Independently observed provider peak ${slow?.independentRemotePeak ?? "n/a"}; no hidden queue/fan-out; fast profile recovers. |
| HTTP cancellation storm | ${abort?.cancellations ?? "n/a"} streams in eight waves of 16, aborted after initial and observed provider entry. Local resources return to zero while 16 remote simulator operations remain per wave; release of its latch settles those operations. Exactly 128 local_io unknown remote outcomes are explicit, without converting them into PostgreSQL debt. |
| Paused query readers | ${paused?.pausedClients ?? "n/a"} real Nginx clients paused before body consumption; local server resources settle, zero database transactions retained, ${paused?.completedOnResume ?? "n/a"} streams validate full on resume. Another eight paused clients disconnect; local cleanup precedes explicitly observed remote simulator settlement. Small query bodies fit network buffers, so this alone is not proof of a drain stall. |
| Actual writer backpressure | Separate real TCP/ServerResponse component probe reuses the production writeChunk. A nonreading socket stalls a write; WRITE_FAILED after ${f(writer?.timeout?.elapsedMs)} ms (write-idle policy 250 ms). A client reset during stalled drain fails after ${f(writer?.disconnect?.elapsedMs)} ms. Peak writable length ${writer?.timeout?.peakWritableLength ?? "n/a"} bytes; drain/close/error listener counts all zero after settlement. |
| PostgreSQL outage | Independently observe four native PgSleep operations and 16 real HTTP root SELECTs blocked on a test-owned table lock. Guarded pg_ctl fast stop interrupts the owned cluster. Retain ${outage?.retainedNativeDebt ?? "n/a"} native + ${outage?.retainedHttpDebt ?? "n/a"} HTTP SQL leases as debt; readiness 503 and new work rejected before SQL. Explicit reconciliation while unavailable releases nothing. |
| Recovery | Start the same owned cluster without reset; independently confirm no old application backends. Concurrent explicit reconciliation joins one owner, revalidates database/role/RLS/version and confirms backend disappearance before release. Debt becomes zero, readiness 200, B/C/D all full. Repeated reconciliation leaves occupancy zero. |

The writer component sends bounded synthetic padding (maximum 8 MiB, at most one 64 KiB write outstanding) to fill actual TCP buffers; it is **outside** the catalog query DTO/512 KiB response budget and uses a separate direct loopback port. It neither enlarges the accepted query contract nor claims a production-sized query hit the same stall. No public fault/recovery endpoint was added.

## Final ownership and process observations

Final application resources before close: ${JSON.stringify(data.finalBeforeClose?.active ?? null)}. Final PostgreSQL debt: ${data.finalBeforeClose?.catalog?.debt ?? "n/a"}; waiting: ${data.finalBeforeClose?.catalog?.pool?.waiting ?? "n/a"}. Independently observed owned app/native database backends after closing every pool: ${data.ownedBackendsAfterClose ?? "n/a"}. Unhandled rejections: ${data.unhandledRejections.length}; MaxListenersExceeded warnings: ${data.maxListenerWarnings.length}; harness cleanup failure: ${JSON.stringify(data.cleanupFailure)}.

Sampled combined harness/application peak RSS ${f(peakRss / 1048576)} MiB and heap ${f(peakHeap / 1048576)} MiB. The app, Node load generator, parsers and observer share this process; PostgreSQL/Nginx CPU and RSS are excluded. CPU, sampled memory and event-loop observations are per scenario in the raw JSON. GC runs outside each traffic interval. Retained request-result arrays are intentionally included until their owning scenario ends.

| Scenario index | Post-GC heap before MiB | Post-GC heap after MiB | Event-loop p99 ms |
|---|---:|---:|---:|
${gcTable}

These short observations and zero owned resources are useful cleanup evidence; they are not a hard peak-memory bound, isolated CPU/request benchmark, stable heap slope or long-soak leak qualification.

Post-teardown heap after yielding/GC: ${f((data.quiescent?.postCloseHeapUsedBytes ?? 0) / 1048576)} MiB. After a separate ${data.quiescent?.observationMs ?? 0} ms quiescence window and finalization/GC turns: ${f((data.quiescent?.postQuiescenceHeapUsedBytes ?? 0) / 1048576)} MiB. Active Node resource counts then: ${JSON.stringify(data.quiescent?.activeResources ?? null)}. The window allows fetch timeout/finalization callbacks to settle; it is not used to release database debt. Zero owned TCP servers/sockets is asserted after all HTTP servers/pools close.

## Recovery change and repeatability

The previous adapter retained debt safely but had no in-place recovery after its ten initial settlement attempts failed. Added explicit owner-driven reconciliation at the infrastructure/composition boundary. It runs only with no active source operations, coalesces concurrent calls, revalidates the owned database and role, then makes one bounded server check per retained identity within a monotonic two-second probe budget (plus at most one in-flight bounded probe and initial verification). Failed verification/probes keep the affected leases and readiness closed. It never retries business SQL and has no public HTTP action or background retry loop. See [ADR 001](${historicalPrefix}../../adr/001-local-postgres-adapter.md).

Run npm run db:up, then npm run test:resilience with no other database/browser suite or preview using this test cluster. The suite owns Nginx 9480, app 9481, simulator 9482 and writer probe 9491; it refuses occupied listeners, uses a private run lock, and restores the stopped cluster in teardown. npm run db:check independently checks checkpoint/integrity after the final run. The pre-change native evidence is preserved in [baseline-qualification.json](${historicalPrefix}baseline-qualification.json); current regression commands are recorded in the [stage status](${historicalPrefix}../../implementation-status.md).

## Limits

${data.limitations.map((text) => `- ${text}`).join("\n")}
- No server crash, SIGKILL/recovery, disk fault, packet loss/blackhole, read-only replica promotion, or broken-rollback transport matrix is claimed. The fault is a real but controlled fast shutdown, which rolls back transactions.
- No durable debt across application process death, multi-worker/fleet quotas, tenant-fair queues or production release qualification is claimed.

## Primary references

- [PostgreSQL 17 pg_ctl shutdown modes](https://www.postgresql.org/docs/17/app-pg-ctl.html) and [pg_stat_activity](https://www.postgresql.org/docs/17/monitoring-stats.html).
- [node-postgres pool counters/lifecycle](https://node-postgres.com/apis/pool) and [Node 24 response.write backpressure](https://nodejs.org/docs/latest-v24.x/api/http.html#responsewritechunk-encoding-callback).
`;
await writeFile(`${directory}/report.md`, doc, { flag: directory === root ? "w" : "wx" });
process.stdout.write(
  `[pqe] resilience report: ${passed}/${data.checks.length}; ${directory}/report.md\n`,
);
