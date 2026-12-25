// Measures what the requests of every mode really keep in memory, next to what the engine reserves
// for them. The PQE process answers plain HTTP and calls HTTPS services; both ends run here.
//
//   node scripts/profile-modes.mjs [--budget <MiB>,...] [--workload <name>,...] [--values <kind>,...]
//     [--rate <requests per second>] [--copies <n>] [--heap <MiB>] [--seconds <n>] [--parallel <n>] [--out <directory>]
import { execFileSync, fork } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { definition, valueKinds, workloads } from "./profile-modes-workloads.mjs";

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

const directory = await mkdtemp(join(tmpdir(), "pqe-modes-"));
const [key, cert] = [join(directory, "service.key"), join(directory, "service.pem")];
execFileSync(
  "openssl",
  [
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost"],
    ...["-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert],
  ],
  { stdio: "ignore" },
);
const tls = { key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8") };
await rm(directory, { recursive: true });

/** An HTTPS service that answers every route with a prepared body after its delay. */
async function startService(answers) {
  const bodies = Object.fromEntries(
    Object.entries(answers).map(([name, { delayMs, body }]) => [
      `/${name}`,
      { delayMs, body: Buffer.from(JSON.stringify(body)) },
    ]),
  );
  const server = createServer(tls, (request, response) => {
    const { delayMs, body } = bodies[request.url];
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" }).end(body);
    }, delayMs);
  });
  await new Promise((resolve) => {
    server.listen(0, "localhost", resolve);
  });
  return server;
}

function send(port, agent, path, body) {
  return new Promise((resolve, reject) => {
    const sent = performance.now();
    const request = httpRequest(
      {
        ...{ host: "127.0.0.1", port, agent, path, method: "POST" },
        headers: { "content-type": "application/json", "content-length": body.length },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          const durationMs = performance.now() - sent;
          if (response.statusCode !== 200) {
            resolve({ outcome: String(response.statusCode), durationMs });
            return;
          }
          const last = JSON.parse(text.trimEnd().split("\n").at(-1));
          const { status } = last.completion ?? last;
          const reasons = new Set(
            Array.from(text.matchAll(/"reason":"([a-z_]+)"/giu), ([, reason]) => reason),
          );
          reasons.delete("finished");
          const outcome = [status, ...reasons].join(" ");
          resolve({ outcome, durationMs, bytes: text.length });
        });
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** Keeps `clients` requests running. A refused client tries again after half a second. */
async function closedLoop(clients, durationMs, ask) {
  const results = [];
  const end = performance.now() + durationMs;
  await Promise.all(
    Array.from({ length: clients }, async (_, index) => {
      await sleep(index * 15);
      while (performance.now() < end) {
        const result = await ask();
        results.push(result);
        if (result.outcome === "503") {
          await sleep(500);
        }
      }
    }),
  );
  return results;
}

/** Starts requests at random moments, `perSecond` on average, as independent users do. */
async function openLoop(perSecond, durationMs, ask) {
  const running = [];
  const end = performance.now() + durationMs;
  let next = performance.now();
  while (next < end) {
    await sleep(Math.max(0, next - performance.now()));
    running.push(ask());
    next -= (Math.log(1 - Math.random()) * 1000) / perSecond;
  }
  return Promise.all(running);
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}
function count(results) {
  const counts = {};
  for (const { outcome } of results) {
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

async function measure({ workload, values, budget }) {
  const { answers, path, request, plan: size } = definition(workload, values);
  const service = await startService(answers);
  const child = fork(
    new URL("profile-modes-server.mjs", import.meta.url),
    [
      JSON.stringify({
        workload,
        values,
        memoryBytes: budget * mib,
        copies: options.copies ? Number(options.copies) : undefined,
        url: `https://localhost:${service.address().port}`,
        ca: tls.cert,
      }),
    ],
    {
      execArgv: ["--expose-gc", ...(options.heap ? [`--max-old-space-size=${options.heap}`] : [])],
    },
  );
  const waiting = new Map();
  const failed = new Promise((_, reject) => {
    child.once("exit", (code) => {
      reject(new Error(`The measured process ended with ${code}`));
    });
  });
  failed.catch(() => undefined);
  const answered = (action) =>
    Promise.race([failed, new Promise((resolve) => waiting.set(action, resolve))]);
  child.on("message", ({ action, value }) => waiting.get(action)?.(value));
  const { port, plan } = await answered("ready");
  const agent = new Agent({ keepAlive: true, maxSockets: 1024 });
  const body = Buffer.from(JSON.stringify(request));
  const ask = () => send(port, agent, path, body);
  const clients = plan.maxExecutions;

  const phase = async (collect, durationMs) => {
    child.send({ action: "start", collect });
    await sleep(20);
    const results = options.rate
      ? await openLoop(Number(options.rate), durationMs, ask)
      : await closedLoop(clients, durationMs, ask);
    child.send({ action: "stop" });
    return { results, observed: await answered("stop") };
  };
  // Compiles the code and opens the connections, which then belong to the baseline.
  await phase(false, 2000);
  const natural = await phase(false, seconds * 1000);
  const collected = await phase(true, Math.max(3000, seconds * 500));
  // Everybody at the same moment, twice as many as fit.
  const burst = await Promise.all(Array.from({ length: clients * 2 }, ask));
  child.removeAllListeners("exit");
  child.send({ action: "close" });
  await new Promise((resolve) => child.once("exit", resolve));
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
  host: {
    os: `${platform()} ${release()} ${arch()}`,
    processor: cpus()[0]?.model ?? "unknown",
    processors: cpus().length,
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  },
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
