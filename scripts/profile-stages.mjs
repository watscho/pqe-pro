// Measures where the time of a request goes: waiting for the services, for a turn, inside PQE, on the
// way to the client and in the browser. The first table splits the elapsed time, the others the
// processor time. The services answer after a fixed delay, so everything above it belongs to PQE.
//
//   node scripts/profile-stages.mjs [--workload <name>,...] [--values <kind>,...] [--rate <requests per second>,... | --rate none]
//     [--concurrent <groups at once>] [--seconds <n>] [--repeat <n>]
//     [--slowdown <factor>,... | --slowdown none] [--out <directory>]
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  closedLoop,
  count,
  createCertificate,
  createClientAgent,
  describeHost,
  median,
  openLoop,
  quantile,
  send,
  startMeasured,
  startService,
} from "./profile-harness.mjs";
import { workloads } from "./profile-modes-contracts.mjs";
import { authorizationMs, definition, rootMs } from "./profile-modes-workloads.mjs";
import { summarizeProfile } from "./profile-stages-classify.mjs";

const { values: options } = parseArgs({
  options: {
    workload: { type: "string", default: "page,card,enrich,search" },
    values: { type: "string", default: "typical" },
    rate: { type: "string", default: "60" },
    concurrent: { type: "string" },
    seconds: { type: "string", default: "2" },
    repeat: { type: "string", default: "3" },
    slowdown: { type: "string", default: "1,4" },
    out: { type: "string", default: "artifacts/performance" },
  },
});
const list = (text) => (text === "none" ? [] : text.split(","));
const durationMs = Number(options.seconds) * 1000;
const repeats = Number(options.repeat);
const repository = fileURLToPath(new URL("..", import.meta.url));
const tls = await createCertificate();

/** The elapsed time of one request, split along the chain that ends last. */
function splitRequest({ groupMs, groups, stream }, result, steps) {
  const one = (name) => steps.find((step) => step.name === name);
  const preparation = one("preparation");
  const root = one("root");
  const { index, call } = groups
    .map((name, position) => ({ index: position, call: one(name) }))
    .reduce((last, next) => (next.call.end > last.call.end ? next : last));
  const written = Math.max(
    ...steps.filter(({ name }) => name === "writer_accepted").map(({ end }) => end),
  );
  const took = ({ start, end }) => end - start;
  const services = authorizationMs + (root ? rootMs : 0) + groupMs[index];
  const turn = call.start - (root ?? preparation).end;
  const calls = took(call) + (root ? took(root) : 0) - (services - authorizationMs);
  const network = preparation.start - result.sentAt + (result.endedAt - written);
  const total = result.endedAt - result.sentAt;
  return {
    total,
    services,
    turn,
    calls,
    engine: total - services - turn - calls - network,
    network,
    ...(stream ? { first: result.firstAt - result.sentAt } : {}),
  };
}

async function startWorkload(workload, values) {
  const policy = options.concurrent
    ? { maxConcurrentGroups: Number(options.concurrent) }
    : undefined;
  const { answers, path, request } = definition(workload, values, policy);
  const service = await startService(tls, answers);
  const measured = await startMeasured({
    ...{ workload, values, policy, trace: true },
    // Neither memory nor a source limits the load, so only the processor can.
    memoryBytes: 1024 * 1024 * 1024,
    url: `https://localhost:${service.address().port}`,
    ca: tls.cert,
  });
  const agent = createClientAgent();
  const body = Buffer.from(JSON.stringify(request));
  const { route, groupMs } = workloads[workload];
  return {
    shape: { groupMs, groups: request.defer, stream: route === "ndjson" },
    measured,
    ask: () => send(measured.port, agent, path, body),
    async close() {
      await measured.close();
      agent.destroy();
      service.closeAllConnections();
      service.close();
    },
  };
}

async function measureServer(workload, values) {
  const { shape, measured, ask, close } = await startWorkload(workload, values);
  // Compiles the code and opens the connections.
  await closedLoop(64, 3000, ask);
  const rows = [];
  for (const rate of list(options.rate).map(Number)) {
    const runs = [];
    for (let run = 0; run < repeats; run++) {
      await measured.ask("trace");
      const results = await openLoop(rate, durationMs, ask);
      const { steps, threadShare, ...processor } = await measured.ask("traced");
      const byRequest = Map.groupBy(steps, ({ requestId }) => requestId);
      runs.push({
        results,
        threadShare,
        processor: perAnswer(processor, results.length),
        parts: results
          .filter(({ outcome }) => outcome === "full")
          .map((result) => splitRequest(shape, result, byRequest.get(result.requestId))),
      });
    }
    const parts = runs.flatMap((run) => run.parts);
    const middle = (read) => median(runs.map(read));
    rows.push({
      ...{ workload, values, rate },
      outcomes: count(runs.flatMap(({ results }) => results)),
      elapsed: {
        ...medians(parts),
        own95: quantile(
          parts.map(({ total, services, turn }) => total - services - turn),
          0.95,
        ),
      },
      threadShare: middle((run) => run.threadShare),
      processMs: middle(({ processor }) => processor.processMs),
      threadMs: middle(({ processor }) => processor.threadMs),
    });
  }
  // The profiles come last: they slow the process down, the first one the most.
  await measured.ask("profile");
  await closedLoop(32, 500, ask);
  await measured.ask("profiled");
  for (const row of rows) {
    await measured.ask("profile");
    const results = await openLoop(row.rate, durationMs, ask);
    const { errors, processor } = await measured.ask("profiled");
    row.profile = perAnswer(processor, results.length);
    row.errors = errors;
  }
  await close();
  return rows;
}

/** The median of every field on its own. */
function medians(rows) {
  return Object.fromEntries(
    Object.keys(rows[0]).map((key) => [key, median(rows.map((row) => row[key]))]),
  );
}

function perAnswer(value, answers) {
  return typeof value === "number"
    ? value / answers
    : Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [key, perAnswer(inner, answers)]),
      );
}

/** One script with the exports that the page needs. The files of PQE stay apart, so a profile names them. */
async function bundle(contents) {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: repository },
    ...{ bundle: true, write: false, format: "esm", platform: "browser", target: "es2022" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return outputFiles[0].text;
}
const imports = { zod: "/zod.js", react: "/react.js", "react-dom/client": "/react.js" };
const html = `<!doctype html><html lang="en"><title>PQE</title><main id="app"></main>
<script type="importmap">${JSON.stringify({ imports })}</script>
<script type="module" src="/scripts/profile-stages-page.mjs"></script></html>`;

async function pageFiles() {
  const [zod, react] = await Promise.all([
    bundle('export * from "zod";'),
    bundle(`export { createElement, useContext, createContext, useEffect, useLayoutEffect, useMemo,
      useState, useSyncExternalStore } from "react"; export { createRoot } from "react-dom/client";`),
  ]);
  const script = (body) => ({ contentType: "text/javascript", body });
  return async (url) => {
    const { pathname } = new URL(url);
    if (pathname === "/") {
      return { contentType: "text/html", body: html };
    }
    if (pathname === "/zod.js" || pathname === "/react.js") {
      return script(pathname === "/zod.js" ? zod : react);
    }
    const file = resolve(repository, `.${pathname}`);
    return ["dist", "scripts"].some((name) => file.startsWith(join(repository, name) + sep))
      ? script(await readFile(file, "utf8"))
      : { status: 404 };
  };
}

/** From the publication of an event in the server to the frame that shows it. */
function splitEvents(moments, publications) {
  const at = (name) => moments.filter((moment) => moment.name === name).map((moment) => moment.at);
  const [arrived, accepted, committed, painted] = [
    ...["arrived", "accepted", "committed", "painted"].map(at),
  ];
  const first = (times, since) => times.find((time) => time >= since) ?? Number.NaN;
  // The last event completes the answer; it arrives together with the last group or right after it.
  return publications.slice(0, -1).map((published) => {
    const arrival = first(arrived, published);
    const acceptance = first(accepted, arrival);
    const commit = first(committed, acceptance);
    return {
      network: arrival - published,
      accept: acceptance - arrival,
      render: commit - acceptance,
      paint: first(painted, commit) - commit,
    };
  });
}

async function measureBrowser(browser, files, workload, values) {
  const { measured, close } = await startWorkload(workload, values);
  const page = await browser.newPage();
  const address = new URL(`http://127.0.0.1:${measured.port}/`);
  address.searchParams.set("workload", workload);
  address.searchParams.set("values", values);
  await page.route("**/*", async (route) => route.fulfill(await files(route.request().url())));
  await page.goto(address.href);
  await page.waitForFunction(() => "runOnce" in globalThis);
  // From here on the page talks to the server without an observer in between.
  await page.unrouteAll();
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("Performance.enable");
  await devtools.send("Profiler.enable");
  await devtools.send("Profiler.setSamplingInterval", { interval: 250 });
  const spent = async () => {
    const { metrics } = await devtools.send("Performance.getMetrics");
    const read = (name) => metrics.find((metric) => metric.name === name).value * 1000;
    return {
      all: read("TaskDuration"),
      style: read("RecalcStyleDuration"),
      layout: read("LayoutDuration"),
    };
  };
  const run = async (times, observe) => {
    const answers = [];
    for (let index = 0; index < times; index++) {
      const before = await spent();
      const answer = await page.evaluate((flag) => globalThis.runOnce(flag), observe);
      const after = await spent();
      const main = Object.keys(after).map((key) => [key, after[key] - before[key]]);
      answers.push({ ...answer, main: Object.fromEntries(main) });
    }
    const failed = answers.find(({ status }) => status !== "complete");
    if (failed) {
      throw new Error(`The page ended with ${JSON.stringify(failed)}`);
    }
    return answers;
  };
  const times = Math.max(5, Math.round(durationMs / 700));
  await run(5, true);
  const rows = [];
  for (const slowdown of list(options.slowdown).map(Number)) {
    await devtools.send("Emulation.setCPUThrottlingRate", { rate: slowdown });
    await measured.ask("trace");
    const observed = await run(times, true);
    const steps = Map.groupBy((await measured.ask("traced")).steps, ({ requestId }) => requestId);
    const events = observed.flatMap(({ requestId, moments }) =>
      splitEvents(
        moments,
        steps
          .get(requestId)
          .filter(({ name }) => name === "publication")
          .map(({ end }) => end),
      ),
    );
    const plain = await run(times, false);
    await devtools.send("Profiler.start");
    await run(times, false);
    const { profile } = await devtools.send("Profiler.stop");
    rows.push({
      ...{ workload, values, slowdown, events: events.length },
      elapsed: medians(events),
      main: medians(plain.map(({ main }) => main)),
      profile: perAnswer(summarizeProfile(profile), times),
    });
  }
  await page.close();
  await close();
  return rows;
}

const each = async (measure) => {
  const rows = [];
  for (const workload of list(options.workload)) {
    for (const values of list(options.values)) {
      rows.push(...(await measure(workload, values)));
      process.stderr.write(`[pqe] ${workload}, ${values}\n`);
    }
  }
  return rows;
};
// One after another, because every measurement is of time.
const server = list(options.rate).length ? await each(measureServer) : [];
let browserRows = [];
if (list(options.slowdown).length) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve(repository, ".cache/playwright");
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const files = await pageFiles();
  try {
    browserRows = await each((workload, values) =>
      workloads[workload].route === "ndjson" && values !== "dense"
        ? measureBrowser(browser, files, workload, values)
        : [],
    );
  } finally {
    await browser.close();
  }
}
const report = {
  node: process.version,
  host: describeHost(),
  seconds: Number(options.seconds),
  concurrent: options.concurrent ? Number(options.concurrent) : null,
  server,
  browser: browserRows,
};
await mkdir(options.out, { recursive: true });
await writeFile(join(options.out, "stages.json"), `${JSON.stringify(report, null, 2)}\n`);

const f = (value, digits = 1) => (value === undefined ? "" : value.toFixed(digits));
function table(head, rows) {
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [
    line(head),
    line(head.map((_, index) => (index ? "---:" : "---"))),
    ...rows.map(line),
    "",
  ];
}
const stagesOf = (rows) => {
  const totals = {};
  for (const { profile } of rows) {
    for (const [stage, ms] of Object.entries(profile.stages)) {
      totals[stage] = Math.max(totals[stage] ?? 0, ms);
    }
  }
  return Object.keys(totals)
    .filter((stage) => totals[stage] >= 0.05)
    .sort((a, b) => totals[b] - totals[a]);
};
const nameOf = ({ workload, values }) =>
  values === "typical" ? workload : `${workload}, ${values}`;
const serverStages = stagesOf(server);
const browserStages = stagesOf(browserRows);
const subjects = ["the request", "the source answer", "the loader result", "the answer"];
process.stdout.write(
  [
    "Elapsed time of an answer in milliseconds, medians",
    "",
    ...table(
      [
        "Mode",
        "Per second",
        "First data",
        "Whole answer",
        "Services",
        "Turn",
        "Calls",
        "Engine",
        "To the client",
        "Own time, 95 %",
      ],
      server.map(({ elapsed: e, rate, ...row }) => [
        nameOf(row),
        rate,
        ...[e.first, e.total, e.services, e.turn, e.calls, e.engine, e.network, e.own95].map((ms) =>
          f(ms),
        ),
      ]),
    ),
    "Processor time of the server per answer in milliseconds; the stages are those of its JavaScript",
    "",
    ...table(
      ["Mode", "Per second", "Of one core", "Process", "Main thread", ...serverStages],
      server.map(({ profile, threadShare, processMs, threadMs, rate, ...row }) => [
        ...[nameOf(row), rate, `${f(100 * threadShare, 0)} %`, f(processMs), f(threadMs)],
        ...serverStages.map((stage) => f(profile.stages[stage] ?? 0, 2)),
      ]),
    ),
    "What the checks look at, in milliseconds of the server per answer",
    "",
    ...table(
      ["Mode", "Per second", ...subjects],
      server.map(({ profile, rate, ...row }) => [
        ...[nameOf(row), rate],
        ...subjects.map((subject) => f(profile.checks[subject] ?? 0, 2)),
      ]),
    ),
    ...(browserRows.length
      ? [
          "From the publication of an event to the frame that shows it in milliseconds, medians",
          "",
          ...table(
            ["Mode", "Slowdown", "To the page", "Read and check", "React", "Next frame"],
            browserRows.map(({ elapsed: e, slowdown, ...row }) => [
              ...[nameOf(row), slowdown],
              ...[e.network, e.accept, e.render, e.paint].map((ms) => f(ms)),
            ]),
          ),
          "Main thread of the browser per answer in milliseconds",
          "",
          ...table(
            ["Mode", "Slowdown", "All tasks", "Style", "Layout", ...browserStages],
            browserRows.map(({ main, profile, slowdown, ...row }) => [
              ...[nameOf(row), slowdown],
              ...[main.all, main.style, main.layout].map((ms) => f(ms)),
              ...browserStages.map((stage) => f(profile.stages[stage] ?? 0, 2)),
            ]),
          ),
        ]
      : []),
  ].join("\n"),
);
if (
  server.some(({ outcomes, errors }) => errors.length || Object.keys(outcomes).join() !== "full")
) {
  process.stderr.write(
    `${JSON.stringify(server.map(({ outcomes, errors }) => ({ outcomes, errors })))}\n`,
  );
  process.exitCode = 1;
}
