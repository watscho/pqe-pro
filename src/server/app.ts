import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CatalogQueryService } from "../catalog/application/query-service.ts";
import { HttpDelivery } from "../catalog/infrastructure/http-delivery.ts";
import { createBudgets, LocalMetrics, systemClock } from "../execution/infrastructure/resources.ts";
import { OperationError } from "../execution/application/ports.ts";
import { readJson } from "./body.ts";
import { aggregate, finishResponse, writeChunk } from "./writer.ts";
import type { Simulator } from "./simulator.ts";
import { labStatusSchema, scenarioSchema } from "../protocol/lab.ts";
import type { Encoded } from "../execution/application/event-channel.ts";
import type { QueryEvent } from "../protocol/catalog.ts";
import { fixtureCatalogFactory, type CatalogFactory } from "./catalog-runtime.ts";
import { labScopeA } from "../catalog/domain/lab-identities.ts";
import type { TrustedScope } from "../catalog/domain/model.ts";

function problem(response: ServerResponse, error: unknown, requestId: string): void {
  if (response.destroyed) {
    return;
  }
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const status = error instanceof OperationError ? error.status : 500;
  const code = error instanceof OperationError ? error.code : "INTERNAL_ERROR";
  response.writeHead(status, {
    "content-type": "application/problem+json",
    "cache-control": "private, no-store",
    "x-request-id": requestId,
  });
  response.end(
    JSON.stringify({
      type: "about:blank",
      title: status >= 500 ? "Request failed" : "Request rejected",
      status,
      code,
      requestId,
    }),
  );
}

export function createApplication(
  simulator: Simulator,
  sourceUrl: string,
  options: { catalogFactory?: CatalogFactory; scope?: TrustedScope; catalogCapacity?: number } = {},
) {
  const budgets = createBudgets(32, 128, options.catalogCapacity ?? 20);
  const metrics = new LocalMetrics();
  const catalog = (options.catalogFactory ?? fixtureCatalogFactory)(budgets, metrics);
  const identityScope = Object.freeze({ ...(options.scope ?? labScopeA) });
  const service = new CatalogQueryService(
    catalog.repository,
    new HttpDelivery(sourceUrl, budgets.delivery, metrics),
    budgets,
    systemClock,
    metrics,
  );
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
    return labStatusSchema.parse({
      counters: metrics.snapshot(),
      active: {
        preparations: budgets.preparations.active,
        executions: budgets.executions.active,
        catalog: budgets.catalog.active,
        delivery: budgets.delivery.active,
        quarantine: budgets.quarantine.active,
        catalogOperations: current.activeOperations,
      },
      simulator: simulator.snapshot(),
      deliveryCapacityScope: "local_io",
      catalog: current,
    });
  };
  const server = createServer((request, response) => {
    const requestId = randomUUID();
    const controller = new AbortController();
    requests.add(controller);
    const disconnect = () => {
      if (!response.writableFinished) {
        controller.abort(new OperationError("CANCELLED", 499));
      }
    };
    response.once("close", disconnect);
    void (async () => {
      const path = request.url?.split("?")[0];
      if (!/^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/u.test(request.headers.host ?? "")) {
        throw new OperationError("FORBIDDEN", 403);
      }
      const catalogStatus = catalog.snapshot();
      const ready = !draining && (catalogStatus.kind !== "postgres" || catalogStatus.healthy);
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
      if (draining) {
        throw new OperationError("SERVER_SHUTDOWN", 503);
      }
      const origin = request.headers.origin;
      if (origin && origin !== `http://${request.headers.host}`) {
        throw new OperationError("FORBIDDEN", 403);
      }
      if (request.method === "GET" && path === "/__lab/status") {
        response
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify(snapshot()));
        return;
      }
      if (request.method === "POST" && path === "/__lab/scenario") {
        const parsed = z
          .strictObject({ profile: scenarioSchema })
          .safeParse(await readJson(request, controller.signal));
        if (!parsed.success) {
          throw new OperationError("INVALID_REQUEST", 400);
        }
        simulator.scenario(parsed.data.profile);
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(simulator.snapshot()));
        return;
      }
      if (request.method === "POST" && path === "/__lab/release") {
        simulator.release();
        response.writeHead(204).end();
        return;
      }
      if (
        request.method === "GET" &&
        (path === "/" || path === "/app.js" || path === "/styles.css")
      ) {
        const file = path === "/" ? "index.html" : path.slice(1);
        const bytes = await readFile(new URL(`../../public/${file}`, import.meta.url));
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
      if (
        request.method !== "POST" ||
        !["/api/pqe/v1/query", "/api/pqe/v1/query-json", "/api/lab/enrich"].includes(path ?? "")
      ) {
        throw new OperationError("NOT_FOUND", 404);
      }
      metrics.increment("httpRequests");
      const streaming = path === "/api/pqe/v1/query";
      const wanted = streaming ? "application/x-ndjson" : "application/json";
      if (!request.headers.accept?.includes(wanted)) {
        throw new OperationError("NOT_ACCEPTABLE", 406);
      }
      const identity = { requestId, scope: identityScope, signal: controller.signal };
      const common = {
        "content-type": `${wanted}; charset=utf-8`,
        "cache-control": "private, no-store, no-transform",
        "x-content-type-options": "nosniff",
        "x-accel-buffering": "no",
        "x-pqe-protocol-version": "1",
        "x-request-id": requestId,
      };
      if (path === "/api/lab/enrich") {
        const handle = service.enrich((signal) => readJson(request, signal), identity);
        try {
          const bytes = new TextEncoder().encode(JSON.stringify(await handle.result));
          if (bytes.byteLength > 65_536) {
            throw new OperationError("RESPONSE_LIMIT", 500);
          }
          response.writeHead(200, common);
          await writeChunk(response, bytes);
          await finishResponse(response);
        } finally {
          if (!response.writableFinished) {
            handle.cancel();
          }
          handle.transportClosed();
          await handle.cleanupDone;
        }
      } else {
        const handle = service.start((signal) => readJson(request, signal), identity);
        try {
          const collected: Encoded<QueryEvent>[] = [];
          for await (const event of handle.events) {
            if (streaming) {
              if (!response.headersSent) {
                response.writeHead(200, common);
              }
              await writeChunk(response, event.bytes);
            } else {
              collected.push(event);
            }
          }
          if (!streaming) {
            const bytes = aggregate(collected);
            response.writeHead(200, common);
            await writeChunk(response, bytes);
          }
          await finishResponse(response);
        } finally {
          if (!response.writableFinished) {
            handle.cancel();
          }
          handle.transportClosed();
          await handle.cleanupDone;
        }
      }
    })()
      .catch((error: unknown) => problem(response, error, requestId))
      .finally(() => {
        requests.delete(controller);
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
    close: () => catalog.close(),
    drain() {
      draining = true;
    },
    cancel() {
      for (const request of requests) {
        request.abort(new OperationError("SERVER_SHUTDOWN", 503));
      }
    },
  };
}
