// Confirms in CI that the only run of `npm run test:soak:smoke` or `npm run test:soak` offered its
// whole load, passed every checkpoint, closed everything and wrote its report as what it is, a
// preflight or a soak. The runner asserts the same; this also fails if it stopped early or the report
// is missing, and names the failure of a failed run.
//
//   node scripts/check-soak.mjs <smoke|soak>
import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const kinds = {
  smoke: {
    title: "Soak smoke",
    notice: "Soak smoke, a preflight and no soak result",
    qualification: "Preflight only, never long-soak evidence",
    warmup: 450,
    cycle: 600,
    cycles: 2,
  },
  soak: {
    title: "Thirty-minute soak",
    notice: "Thirty-minute soak on a shared runner",
    qualification: "30 minutes of active mixed load, excluding warmup/checkpoints",
    warmup: 3600,
    cycle: 9000,
    cycles: 6,
  },
};
const kind = process.argv[2];
if (!Object.hasOwn(kinds, kind ?? "")) {
  throw new Error("Name the expected run: smoke or soak");
}
const { title, notice, qualification, warmup, cycle, cycles } = kinds[kind];

const root = "artifacts/delivery/soak";
const runs = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory());
if (runs.length !== 1) {
  throw new Error(`Expected one soak run in ${root}, found ${runs.length}`);
}
const directory = join(root, runs[0].name);
const read = async (name) => JSON.parse(await readFile(join(directory, name), "utf8"));
const result = await read("result.json");
const { phases, configuration, peak } = result;
if (result.outcome !== "passed") {
  const last = phases.at(-1);
  const load = last ? `; ${last.label}: ${JSON.stringify(last.counts)}` : "";
  const text = `${result.failure}${load}`.replaceAll("%", "%25").replaceAll(/\r?\n/gu, "%0A");
  process.stdout.write(`::error title=${title} failed::${text}\n`);
  throw new Error(`${title} failed: ${result.failure}`);
}
await access(join(directory, "report.md"));
const [manifest, analysis, checkpoints] = await Promise.all(
  ["manifest.json", "analysis.json", "checkpoints.json"].map(read),
);
const observed = {
  kind: result.kind,
  qualification: manifest.qualification,
  qualifiedLocalSoak: analysis.qualifiedLocalSoak,
  evidenceValid: analysis.evidenceValid,
  offered: Object.fromEntries(phases.map(({ label, offered }) => [label, offered])),
  nativeCancellations: checkpoints.map(({ native }) => native.cancellations),
  databaseSessionsAtCheckpoints: checkpoints.map(({ database }) => database.total),
  remainingBackends: result.remainingBackends,
  proxyErrors: result.proxyErrors,
};
const expected = {
  kind,
  qualification,
  qualifiedLocalSoak: kind === "soak",
  evidenceValid: true,
  offered: Object.fromEntries([
    ["warmup", warmup],
    ...Array.from({ length: cycles }, (_, index) => [`cycle-${index + 1}`, cycle]),
  ]),
  nativeCancellations: Array(cycles + 1).fill(4),
  databaseSessionsAtCheckpoints: Array(cycles + 1).fill(0),
  remainingBackends: 0,
  proxyErrors: [],
};
if (JSON.stringify(observed) !== JSON.stringify(expected)) {
  throw new Error(`Unexpected ${kind} result: ${JSON.stringify(observed)}`);
}
const load = Object.entries(analysis.mainByVariant).map(
  ([variant, { offered, full, partial, cancelled }]) =>
    `${variant}: ${full} full, ${partial} partial, ${cancelled} cancelled of ${offered}`,
);
const lag = Math.max(...phases.map(({ maxLagMs }) => maxLagMs));
const mib = (bytes) => (bytes / 1024 / 1024).toFixed(0);
const limits = [
  `latest start ${lag.toFixed(0)} of ${configuration.maximumScheduleLagMs} ms`,
  `most in flight ${Math.max(...phases.map(({ peakInFlight }) => peakInFlight))} of ${configuration.clientCap}`,
  `memory ${mib(peak.rss)} of ${mib(configuration.maximumRssBytes)} MiB`,
  `heap growth ${result.retainedHeapDriftMiB.toFixed(1)} of ${mib(configuration.maximumRetainedHeapDriftBytes)} MiB`,
];
// The runner limits the slope only over the seven points of the full soak.
if (kind === "soak") {
  limits.push(
    `heap slope ${result.heapSlopeMiBPerMinute.toFixed(3)} of ${configuration.maximumHeapSlopeMiBPerMinute} MiB per minute`,
  );
}
process.stdout.write(`::notice title=${notice}::${[...load, ...limits].join("; ")}\n`);
