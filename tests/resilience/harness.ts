import assert from "node:assert/strict";
import { once } from "node:events";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { createServer as portProbe } from "node:net";
import type { Server } from "node:http";
import type { Client } from "pg";
import { z } from "zod";
import { createApplication } from "../delivery/server.ts";
import { createSimulator } from "../delivery/simulator.ts";
import { PostgresExecutor } from "../postgres/reader.ts";
import { PostgresCatalog } from "../postgres/catalog.ts";
import { loadPostgresConfig } from "../postgres/config.ts";
import { localPostgresTarget } from "../postgres/target.ts";
import { BoundedGate } from "../delivery/resources.ts";
import { FixtureError } from "../delivery/fixtures.ts";
import { deliveryStatusSchema } from "../delivery/status.ts";
import {
  deliveryReducer,
  readSnapshot,
  readEnrichment,
  enrichmentRequest,
} from "../delivery/protocol.ts";
import { observer, until } from "../postgres/helpers.ts";

export { observer, until };
export const baseUrl = "http://127.0.0.1:9480";
export const httpApplicationName = `pqe.resilience.http.${process.pid}`;
export const requestBody = Object.freeze({
  protocolVersion: 1,
  query: "products.list.v1",
  input: { categoryId: "chairs", sort: "newest", deliveryContextId: "demo-home" },
  defer: ["delivery"],
});
export const pause = (ms: number) =>
  new Promise<void>((resolveWait) => setTimeout(resolveWait, ms));

export async function command(args: readonly string[]): Promise<void> {
  await new Promise<void>((resolveExit, reject) => {
    const child = spawn(process.execPath, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (value) => {
      output = (output + String(value)).slice(-3000);
    });
    child.stderr.on("data", (value) => {
      output = (output + String(value)).slice(-3000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("OWNED_COMMAND_TIMEOUT"));
    }, 20_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolveExit();
      } else {
        reject(new Error(`Owned command failed (${code}): ${output}`));
      }
    });
  });
}

async function listen(server: Server, port: number): Promise<void> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
}
export async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}
async function stopChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const done = once(child, "exit");
  child.kill("SIGQUIT");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  try {
    await done;
  } finally {
    clearTimeout(timer);
  }
}

export async function startComparison() {
  await new Promise<void>((resolveFree, reject) => {
    const probe = portProbe();
    probe.once("error", reject);
    probe.listen(9480, "127.0.0.1", () =>
      probe.close((error) => (error ? reject(error) : resolveFree())),
    );
  });
  const config = await loadPostgresConfig();
  const simulator = createSimulator();
  let executor: PostgresExecutor | undefined;
  const app = createApplication(simulator, "http://127.0.0.1:9482", {
    catalogFactory: (budgets, metrics) => {
      const source = new PostgresExecutor(config, budgets.catalog, {
        applicationName: httpApplicationName,
        max: 20,
      });
      executor = source;
      return {
        repository: new PostgresCatalog(source, metrics),
        snapshot: () => source.snapshot(),
        verify: () => source.verify(),
        reconcile: () => source.reconcile(),
        close: () => source.close(),
      };
    },
  });
  const runtime = resolve(localPostgresTarget().directory, "..", "nginx-9480");
  await mkdir(`${runtime}/body`, { recursive: true });
  await mkdir(`${runtime}/proxy`, { recursive: true });
  await mkdir(`${runtime}/logs`, { recursive: true });
  const template = await readFile("infra/nginx.conf.template", "utf8");
  await writeFile(
    `${runtime}/nginx.conf`,
    template
      .replaceAll("__RUNTIME__", runtime)
      .replaceAll("__APP_PORT__", "9481")
      .replaceAll("__PORT__", "9480"),
  );
  let nginx: ChildProcess | undefined;
  const close = async () => {
    app.drain();
    app.cancel();
    simulator.release();
    if (nginx) {
      await stopChild(nginx);
    }
    await closeServer(app.server);
    await closeServer(simulator.server);
    await app.close();
  };
  try {
    await app.verify();
    await listen(simulator.server, 9482);
    await listen(app.server, 9481);
    nginx = spawn(
      process.env.PQE_NGINX_BIN ?? "nginx",
      ["-p", `${runtime}/`, "-c", `${runtime}/nginx.conf`, "-g", "daemon off;"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const proxyErrors: string[] = [];
    nginx.stderr?.on("data", (value) => {
      proxyErrors.push(String(value).slice(0, 1000));
    });
    nginx.on("error", (error) => {
      proxyErrors.push(error.message);
    });
    await until(
      async () => {
        try {
          const response = await fetch(`${baseUrl}/health`);
          return response.ok && response.headers.get("x-pqe-proxy") === "nginx";
        } catch {
          return false;
        }
      },
      Boolean,
      5000,
    );
    assert.ok(executor);
    return { app, simulator, executor, proxyErrors, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function status() {
  const response = await fetch(`${baseUrl}/__test/status`);
  assert.equal(response.status, 200);
  return deliveryStatusSchema.parse(await response.json());
}
export async function settled(remote = true) {
  return until(
    status,
    (value) =>
      Object.values(value.active).every((count) => count === 0) &&
      (!remote || value.simulator.active === 0),
    5000,
  );
}
export async function activity(admin: Client, applicationName: string) {
  const result = await admin.query<{
    pid: number;
    state: string;
    wait_event: string | null;
    backend_start: Date;
  }>("SELECT pid,state,wait_event,backend_start FROM pg_stat_activity WHERE application_name=$1", [
    applicationName,
  ]);
  return result.rows;
}
let nativeIndex = 0;
export async function native(poolSize: number, sourceCapacity = poolSize) {
  const gate = new BoundedGate(sourceCapacity);
  const name = `pqe.resilience.native.${process.pid}.${++nativeIndex}`;
  const instance = new PostgresExecutor(await loadPostgresConfig(), gate, {
    max: poolSize,
    applicationName: name,
  });
  await instance.verify();
  return { instance, gate, name };
}
export function observe<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({
      ok: false,
      code:
        error instanceof FixtureError
          ? error.code
          : error instanceof Error
            ? error.name
            : "UNKNOWN",
    }),
  );
}

export const loadRequestSchema = z.enum(["B", "C", "D"]);
export type Variant = z.infer<typeof loadRequestSchema>;
export interface RequestResult {
  variant: Variant;
  status: "full" | "partial" | "rejected" | "transport_error" | "generator_drop";
  httpStatus: number;
  httpRequests: number;
  durationMs: number;
  startLagMs: number;
  skippedCells: number;
  errorCells: number;
  /** Why a request ended without an answer. */
  error?: string;
}
export async function runQuery(variant: Variant): Promise<Omit<RequestResult, "startLagMs">> {
  const started = performance.now();
  let requests = 0;
  const signal = AbortSignal.timeout(1500);
  const send = async (path: string, body: unknown, accept: string) => {
    requests++;
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept },
      body: JSON.stringify(body),
      signal,
    });
  };
  const result = (
    state: RequestResult["status"],
    httpStatus: number,
    counts = { skipped: 0, error: 0 },
  ) => ({
    variant,
    status: state,
    httpStatus,
    httpRequests: requests,
    durationMs: performance.now() - started,
    skippedCells: counts.skipped,
    errorCells: counts.error,
  });
  try {
    const response = await send(
      variant === "C" ? "/v1/query/ndjson" : "/v1/query/json",
      variant === "D" ? { ...requestBody, defer: [] } : requestBody,
      variant === "C" ? "application/x-ndjson" : "application/json",
    );
    if (!response.ok) {
      await response.arrayBuffer();
      return result("rejected", response.status);
    }
    const requestId = response.headers.get("x-pqe-request-id");
    assert.ok(requestId);
    const reducer = deliveryReducer(variant !== "D", requestId);
    if (variant === "C") {
      const text = await response.text();
      text
        .trimEnd()
        .split("\n")
        .forEach((line) => reducer.accept(JSON.parse(line)));
      reducer.end();
      const terminal = reducer.snapshot.completion;
      assert.ok(terminal);
      assert.ok(terminal.status === "full" || terminal.status === "partial");
      return result(terminal.status, response.status, terminal.summary);
    }
    const root = readSnapshot(await response.json(), variant !== "D", requestId);
    reducer.accept(root.initial);
    root.patches.forEach((patch) => reducer.accept(patch));
    reducer.accept(root.completion);
    reducer.end();
    if (variant === "B") {
      assert.ok(root.completion.status === "full" || root.completion.status === "partial");
      return result(root.completion.status, response.status, root.completion.summary);
    }
    const ids = root.initial.page.items.map((item) => item.id);
    const extra = await send("/v1/enrichment", enrichmentRequest(ids), "application/json");
    if (!extra.ok) {
      await extra.arrayBuffer();
      return result("rejected", extra.status);
    }
    const value = readEnrichment(await extra.json(), ids, extra.headers.get("x-pqe-request-id"));
    return result(value.status, extra.status, {
      skipped: value.items.filter((item) => item.result.status === "skipped").length,
      error: value.items.filter((item) => item.result.status === "error").length,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError", "TypeError"].includes(error.name)
    ) {
      const cause: unknown = error.cause;
      return {
        ...result("transport_error", 0),
        error: cause instanceof Error ? `${error.name}: ${cause.message}` : error.name,
      };
    }
    throw error;
  }
}

export async function openLoop(variant: Variant, count = 360, rate = 120) {
  const pending = new Set<Promise<void>>();
  const results: RequestResult[] = [];
  const errors: unknown[] = [];
  const started = performance.now();
  const loop = performance.eventLoopUtilization();
  let peakInFlight = 0;
  for (let index = 0; index < count; index++) {
    const due = started + (index * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 0) {
      await pause(wait);
    }
    const lag = Math.max(0, performance.now() - due);
    if (pending.size >= 128) {
      results.push({
        variant,
        status: "generator_drop",
        httpStatus: 0,
        httpRequests: 0,
        durationMs: 0,
        startLagMs: lag,
        skippedCells: 0,
        errorCells: 0,
      });
      continue;
    }
    const task = runQuery(variant)
      .then((value) => {
        results.push({ ...value, startLagMs: lag });
      })
      .catch((error: unknown) => {
        errors.push(error);
      })
      .finally(() => pending.delete(task));
    pending.add(task);
    peakInFlight = Math.max(peakInFlight, pending.size);
  }
  await Promise.all(pending);
  if (errors.length) {
    throw new AggregateError(errors, "LOAD_RESPONSE_VALIDATION_FAILED");
  }
  assert.equal(results.length, count);
  const counts = Object.fromEntries(
    ["full", "partial", "rejected", "transport_error", "generator_drop"].map((key) => [
      key,
      results.filter((row) => row.status === key).length,
    ]),
  );
  return {
    offered: count,
    offeredRate: rate,
    generatorCap: 128,
    peakInFlight,
    elapsedMs: performance.now() - started,
    clientUtilization: performance.eventLoopUtilization(loop).utilization,
    counts,
    results,
  };
}

type Cohort = Awaited<ReturnType<typeof openLoop>>;
export type LoadReply = { readonly cohort: Cohort } | { readonly error: string };

/** Starts the process of the clients (`load.ts`); the caller closes it. */
export function startLoad() {
  const child = fork("tests/resilience/load.ts", [], { execArgv: [] });
  const exited = once(child, "exit");
  return {
    async run(variant: Variant) {
      const loop = performance.eventLoopUtilization();
      child.send(variant);
      const reply = await Promise.race<LoadReply>([
        once(child, "message").then(([message]) => message as LoadReply),
        exited.then(() => ({ error: "LOAD_PROCESS_EXITED" })),
      ]);
      if ("error" in reply) {
        throw new Error(reply.error);
      }
      const applicationUtilization = performance.eventLoopUtilization(loop).utilization;
      return { ...reply.cohort, applicationUtilization };
    },
    async close() {
      child.disconnect();
      await exited;
    },
  };
}

/**
 * What a failed load has to say: the requests without an answer, how late the clients ran, and how
 * busy both processes were. A share near 1 means that the machine was too slow for the load.
 */
export function unanswered(cohort: Cohort & { applicationUtilization: number }): string {
  const lost = cohort.results.filter((row) => row.status === "transport_error");
  return JSON.stringify({
    counts: cohort.counts,
    elapsedMs: Math.round(cohort.elapsedMs),
    peakInFlight: cohort.peakInFlight,
    clientUtilization: Number(cohort.clientUtilization.toFixed(2)),
    applicationUtilization: Number(cohort.applicationUtilization.toFixed(2)),
    maxStartLagMs: Math.round(Math.max(...cohort.results.map((row) => row.startLagMs))),
    slowestAnswerMs: Math.round(
      Math.max(0, ...cohort.results.filter((row) => row.httpStatus).map((row) => row.durationMs)),
    ),
    lost: lost.slice(0, 8).map(({ variant, error, httpRequests, durationMs, startLagMs }) => ({
      variant,
      error,
      httpRequests,
      durationMs: Math.round(durationMs),
      startLagMs: Math.round(startLagMs),
    })),
  });
}

export function quantile(values: readonly number[], ratio: number): number {
  return [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * ratio) - 1)] ?? 0;
}
export function processSampler() {
  globalThis.gc?.();
  const initialPostGcHeapUsedBytes = process.memoryUsage().heapUsed;
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const cpu = process.cpuUsage();
  const start = performance.now();
  let peakRss = 0;
  let peakHeap = 0;
  const sample = () => {
    const memory = process.memoryUsage();
    peakRss = Math.max(peakRss, memory.rss);
    peakHeap = Math.max(peakHeap, memory.heapUsed);
  };
  sample();
  const timer = setInterval(sample, 25);
  return () => {
    clearInterval(timer);
    sample();
    histogram.disable();
    const usage = process.cpuUsage(cpu);
    globalThis.gc?.();
    return {
      elapsedMs: performance.now() - start,
      peakRssBytes: peakRss,
      peakHeapUsedBytes: peakHeap,
      initialPostGcHeapUsedBytes,
      finalPostGcHeapUsedBytes: process.memoryUsage().heapUsed,
      cpuUserMs: usage.user / 1000,
      cpuSystemMs: usage.system / 1000,
      eventLoopP99Ms: Number.isFinite(histogram.percentile(99))
        ? histogram.percentile(99) / 1e6
        : 0,
      scope:
        "Combined in-process app, load generator and observer harness; excludes PostgreSQL and Nginx CPU; sampled peaks and short post-GC observations are not hard bounds or long-soak leak proof",
    };
  };
}
