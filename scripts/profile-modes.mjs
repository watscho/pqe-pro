// Measures what the requests of every mode really keep in memory, next to what the engine reserves
// for them. The PQE process answers plain HTTP and calls HTTPS services; both ends run here.
//
//   node scripts/profile-modes.mjs [--budget <MiB>,...] [--workload <name>,...] [--values <kind>,...]
//     [--rate <requests per second>] [--copies <n>] [--heap <MiB>] [--seconds <n>] [--parallel <n>] [--out <directory>]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  closedLoop,
  count,
  createCertificate,
  createClientAgent,
  describeHost,
  median,
  openLoop,
  send,
  startMeasured,
  startService,
} from "./profile-harness.mjs";
import { workloads } from "./profile-modes-contracts.mjs";
import { definition, valueKinds } from "./profile-modes-workloads.mjs";

const { values: options } = parseArgs({
  options: {
    budget: { type: "string", default: "128" },
    workload: { type: "string", default: Object.keys(workloads).join(",") },
    values: { type: "string", default: valueKinds.join(",") },
    copies: { type: "string" },
    heap: { type: "string" },
    rate: { type: "string" },
    seconds: { type: "string", default: "4" },
    parallel: { type: "string", default: "4" },
    out: { type: "string", default: "artifacts/memory" },
  },
});
const mib = 1024 * 1024;
const seconds = Number(options.seconds);

const tls = await createCertificate();

async function measure({ workload, values, budget }) {
  const { answers, path, request, plan: size } = definition(workload, values);
  const service = await startService(tls, answers);
  const measured = await startMeasured(
    {
      workload,
      values,
      memoryBytes: budget * mib,
      copies: options.copies ? Number(options.copies) : undefined,
      url: `https://localhost:${service.address().port}`,
      ca: tls.cert,
    },
    options.heap ? [`--max-old-space-size=${options.heap}`] : [],
  );
  const { port, plan } = measured;
  const agent = createClientAgent();
  const body = Buffer.from(JSON.stringify(request));
  const ask = () => send(port, agent, path, body);
  const clients = plan.maxExecutions;

  const phase = async (collect, durationMs) => {
    await measured.ask("start", { collect });
    await sleep(20);
    const results = options.rate
      ? await openLoop(Number(options.rate), durationMs, ask)
      : await closedLoop(clients, durationMs, ask);
    return { results, observed: await measured.ask("stop") };
  };
  // Compiles the code and opens the connections, which then belong to the baseline.
  await phase(false, 2000);
  const natural = await phase(false, seconds * 1000);
  const collected = await phase(true, Math.max(3000, seconds * 500));
  // Everybody at the same moment, twice as many as fit.
  const burst = await Promise.all(Array.from({ length: clients * 2 }, ask));
  await measured.close();
  agent.destroy();
  service.closeAllConnections();
  service.close();

  const done = natural.results.filter(({ outcome }) => outcome === "full");
  return {
    workload,
    values,
    budgetMiB: budget,
    rows: size.pageSize,
    groups: size.defer.length,
    plan,
    clients,
    outcomes: count(natural.results),
    perSecond: done.length / (natural.observed.elapsedMs / 1000),
    medianMs: median(done.map(({ durationMs }) => durationMs)),
    answerBytes: median(done.map(({ bytes }) => bytes)),
    cpuMsPerAnswer: natural.observed.cpuMs / natural.results.length,
    processorShare: natural.observed.cpuMs / natural.observed.elapsedMs,
    busiestShare: natural.observed.busiestShare,
    live: collected.observed.live,
    collectedOutcomes: count(collected.results),
    burst: count(burst),
    baseline: natural.observed.baseline,
    sampled: natural.observed.sampled,
    logical: collected.observed.logical,
    afterwards: collected.observed.afterwards,
    errors: [...natural.observed.errors, ...collected.observed.errors],
  };
}

const pending = options.budget
  .split(",")
  .flatMap((budget) =>
    options.workload
      .split(",")
      .flatMap((workload) =>
        options.values.split(",").map((values) => ({ workload, values, budget: Number(budget) })),
      ),
  );
const rows = [];
await Promise.all(
  Array.from({ length: Number(options.parallel) }, async () => {
    for (let next = pending.shift(); next; next = pending.shift()) {
      const row = await measure(next);
      rows.push(row);
      process.stderr.write(
        `[pqe] ${row.workload}, ${row.values}, ${row.budgetMiB} MiB: ${JSON.stringify(row.outcomes)}\n`,
      );
    }
  }),
);
const report = {
  node: process.version,
  host: describeHost(),
  seconds,
  rows,
};
await mkdir(options.out, { recursive: true });
await writeFile(join(options.out, "modes.json"), `${JSON.stringify(report, null, 2)}\n`);

const f = (value, digits = 1) => value.toFixed(digits);
const m = (bytes) => f(bytes / mib);
process.stdout.write(
  [
    "| Budget | Mode | Values | Clients | Reserved each | Live each | Live, all | Heap | RSS | Refused | Per second | CPU ms | Processor | Of a burst |",
    "| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map((row) => {
      const total = Object.values(row.outcomes).reduce((sum, value) => sum + value, 0);
      return `| ${[
        row.budgetMiB,
        row.workload,
        row.values,
        row.clients,
        f(row.plan.executionBytes / mib, 2),
        f(row.live.bytes / mib / Math.max(1, row.live.requests), 2),
        m(row.live.bytes),
        m(row.sampled.heapUsed + row.sampled.external - row.baseline),
        m(row.sampled.rss),
        `${f((100 * (row.outcomes["503"] ?? 0)) / total)} %`,
        f(row.perSecond),
        f(row.cpuMsPerAnswer),
        `${f(100 * row.processorShare, 0)} %`,
        `${row.burst.full ?? 0} of ${row.clients * 2}`,
      ].join(" | ")} |`;
    }),
    "",
  ].join("\n"),
);
// The accounting must always hold. As long as the processor keeps up, every request must also be
// answered in full or refused for lack of memory; without it requests run out of time.
const broken = rows.filter(
  ({ busiestShare, outcomes, live, afterwards, errors }) =>
    live.bytes > live.reserved ||
    afterwards.owned ||
    afterwards.reserved ||
    afterwards.quarantined ||
    errors.length ||
    (busiestShare < 0.9 &&
      Object.keys(outcomes).some((outcome) => outcome !== "full" && outcome !== "503")),
);
if (broken.length) {
  process.stderr.write(`${JSON.stringify(broken, null, 2)}\n`);
  process.exitCode = 1;
}
