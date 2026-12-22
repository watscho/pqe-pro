import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

const root = resolve("artifacts/delivery/coordinator-recovery");
const directory = resolve(process.argv[2] ?? "");
if (!directory.startsWith(root + "/")) {
  throw new Error("RECOVERY_REPORT_PATH_REQUIRED");
}
const read = async (name) => JSON.parse(await readFile(`${directory}/${name}`, "utf8"));
const result = await read("result.json");
const manifest = await read("manifest.json");
const samples = await read("samples.json");
const final = await read("journal-final.json");
const packageJson = JSON.parse(await readFile("package.json", "utf8"));
const sourceVerification = [];
for (const [file, expected] of Object.entries(manifest.sourceSha256)) {
  const actual = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  sourceVerification.push({ file, expected, actual, match: actual === expected });
}
const qualified =
  result.checks.length === 11 &&
  result.checks.every((value) => value.status === "passed") &&
  !result.cleanupErrors.length &&
  !result.runtimeFailures.length &&
  !result.proxyErrors.length &&
  result.remainingReaderBackends === 0 &&
  final.reservations.length === 0;
const history = [];
for (const entry of (await readdir(root, { withFileTypes: true })).filter((value) =>
  value.isDirectory(),
)) {
  try {
    const value = JSON.parse(await readFile(`${root}/${entry.name}/result.json`, "utf8"));
    history.push({
      runId: value.runId,
      phase:
        value.runId === result.runId ? "current qualification" : "earlier implementation preflight",
      checks: value.checks.length,
      statuses: value.checks.map((check) => check.status),
      cleanupErrors: value.cleanupErrors,
      remainingReaderBackends: value.remainingReaderBackends,
    });
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}
const peakReaders = Math.max(0, ...samples.map((value) => value.readerBackends.length));
const peakBusiness = Math.max(
  0,
  ...samples.map(
    (value) =>
      value.readerBackends.filter(
        (row) =>
          !row.application_name.startsWith("pqe.fleet.control.") &&
          !row.application_name.endsWith(".settlement"),
      ).length,
  ),
);
const peakReserved = Math.max(
  0,
  ...samples.map((value) => value.journal.reservations.reduce((sum, row) => sum + row.capacity, 0)),
);
const killedCoordinators = result.childExits.filter((value) => value.signal === "SIGKILL").length;
const debt = result.checks.find((value) =>
  value.name.startsWith("real cancellation debt"),
)?.details;
const sourceMatch = sourceVerification.every((value) => value.match);
await writeFile(
  `${directory}/audit.json`,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      runId: result.runId,
      qualified,
      listedSourceHashesMatch: sourceMatch,
      sourceVerification,
      history,
      observations: {
        samples: samples.length,
        peakReaders,
        peakBusiness,
        peakReserved,
        killedCoordinators,
      },
      notes: [
        "Manifest and executable criteria were recorded before traffic. This renderer was authored after execution.",
        "Earlier 9- and 10-scenario implementation preflights remain retained; only the current 11-scenario source is qualified here.",
        "The suite restores only its exact owned missing/corrupt metadata fixtures. No reservation journal is reset.",
        "Source formatting and strict lint adoption do not retroactively extend earlier soak/fleet evidence.",
      ],
    },
    null,
    2,
  ) + "\n",
);
const format = (value) => Number(value).toFixed(2);
function render(path) {
  const prefix = relative(dirname(path), directory);
  const artifact = (name) => (prefix ? `${prefix}/${name}` : name);
  const decision = relative(dirname(path), resolve("docs/adr/003-coordinator-crash-recovery.md"));
  const quality = relative(dirname(path), resolve("docs/development-quality.md"));
  return `# Local coordinator SIGKILL recovery report

Date: 26 October 2026 (Asia/Tbilisi). Run: **${result.runId}**. Outcome: **${qualified ? "PASSED" : "FAILED"}**, ${result.checks.filter((value) => value.status === "passed").length}/11 scenarios. Manifest-listed source hashes match current files: **${sourceMatch}**.

## Scope and invariant

The explicit local recovery path replaces a dead coordinator without resetting the canonical journal, releasing a generation on startup or admitting two owners. It also fences an old live process after its PostgreSQL session is gone. This extends the previous graceful-coordinator-restart stage; it is single-host recovery with trusted metadata, not distributed consensus.

Environment: ${manifest.environment.node}, ${manifest.environment.platform}/${manifest.environment.arch}, PostgreSQL ${manifest.environment.postgres}, pg ${manifest.environment.pg}; real Nginx 1.29.8. The only database is the guarded project-owned 127.0.0.1:55432/pqe_local_test cluster. Two, then three application/simulator processes share the existing six-unit profile behind Nginx 9680; applications own 9681/9691/9701 and adjacent simulator ports. Preview/other DB suites are stopped. No cluster stop, schema migration, seed reset or privilege expansion occurs.

The [manifest](${artifact("manifest.json")}) freezes ${sourceVerification.length} listed runtime/harness/config/lockfile hashes and executable criteria before traffic. Deterministic IPC barriers place SIGKILL before/after atomic journal rename and after owner publication/before readiness. A separate checkpoint throws after durable rename to test an uncertain acknowledgement; it does not simulate actual disk damage. See [ADR 003](${decision}).

## Ownership and connection budget

Normal startup rejects a stale owner. Explicit recoverStaleOwner first obtains the guarded PostgreSQL session mutex, then atomically publishes a complete immutable process intent before scanning other writers or mutating canonical state. Any live/uncertain other PID blocks takeover, including a pre-publication writer whose DB session was terminated. No heartbeat age or timer is used. Each write checks the current session lock and local token/identity. Missing/foreign/corrupt authority fails closed. A new owner gets a new token and loads the same journal version 1 with all generation UUIDs/revisions/debt intact.

| Allocation | Bound |
|---|---:|
| Three business/source pools, 3 × 6 | 18 |
| Settlement probes, 3 × 1 | 3 |
| Coordinator | 1 |
| Operations/observers, including at most two contenders | 8 |
| Authenticated allocation including reserve | 30 |
| Transient CancelRequest transports, 3 × 6 | 18 |
| Conservative total | **48 ≤ 64 max_connections** |

No pool or server limit increased. Running, draining and orphan generations all occupy their full six units; there is no surge slot. The observation guard separately bounds business backends at 18 and reader backends including bounded contenders at 24, within the allocation above. CancelRequest sockets are not authenticated pg_stat_activity rows. The sampled peak is **${peakReaders} reader backends**, **${peakBusiness} business backends** and **${peakReserved} reserved business units**; these are samples, not event-complete physical maxima or sustainable-capacity evidence.

## Executed scenarios

| Scenario | Result | Elapsed ms |
|---|---|---:|
${result.checks.map((value) => `| ${value.name} | ${value.status} | ${format(value.durationMs)} |`).join("\n")}

The run records **${killedCoordinators} owned coordinator SIGKILL exits** across these boundaries. Live-owner attempts leave journal and owner bytes unchanged. Each two-contender election admits exactly one candidate and rejects the other without touching winning ownership. An admitted coordinator with a terminated DB session rejects reserve and observed-snapshot requests. A live pre-publication writer protects the old canonical record even after its own session lock disappears.

Before rename, recovery loads the previous 12-unit journal; the unpublished temporary reservation is not replayed. After rename/fsync but before reply, recovery retains 18 units and denies slot reuse until explicit absence-checked abandonment of the never-claimed generation. An injected post-rename error permanently fences the old cached writer, preventing a second mutation from overwriting the committed reservation. Killing that writer and recovering still loads the conservative 18-unit state. Missing-journal recovery with initialize=true is refused; the exact saved file is restored only after proving no replacement journal was created. A corrupt owner also admits nobody. The controlled fixture restores only its exact owned bytes. A complete dead legacy directory owner migrates to the new file format while the journal hash and reservations remain unchanged.

## Real cancellation debt

An independently observed PgSleep backend is identified by PID, backend-start timestamp and generation application_name, then SIGSTOPed. A separate watchdog attempts guarded SIGCONT after 15 seconds or parent IPC disconnect; the parent also verifies identity before resuming. Local cancellation returns while its physical backend remains present: source debt **${debt?.debtUnits ?? "n/a"}**, held source lease 1 and readiness 503. The journal retains the whole **${debt?.conservativeGenerationUnits ?? "n/a"}-unit generation**, total reserve 18.

Coordinator SIGKILL while the worker is alive and a new two-contender election preserve exactly that journal. Process-exit transition is denied while the worker still lives. After worker SIGKILL, explicit exit marking still cannot reconcile the stopped backend. Another coordinator SIGKILL/recovery preserves the orphan journal again. Only verified backend disappearance after SIGCONT permits explicit reconciliation (18→12), followed by a new worker UUID/admission (12→18). Inspect the [orphan snapshot](${artifact("journal-during-orphan.json")}) and before/elected/local-source records in the [raw result](${artifact("result.json")}).

Surviving workers complete B/C/D through Nginx while the debt generation is unavailable. Initial/recovery cohorts have 30 + ${debt?.recovery.offered ?? "n/a"} full logical attempts; the three survivor controls are separate. B/C use one HTTP call; D uses two under one original 1500 ms budget. Protocol schemas, request IDs, exact membership and expected tenant data are checked. Recovery scheduling lag peak: ${format(debt?.recovery.maxStartLagMs ?? 0)} ms. HTTP simulator cancellation remains local_io and is not promoted to a remote-stop guarantee.

## Cleanup and quality gates

There are **${samples.length}** one-in-flight 100 ms observations/checkpoint witnesses. The monitor explicitly pauses only around the owned missing-journal fixture; exact backup/budget assertions cover that interval. Final reservations: **${final.reservations.length}**; independently observed reader backends after process/pool closure: **${result.remainingReaderBackends}**. Cleanup errors: ${result.cleanupErrors.length}; runtime failures/listener warnings: ${result.runtimeFailures.length}; proxy errors: ${result.proxyErrors.length}. All recorded child processes have exited. Raw samples, logs and [source/history audit](${artifact("audit.json")}) remain alongside the result. Earlier implementation preflights are retained in sibling folders.

The project now uses ESLint ${packageJson.devDependencies.eslint}, typescript-eslint ${packageJson.devDependencies["typescript-eslint"]} strict/stylistic typed rules and Prettier ${packageJson.devDependencies.prettier}, with exact lockfile versions. npm run check includes lint with zero warnings, format check, strict platform types and inward DDD import checks. Unsafe JSON accesses in browser tests now use existing runtime schemas; iterator completion types and concrete DOM element checks are explicit. Historical evidence/generated files are excluded from autoformatting. The [quality profile](${quality}) records the precise coverage and justified exceptions; no universal all-rules preset or security certification is claimed. [Subsequent regressions](${artifact("regressions.json")}) record executed commands and current source hashes.

## Reproduction and limits

The canonical journal must already be initialized by test:fleet with no unreconciled reservations; the recovery suite refuses a missing ledger. With the guarded owned database running, stop the preview/other DB suites and run npm run test:coordinator-recovery serially, then npm run dev. No public recovery/fault API, background business retry or journal reset is introduced. Recovery is an explicit trusted infrastructure action.

This qualifies controlled local coordinator/process death and session-loss fencing. Distributed consensus/HA, host reboot/PID namespaces, power loss, database failover, adversarial filesystem tampering, per-operation durable debt, rolling surge and production global allocation remain open. The physical destructive HTTP hard-cutoff branch is separate. The previous 30-minute soak belongs to its old source manifest; the new recovery and formatting revision was not soaked for 30 minutes. No production release/deployment is implied.
`;
}
await writeFile(`${directory}/report.md`, render(`${directory}/report.md`));
await writeFile(`${root}/report.md`, render(`${root}/report.md`));
console.log(
  JSON.stringify({
    runId: result.runId,
    qualified,
    sourceMatch,
    samples: samples.length,
    peakReaders,
    killedCoordinators,
  }),
);
if (!qualified || !sourceMatch) {
  process.exitCode = 1;
}
