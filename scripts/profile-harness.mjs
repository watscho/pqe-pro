// What scripts/profile-modes.mjs and scripts/profile-stages.mjs share: the HTTPS services that PQE
// calls, the process that they measure and the clients.
import { execFileSync, fork } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { arch, cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

/** Milliseconds that processes on one machine can compare. */
export function now() {
  return performance.timeOrigin + performance.now();
}

/** A temporary key and certificate for `localhost`. */
export async function createCertificate() {
  const directory = await mkdtemp(join(tmpdir(), "pqe-modes-"));
  const [key, cert] = [join(directory, "service.key"), join(directory, "service.pem")];
  try {
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
        ...["-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );
    return { key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8") };
  } finally {
    await rm(directory, { recursive: true });
  }
}

/** An HTTPS service that answers every route with a prepared body after its delay. */
export async function startService(tls, answers) {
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

/** Runs scripts/profile-modes-server.mjs with `settings` and asks it for one action after another. */
export async function startMeasured(settings, nodeOptions = []) {
  const child = fork(
    new URL("profile-modes-server.mjs", import.meta.url),
    [JSON.stringify(settings)],
    { execArgv: ["--expose-gc", ...nodeOptions] },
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
  return {
    port,
    plan,
    ask(action, options = {}) {
      const answer = answered(action);
      child.send({ action, ...options });
      return answer;
    },
    async close() {
      child.removeAllListeners("exit");
      child.send({ action: "close" });
      await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}

/** Closes an idle connection before the server does after five seconds, so no request meets a closed one. */
export function createClientAgent() {
  return new Agent({ keepAlive: true, maxSockets: 1024, timeout: 3000 });
}

/** Sends one request and notes when it left and when each piece of the answer arrived. */
export function send(port, agent, path, body) {
  return new Promise((resolve, reject) => {
    const sentAt = now();
    const request = httpRequest(
      {
        ...{ host: "127.0.0.1", port, agent, path, method: "POST" },
        headers: { "content-type": "application/json", "content-length": body.length },
      },
      (response) => {
        const chunks = [];
        let firstAt;
        response.on("data", (chunk) => {
          firstAt ??= now();
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          const endedAt = now();
          const text = Buffer.concat(chunks).toString();
          const requestId = response.headers["x-pqe-request-id"];
          const times = { sentAt, firstAt, endedAt, durationMs: endedAt - sentAt };
          resolve({ requestId, ...times, ...outcomeOf(response.statusCode, text) });
        });
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}
function outcomeOf(status, text) {
  if (status !== 200) {
    return { outcome: String(status) };
  }
  const last = JSON.parse(text.trimEnd().split("\n").at(-1));
  const reasons = new Set(
    Array.from(text.matchAll(/"reason":"([a-z_]+)"/giu), ([, reason]) => reason),
  );
  reasons.delete("finished");
  return {
    outcome: [(last.completion ?? last).status, ...reasons].join(" "),
    bytes: text.length,
  };
}

/** Keeps `clients` requests running. A refused client tries again after half a second. */
export async function closedLoop(clients, durationMs, ask) {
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
export async function openLoop(perSecond, durationMs, ask) {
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

/** The value below which the given share of `values` lies. */
export function quantile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
}
export function median(values) {
  return quantile(values, 0.5);
}
export function count(results) {
  const counts = {};
  for (const { outcome } of results) {
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
}

export function describeHost() {
  return {
    os: `${platform()} ${release()} ${arch()}`,
    processor: cpus()[0]?.model ?? "unknown",
    processors: cpus().length,
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
  };
}
