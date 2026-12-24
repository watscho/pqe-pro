// Confirms in CI that the only run of tests/resilience executed every scenario, kept the debt of the
// database outage and left nothing behind. The tests assert the same; this also fails if one of them
// did not run or the report is missing. The notice shows the load that the runner carried.
import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const root = "artifacts/delivery/resilience";
const runs = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory());
if (runs.length !== 1) {
  throw new Error(`Expected one resilience run in ${root}, found ${runs.length}`);
}
const directory = join(root, runs[0].name);
await access(join(directory, "report.md"));
const { checks, cleanupFailure, ownedBackendsAfterClose } = JSON.parse(
  await readFile(join(directory, "results.json"), "utf8"),
);
const details = (name) => checks.find((check) => check.name.startsWith(name))?.details;
const outage = details("owned PostgreSQL");
const observed = {
  passed: checks.filter(({ status }) => status === "passed").length,
  scenarios: checks.length,
  retainedNativeDebt: outage?.retainedNativeDebt,
  retainedHttpDebt: outage?.retainedHttpDebt,
  ownedBackendsAfterClose,
  cleanupFailure,
};
const expected = {
  passed: 8,
  scenarios: 8,
  retainedNativeDebt: 4,
  retainedHttpDebt: 16,
  ownedBackendsAfterClose: 0,
  cleanupFailure: null,
};
if (JSON.stringify(observed) !== JSON.stringify(expected)) {
  throw new Error(`Unexpected resilience result: ${JSON.stringify(observed)}`);
}
const load = [
  ...(details("open-loop")?.cohorts ?? []),
  { ...details("slow optional")?.cohort, slow: true },
].map(({ counts, offered, results, slow }) => {
  const name = slow ? "C with a slow source" : results[0].variant;
  return `${name}: ${counts.full} full, ${counts.partial} partial, ${counts.rejected} rejected of ${offered}`;
});
process.stdout.write(`::notice title=resilience, 8 of 8 scenarios::${load.join("; ")}\n`);
