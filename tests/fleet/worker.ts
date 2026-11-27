import { once } from "node:events";
import { z } from "zod";
import { createApplication } from "../../src/server/app.ts";
import { createSimulator } from "../../src/server/simulator.ts";
import { installGracefulShutdown } from "../../src/server/lifecycle.ts";
import { loadPostgresConfig } from "../../src/catalog/infrastructure/postgres-config.ts";
import { PostgresExecutor } from "../../src/catalog/infrastructure/postgres-executor.ts";
import { PostgresCatalog } from "../../src/catalog/infrastructure/postgres-catalog.ts";
import { labScopeA, labScopeB } from "../../src/catalog/domain/lab-identities.ts";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import { OperationError } from "../../src/execution/application/ports.ts";
import { scenarioSchema } from "../../src/protocol/lab.ts";
import { workerBootSchema, requestSchema, workerSnapshotSchema } from "./contracts.ts";

if (!process.send) {
  throw new Error("FLEET_IPC_REQUIRED");
}
const boot = workerBootSchema.parse(JSON.parse(process.argv[2] ?? "null"));
const send = (value: unknown) => {
  if (process.connected) {
    process.send?.(value);
  }
};
let admit: () => void = () => {
  /* Explicit no-op: this callback has no owned work. */
};
const admitted = new Promise<void>((resolve) => {
  admit = resolve;
});
let claimed = false;
let source: PostgresExecutor | undefined;
const simulator = createSimulator();
let draining = false;
let warnings = 0;
let unhandled = 0;
process.on("warning", (error) => {
  if (error.name === "MaxListenersExceededWarning") {
    warnings++;
  }
});
process.on("unhandledRejection", () => {
  unhandled++;
});
let controllers: AbortController[] = [];
let wave: Promise<string[]> | undefined;
let waveActive = false;
const snapshot = () => {
  if (!app || !source) {
    throw new Error("WORKER_NOT_ADMITTED");
  }
  return workerSnapshotSchema.parse({
    status: app.snapshot(),
    ownedRequests: app.ownedRequests(),
    draining,
    cancelTransports: source.cancelTransports(),
    waveActive,
    warnings,
    unhandled,
  });
};
process.on("message", (raw) => {
  void (async () => {
    const { id, action, data } = requestSchema.parse(raw);
    let value: unknown = true;
    if (action === "admit") {
      if (claimed) {
        throw new Error("WORKER_ALREADY_ADMITTED");
      }
      claimed = true;
      admit();
    } else {
      const executor = source;
      if (!executor || !app) {
        throw new Error("WORKER_NOT_ADMITTED");
      }
      if (action === "snapshot") {
        value = snapshot();
      } else if (action === "scenario") {
        simulator.scenario(scenarioSchema.parse(data));
      } else if (action === "release") {
        simulator.release();
      } else if (action === "sqlStart") {
        if (waveActive || draining) {
          throw new Error("SQL_WAVE_ALREADY_ACTIVE");
        }
        const parsed = z
          .strictObject({ count: z.number().int().min(1).max(6), mode: z.enum(["sleep", "lock"]) })
          .parse(data);
        controllers = Array.from({ length: parsed.count }, () => new AbortController());
        waveActive = true;
        wave = Promise.all(
          controllers.map((controller) =>
            executor
              .read(
                labScopeA,
                {
                  signal: controller.signal,
                  clock: systemClock,
                  deadlineAtMs: systemClock.now() + 2500,
                  authorized: null,
                },
                "root",
                {
                  text:
                    parsed.mode === "sleep"
                      ? "/*fleet.sleep*/ SELECT pg_sleep(10)"
                      : "/*fleet.lock*/ SELECT pg_advisory_xact_lock_shared(782103,400)",
                },
              )
              .then(
                () => "ready",
                (error: unknown) =>
                  error instanceof OperationError ? error.code : "UNEXPECTED_SQL_ERROR",
              ),
          ),
        ).finally(() => {
          waveActive = false;
        });
      } else if (action === "sqlAbort") {
        controllers.forEach((controller) => controller.abort(new OperationError("CANCELLED", 499)));
      } else if (action === "sqlResults") {
        if (!wave) {
          throw new Error("SQL_WAVE_MISSING");
        }
        value = await wave;
      } else if (action === "tenantCheck") {
        const rows = await executor.read(
          labScopeB,
          {
            signal: new AbortController().signal,
            clock: systemClock,
            deadlineAtMs: systemClock.now() + 1000,
            authorized: null,
          },
          "root",
          {
            text: "SELECT name FROM pqe.catalog_product_cards WHERE id='00000000-0000-4000-8000-000000000001'",
          },
        );
        value = rows[0]?.name;
      } else {
        throw new Error("UNKNOWN_WORKER_ACTION");
      }
    }
    send({ type: "reply", id, ok: true, data: value });
  })().catch((error: unknown) => {
    const parsed = requestSchema.safeParse(raw);
    send({
      type: "reply",
      id: parsed.success ? parsed.data.id : 0,
      ok: false,
      code: error instanceof Error ? error.message.slice(0, 150) : "WORKER_FAILURE",
    });
  });
});
send({ type: "boot", data: { pid: process.pid, generation: boot.reservation.generation } });
const startup = setTimeout(() => {
  process.stderr.write("WORKER_ADMISSION_TIMEOUT\n");
  process.exitCode = 1;
  process.disconnect?.();
}, 5000);
await admitted;
clearTimeout(startup);
const config = await loadPostgresConfig();
const app = createApplication(simulator, `http://127.0.0.1:${boot.port + 1}`, {
  catalogCapacity: boot.reservation.capacity,
  catalogFactory: (budgets, metrics) => {
    const executor = new PostgresExecutor(config, budgets.catalog, {
      max: boot.reservation.capacity,
      applicationName: boot.reservation.applicationName,
    });
    source = executor;
    return {
      repository: new PostgresCatalog(executor, metrics),
      snapshot: () => executor.snapshot(),
      verify: () => executor.verify(),
      reconcile: () => executor.reconcile(),
      close: () => executor.close(),
    };
  },
});
const lifecycle = installGracefulShutdown(app, simulator, {
  drainMs: boot.drainMs,
  onDraining: () => {
    draining = true;
    send({ type: "event", data: { event: "draining", snapshot: snapshot() } });
  },
  onClosed: (report) => {
    send({ type: "closed", data: { report, snapshot: snapshot() } });
    if (process.connected) {
      process.disconnect?.();
    }
  },
});
process.once("disconnect", () => {
  void lifecycle.shutdown();
});
await app.verify();
simulator.scenario("fast");
simulator.server.listen(boot.port + 1, "127.0.0.1");
await once(simulator.server, "listening");
app.server.listen(boot.port, "127.0.0.1");
await once(app.server, "listening");
send({
  type: "ready",
  data: { pid: process.pid, generation: boot.reservation.generation, port: boot.port },
});
