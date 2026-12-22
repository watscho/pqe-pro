import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { QueryRequestHandler } from "../../src/execution/presentation/node/query-server.ts";
import { createDeliveryEngine } from "./engine.ts";
import { HttpDelivery } from "./batch-client.ts";
import { createBudgets, LocalMetrics, systemClock } from "./resources.ts";
import { FixtureError } from "./fixtures.ts";
import { readJson } from "./control-body.ts";
import type { Simulator } from "./simulator.ts";
import { deliveryStatusSchema, scenarioSchema } from "./status.ts";
import { fixtureCatalogFactory, type CatalogFactory } from "./catalog.ts";
import { fixtureScopeA } from "./identities.ts";
import type { TrustedScope } from "./inputs.ts";

export function createApplication(
  simulator: Simulator,
  sourceUrl: string,
  options: { catalogFactory?: CatalogFactory; scope?: TrustedScope; catalogCapacity?: number } = {},
) {
  const budgets = createBudgets(options.catalogCapacity ?? 20);
  const metrics = new LocalMetrics();
  const catalog = (options.catalogFactory ?? fixtureCatalogFactory)(budgets, metrics);
  const identityScope = Object.freeze({ ...(options.scope ?? fixtureScopeA) });
  const engine = createDeliveryEngine({
    repository: catalog.repository,
    delivery: new HttpDelivery(sourceUrl, budgets.delivery, metrics),
    scope: identityScope,
    clock: systemClock,
    budgets,
    metrics,
    catalogStatus: () => catalog.snapshot(),
  });
  const handler = new QueryRequestHandler(engine);
  const requests = new Set<AbortController>();
  let idlePromise: Promise<void> | undefined;
  let resolveIdle: (() => void) | undefined;
  const waitForIdle = (): Promise<void> => {
    if (requests.size === 0) {
      return Promise.resolve();
    }
    idlePromise ??= new Promise<void>((resolve) => {
      resolveIdle = resolve;
    });
    return idlePromise;
  };
  let draining = false;
  const snapshot = () => {
    const current = catalog.snapshot();
    return deliveryStatusSchema.parse({
      counters: metrics.snapshot(),
      active: {
        preparations: engine.preparations.active,
        executions: engine.executions.active,
        catalog: budgets.catalog.active,
        delivery: budgets.delivery.active,
        quarantine: engine.quarantined,
        catalogOperations: current.activeOperations,
      },
      simulator: simulator.snapshot(),
      deliveryCapacityScope: "local_io",
      catalog: current,
    });
  };
  const server = createServer((request, response) => {
    const controller = new AbortController();
    requests.add(controller);
    const disconnect = () => {
      if (!response.writableFinished) {
        controller.abort(new FixtureError("CANCELLED", 499));
      }
    };
    response.once("close", disconnect);
    void (async () => {
      const path = request.url?.split("?")[0];
      if (!/^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/u.test(request.headers.host ?? "")) {
        throw new FixtureError("FORBIDDEN", 403);
      }
      const catalogStatus = catalog.snapshot();
      const ready =
        !draining && engine.ready && (catalogStatus.kind !== "postgres" || catalogStatus.healthy);
      if (path === "/health") {
        response.writeHead(ready ? 200 : 503, { "content-type": "application/json" }).end(
          JSON.stringify({
            ready,
            source: catalogStatus.kind,
            serverVersion: catalogStatus.kind === "postgres" ? catalogStatus.serverVersion : null,
            proxyRequired: true,
          }),
        );
        return;
      }
      if (draining && !path?.startsWith("/v1/")) {
        throw new FixtureError("SERVER_SHUTDOWN", 503);
      }
      const origin = request.headers.origin;
      if (origin && origin !== `http://${request.headers.host}`) {
        throw new FixtureError("FORBIDDEN", 403);
      }
      if (request.method === "GET" && path === "/__test/status") {
        response
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify(snapshot()));
        return;
      }
      if (request.method === "POST" && path === "/__test/scenario") {
        const parsed = z
          .strictObject({ profile: scenarioSchema })
          .safeParse(await readJson(request, controller.signal));
        if (!parsed.success) {
          throw new FixtureError("INVALID_REQUEST", 400);
        }
        simulator.scenario(parsed.data.profile);
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(simulator.snapshot()));
        return;
      }
      if (request.method === "POST" && path === "/__test/release") {
        simulator.release();
        response.writeHead(204).end();
        return;
      }
      if (
        request.method === "GET" &&
        (path === "/" || path === "/app.js" || path === "/styles.css")
      ) {
        const file = path === "/" ? "index.html" : path.slice(1);
        const asset = file === "app.js" ? "../../artifacts/delivery/app.js" : `./browser/${file}`;
        const bytes = await readFile(new URL(asset, import.meta.url));
        response
          .writeHead(200, {
            "content-type":
              path === "/"
                ? "text/html; charset=utf-8"
                : path.endsWith(".js")
                  ? "text/javascript; charset=utf-8"
                  : "text/css; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
            "x-content-type-options": "nosniff",
          })
          .end(bytes);
        return;
      }
      metrics.increment("httpRequests");
      await handler.handle(request, response, draining);
    })()
      .catch((error: unknown) => {
        if (response.headersSent || response.destroyed) {
          response.destroy();
          return;
        }
        const status = error instanceof FixtureError ? error.status : 500;
        response.writeHead(status, { "cache-control": "no-store" }).end();
      })
      .finally(() => {
        requests.delete(controller);
        if (draining) {
          // A request active when close() ran can become an idle keep-alive socket later.
          server.closeIdleConnections();
        }
        response.off("close", disconnect);
        if (requests.size === 0) {
          resolveIdle?.();
          resolveIdle = undefined;
          idlePromise = undefined;
        }
      });
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  return {
    server,
    snapshot,
    waitForIdle,
    ownedRequests: () => requests.size,
    verify: () => catalog.verify(),
    reconcile: () => catalog.reconcile(),
    async close() {
      await waitForIdle();
      await catalog.close();
      if (engine.owned || engine.memory.used || engine.quarantined) {
        throw new Error("DRAIN_OWNERSHIP_UNCONFIRMED");
      }
    },
    drain() {
      draining = true;
      engine.drain(false);
    },
    cancel() {
      engine.drain();
      for (const request of requests) {
        request.abort(new FixtureError("SERVER_SHUTDOWN", 503));
      }
    },
  };
}
