import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Socket } from "node:net";
import { createApplication } from "../../src/server/app.ts";
import { createSimulator } from "../../src/server/simulator.ts";
import { loadPostgresConfig } from "../../src/catalog/infrastructure/postgres-config.ts";
import { PostgresExecutor } from "../../src/catalog/infrastructure/postgres-executor.ts";
import { PostgresCatalog } from "../../src/catalog/infrastructure/postgres-catalog.ts";
import { commandSchema, telemetrySchema } from "./contracts.ts";

if (!process.send) {
  throw new Error("OWNED_IPC_REQUIRED");
}
const send = (value: unknown) => process.send?.(value);
const applicationName = `pqe.soak.app.${process.pid}`;
const simulator = createSimulator();
simulator.scenario("slow");
const config = await loadPostgresConfig();
const app = createApplication(simulator, "http://127.0.0.1:9582", {
  catalogFactory: (budgets, metrics) => {
    const source = new PostgresExecutor(config, budgets.catalog, { max: 20, applicationName });
    return {
      repository: new PostgresCatalog(source, metrics),
      snapshot: () => source.snapshot(),
      verify: () => source.verify(),
      reconcile: () => source.reconcile(),
      close: () => source.close(),
    };
  },
});
const appSockets = new Set<Socket>();
const sourceSockets = new Set<Socket>();
app.server.on("connection", (socket) => {
  appSockets.add(socket);
  socket.once("close", () => appSockets.delete(socket));
});
simulator.server.on("connection", (socket) => {
  sourceSockets.add(socket);
  socket.once("close", () => sourceSockets.delete(socket));
});
let warnings = 0;
let unhandledRejections = 0;
let stopping = false;
process.on("warning", (error) => {
  if (error.name === "MaxListenersExceededWarning") {
    warnings++;
  }
});
process.on("unhandledRejection", () => {
  unhandledRejections++;
});
const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();
const resources = () =>
  Object.fromEntries(
    [...new Set(process.getActiveResourcesInfo())].map((name) => [
      name,
      process.getActiveResourcesInfo().filter((value) => value === name).length,
    ]),
  );
const snapshot = () => {
  const value = telemetrySchema.parse({
    status: app.snapshot(),
    ownedRequests: app.ownedRequests(),
    applicationSockets: appSockets.size,
    simulatorSockets: sourceSockets.size,
    memory: process.memoryUsage(),
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
    cpu: process.cpuUsage(),
    eventLoopP99Ms: histogram.percentile(99) / 1e6,
    resources: resources(),
    warnings,
    unhandledRejections,
  });
  histogram.reset();
  return value;
};
async function close(): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  app.drain();
  app.cancel();
  simulator.release();
  app.server.closeAllConnections();
  simulator.server.closeAllConnections();
  await Promise.all([
    new Promise<void>((resolve) => app.server.close(() => resolve())),
    new Promise<void>((resolve) => simulator.server.close(() => resolve())),
  ]);
  await app.close();
  histogram.disable();
  await nextTurn();
}
process.on("message", (raw) => {
  void (async () => {
    const { id, action } = commandSchema.parse(raw);
    if (action === "shutdown") {
      await close();
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await nextTurn();
      globalThis.gc?.();
      await nextTurn();
      globalThis.gc?.();
      send({ type: "closed", id, resources: resources(), warnings, unhandledRejections });
      process.disconnect?.();
      return;
    }
    if (action === "gc") {
      if (
        app.ownedRequests() ||
        Object.values(app.snapshot().active).some((value) => value !== 0) ||
        simulator.snapshot().active
      ) {
        throw new Error("GC_REQUIRES_SETTLED_OWNERSHIP");
      }
      await nextTurn();
      globalThis.gc?.();
      await nextTurn();
      globalThis.gc?.();
    }
    send({ type: "reply", id, value: snapshot() });
  })().catch((error: unknown) => {
    const parsed = commandSchema.safeParse(raw);
    send({
      type: "failure",
      id: parsed.success ? parsed.data.id : 0,
      code: error instanceof Error ? error.message.slice(0, 100) : "IPC_FAILURE",
    });
  });
});
process.once("SIGTERM", () => {
  void close().finally(() => {
    if (process.connected) {
      process.disconnect?.();
    }
  });
});
process.once("disconnect", () => {
  void close();
});
await app.verify();
simulator.server.listen(9582, "127.0.0.1");
await once(simulator.server, "listening");
app.server.listen(9581, "127.0.0.1");
await once(app.server, "listening");
send({ type: "ready", pid: process.pid, applicationName });
