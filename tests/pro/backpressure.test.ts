import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createServer, request as httpsRequest } from "node:https";
import { type IncomingMessage, ServerResponse } from "node:http";
import { connect, type TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { writeBounded } from "../../src/execution/presentation/node/node-exchange.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { TaskFailure } from "../../src/execution/application/task-boundary.ts";
import { providerStatusSchema } from "../../src/provider/domain/model.ts";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { proxyFixture } from "./proxy-fixture.ts";
import { guardProfile } from "./profiles.mjs";
import { rawHttps } from "./http-client.ts";
import { deferred } from "../helpers.ts";

type WriteCallback = (error: Error | null | undefined) => void;
/** Only the private writer probe subclasses the real Node response to observe the unmodified return value. */
class PressureResponse extends ServerResponse {
  falseWrites = 0;
  writeCalls = 0;
  override write(chunk: unknown, callback?: WriteCallback): boolean;
  override write(chunk: unknown, encoding: BufferEncoding, callback?: WriteCallback): boolean;
  override write(
    chunk: unknown,
    encodingOrCallback?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean {
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
      throw new Error("WRITER_PROBE_CHUNK_TYPE");
    }
    const accepted =
      typeof encodingOrCallback === "string"
        ? super.write(chunk, encodingOrCallback, callback)
        : super.write(chunk, encodingOrCallback);
    this.writeCalls++;
    if (!accepted) {
      this.falseWrites++;
    }
    return accepted;
  }
}
interface PressureOutcome {
  readonly code: string;
  readonly writes: number;
  readonly falseWrites: number;
  readonly drains: number;
  readonly peakWritableBytes: number;
  readonly failedWriteMs: number;
  readonly utilityListeners: readonly number[];
}

async function writerProbe(
  tls: { readonly cert: string; readonly key: string; readonly ca: string },
  disconnect: boolean,
) {
  const maximumChunks = 512;
  const chunk = new Uint8Array(65536);
  const idleMs = referencePolicy.writeIdleTimeoutMs;
  assert.equal(idleMs, 250, "The frozen reference writer idle policy is unchanged");
  const tasks = new Set<Promise<void>>();
  const sockets = new Set<Duplex>();
  const socketClosures: Promise<void>[] = [];
  const result = deferred<PressureOutcome>();
  let response: PressureResponse | undefined;
  let pending = false;
  let pendingAt = 0;
  let resultSettled = false;
  let drains = 0;
  let peer: TLSSocket | undefined;
  let clientClosed: Promise<void> | undefined;
  let watchdogFired = false;
  const server = createServer(
    {
      cert: tls.cert,
      key: tls.key,
      minVersion: "TLSv1.2",
      handshakeTimeout: 1000,
      highWaterMark: 1024,
      ServerResponse: PressureResponse,
    },
    (req, res) => {
      req.resume();
      if (req.method !== "GET" || req.url !== "/writer-component" || response) {
        res.destroy();
        return;
      }
      response = res;
      const onDrain = () => {
        drains++;
      };
      res.on("drain", onDrain);
      const run = (async () => {
        let code = "PROBE_BUDGET_EXHAUSTED";
        let peakWritableBytes = 0;
        let failedWriteMs = 0;
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
        });
        try {
          for (let index = 0; index < maximumChunks; index++) {
            pending = true;
            pendingAt = performance.now();
            await writeBounded(res, chunk, idleMs, (record) => {
              peakWritableBytes = Math.max(peakWritableBytes, record.bufferedBytes);
            });
            pending = false;
          }
        } catch (error) {
          code = error instanceof TaskFailure ? error.code : "UNEXPECTED_WRITER_FAILURE";
          failedWriteMs = performance.now() - pendingAt;
        } finally {
          pending = false;
          res.off("drain", onDrain);
          const utilityListeners = [
            res.listenerCount("drain"),
            res.listenerCount("close"),
            res.listenerCount("error"),
          ];
          res.destroy();
          resultSettled = true;
          result.resolve({
            code,
            writes: res.writeCalls,
            falseWrites: res.falseWrites,
            drains,
            peakWritableBytes,
            failedWriteMs,
            utilityListeners,
          });
        }
      })();
      tasks.add(run);
      void run.then(
        () => tasks.delete(run),
        () => tasks.delete(run),
      );
    },
  );
  server.maxConnections = 2;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socketClosures.push(
      new Promise<void>((resolve) =>
        socket.once("close", () => {
          sockets.delete(socket);
          resolve();
        }),
      ),
    );
    socket.on("error", () => {
      /* Original stream closure is observed separately. */
    });
  });
  server.on("tlsClientError", (_error, socket) => socket.destroy());
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    peer?.destroy();
    for (const socket of sockets) {
      socket.destroy();
    }
    server.closeAllConnections();
  }, 3000);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    peer = connect({
      host: "127.0.0.1",
      port: address.port,
      ca: tls.ca,
      servername: "localhost",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
    const client = peer;
    clientClosed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
      client.once("secureConnect", () => resolve());
      client.once("close", () => reject(new Error("WRITER_PROBE_TLS_CLOSED")));
      client.on("error", () => reject(new Error("WRITER_PROBE_TLS_FAILURE")));
    });
    assert.equal(client.authorized, true);
    let prefillBytesRead = 0;
    const prefill = (bytes: Buffer) => {
      prefillBytesRead += bytes.byteLength;
      if (prefillBytesRead >= 1048576) {
        client.pause();
        client.off("data", prefill);
      }
    };
    client.on("data", prefill);
    client.write(
      `GET /writer-component HTTP/1.1\r\nHost: localhost:${address.port}\r\nConnection: close\r\n\r\n`,
    );
    const observationDeadline = performance.now() + 1500;
    let stalled = false;
    while (performance.now() < observationDeadline && !resultSettled) {
      if (
        response &&
        client.isPaused() &&
        prefillBytesRead >= 1048576 &&
        pending &&
        response.falseWrites > 1 &&
        drains > 0 &&
        response.writeCalls * chunk.byteLength >= 1048576 &&
        performance.now() - pendingAt >= 50 &&
        response.listenerCount("drain") >= 2
      ) {
        stalled = true;
        break;
      }
      await pause(2);
    }
    assert.equal(
      stalled,
      true,
      `Actual false writes, earlier drains and a pending original drain wait must be observed on the paused TLS connection: ${JSON.stringify({ prefillBytesRead, writes: response?.writeCalls, falseWrites: response?.falseWrites, drains, pending, resultSettled })}`,
    );
    assert.equal(client.isPaused(), true);
    const observedClient = {
      bytesRead: client.bytesRead,
      readableLength: client.readableLength,
      paused: client.isPaused(),
      prefillBytesRead,
    };
    if (disconnect) {
      client.destroy();
    }
    const outcome = await result.promise;
    assert.equal(outcome.code, "WRITE_FAILED");
    assert.ok(
      outcome.writes < maximumChunks,
      "The fixed padding budget must not be exhausted to manufacture a pass",
    );
    assert.ok(outcome.falseWrites > 1 && outcome.drains > 0);
    assert.ok(outcome.peakWritableBytes <= chunk.byteLength + 8192);
    assert.deepEqual(outcome.utilityListeners, [0, 0, 0]);
    if (!disconnect) {
      assert.ok(
        outcome.failedWriteMs >= idleMs,
        "The original pending write must hit its unmodified 250ms idle bound",
      );
    }
    assert.equal(
      watchdogFired,
      false,
      "The independent harness watchdog is failure containment, never the success path",
    );
    return {
      mode: disconnect ? "paused_tls_disconnect" : "paused_tls_idle_timeout",
      idleMs,
      maximumPaddingBytes: maximumChunks * chunk.byteLength,
      chunkBytes: chunk.byteLength,
      observedClient,
      ...outcome,
      scope:
        "real TLS/TCP writer component only; padded response is not a production query or larger protocol event",
    };
  } finally {
    clearTimeout(watchdog);
    peer?.destroy();
    for (const socket of sockets) {
      socket.destroy();
    }
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await clientClosed;
    await Promise.all(socketClosures);
    await Promise.all(tasks);
    assert.equal(
      tasks.size,
      0,
      "The original writer handler must settle before teardown completes",
    );
    assert.equal(sockets.size, 0);
    assert.equal(server.listening, false);
    peer?.removeAllListeners();
    response?.removeAllListeners();
    server.removeAllListeners();
  }
}

await test(
  "generic writeBounded observes actual paused TLS backpressure and cleans timeout/disconnect ownership",
  { timeout: 15000 },
  async () => {
    const profile = await guardProfile("pg17");
    const tls = {
      cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
      key: await readFile(join(profile.directory, "server.key"), "utf8"),
      ca: await readFile(join(profile.directory, "ca.crt"), "utf8"),
    };
    const timeout = await writerProbe(tls, false);
    const disconnected = await writerProbe(tls, true);
    process.stdout.write(
      JSON.stringify({
        scope:
          "owned loopback HTTPS writer component; original generic utility, no production cap or route change",
        probes: [timeout, disconnected],
      }) + "\n",
    );
  },
);

const count = z.number().int().nonnegative();
const workerMetrics = z.object({
  telemetry: z.object({
    recentTerminals: z.array(
      z.object({
        requestId: z.string(),
        logical: z.string(),
        transport: z.string(),
        cleanup: z.string(),
      }),
    ),
  }),
  resources: z.object({
    owned: count,
    preparations: count,
    executions: count,
    memoryBytes: count,
    quarantine: count,
    sources: z.array(z.object({ active: count, queued: count, debt: count })),
    postgres: z.object({
      active: count,
      cancelActive: count,
      debt: count,
      pool: z.object({ queued: count }),
    }),
    delivery: z.object({ active: count, debt: count }),
    physical: z.object({ active: count, debt: count }),
  }),
});

await test(
  "a paused small compiled NDJSON response through verified HTTPS Nginx aborts and independently settles its original sources",
  { timeout: 30000 },
  async () => {
    const fixture = await applicationFixture("pg17", {
      ...applicationCoreOptions,
      compiledControl: true,
    });
    let proxy: Awaited<ReturnType<typeof proxyFixture>> | undefined;
    let stopClient: (() => void) | undefined;
    try {
      const worker = await fixture.launch();
      proxy = await proxyFixture(worker.origin, fixture.ca);
      const authorization = await fixture.token(1);
      const body = Buffer.from(
        JSON.stringify({
          protocolVersion: 1,
          query: "products.list.v1",
          input: {
            categoryId: "chairs",
            sort: "newest",
            pageSize: 18,
            deliveryContextId: "destination-1",
          },
          defer: ["reviews", "delivery"],
        }),
      );
      const headers = deferred<IncomingMessage>();
      const closedRequest = deferred<undefined>();
      const closedResponse = deferred<undefined>();
      let incoming: IncomingMessage | undefined;
      const req = httpsRequest(
        new URL("/v1/query/ndjson", proxy.origin),
        {
          method: "POST",
          agent: false,
          ca: proxy.ca,
          servername: "localhost",
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
          maxHeaderSize: 8192,
          headers: {
            authorization,
            accept: "application/x-ndjson",
            "content-type": "application/json",
            "content-length": String(body.byteLength),
            connection: "close",
          },
        },
        (res) => {
          incoming = res;
          res.once("close", () => closedResponse.resolve(undefined));
          res.on("error", () => {
            /* Intentional response destruction remains owned by this test. */
          });
          res.pause();
          res.socket?.pause();
          headers.resolve(res);
        },
      );
      req.once("close", () => closedRequest.resolve(undefined));
      req.on("error", () => headers.reject(new Error("PAUSED_QUERY_CLIENT_FAILED")));
      stopClient = () => {
        incoming?.destroy();
        req.destroy();
      };
      let watchdogFired = false;
      const watchdog = setTimeout(() => {
        watchdogFired = true;
        stopClient?.();
        headers.reject(new Error("PAUSED_QUERY_WATCHDOG"));
      }, 3000);
      req.end(body);
      try {
        const response = await headers.promise;
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["x-pqe-proxy"], "nginx");
        assert.equal(response.headers["content-type"]?.split(";")[0], "application/x-ndjson");
        assert.equal(response.isPaused(), true);
        assert.equal(response.socket?.isPaused(), true);
        const requestId = z.uuid().parse(response.headers["x-pqe-request-id"]);
        assert.equal(requestId.slice(14, 15), "7", "The compiled Node adapter emits UUIDv7 IDs");
        const metrics = async () =>
          workerMetrics.parse(
            await fixture.call(
              worker.origin,
              "/metrics",
              undefined,
              `Bearer ${worker.metricsCredential}`,
              200,
            ),
          );
        const operations = z.object({
          operations: z.array(
            z.object({
              generation: z.uuid(),
              operation_id: z.string().min(1),
              source_id: z.string(),
              phase: z.string(),
              resource_identity: z.unknown(),
              unknown_remote_outcomes: count,
            }),
          ),
        });
        const cutoff = performance.now() + 500;
        let operationId: string | undefined;
        let observedIntentPhase: string | undefined;

        while (performance.now() < cutoff) {
          const view = operations.parse(await fixture.store.snapshot());
          const prebound = view.operations.find(
            (operation) =>
              operation.generation === worker.binding.generation &&
              operation.source_id === "delivery" &&
              operation.phase === "acquiring",
          );

          if (prebound) {
            // This strict HTTP locator is durable before dispatch; acquisition stays charged.
            const expectedOperationId = createHash("sha256")
              .update(JSON.stringify([worker.binding.generation, prebound.operation_id]))
              .digest("hex");

            const identity = z
              .strictObject({
                capacityScope: z.literal("local_and_remote"),
                providerId: z.literal(fixture.providerServerId),
                generation: z.literal(worker.binding.generation),
                operationId: z.literal(expectedOperationId),
              })
              .parse(prebound.resource_identity);

            const status = providerStatusSchema.parse(
              await fixture.provider.call(`/v1/operations/${identity.operationId}`),
            );
            const local = await metrics();

            if (
              status.state === "running" &&
              status.operationId === identity.operationId &&
              local.resources.owned === 1 &&
              local.resources.delivery.active === 1
            ) {
              operationId = identity.operationId;
              observedIntentPhase = prebound.phase;
              break;
            }
          }

          await pause(2);
        }

        assert.ok(
          operationId,
          "Independently observed provider running status and worker ownership must precede the deliberate disconnect",
        );

        const original = await fixture.admin.query<Record<string, unknown>>({
          text: "SELECT pid,backend_start::text AS started,state,xact_start IS NOT NULL AS transaction FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader' AND application_name=$1",
          values: [`pqe.pro.${worker.binding.generation}`],
        });
        const backends = z
          .array(
            z.object({
              pid: z.number().int().positive(),
              started: z.string(),
              state: z.string(),
              transaction: z.boolean(),
            }),
          )
          .min(1)
          .max(6)
          .parse(original.rows);
        assert.ok(backends.every((backend) => backend.state !== "idle in transaction"));
        stopClient();
        await Promise.all([closedRequest.promise, closedResponse.promise]);
        let cleaned = false;
        const cleanupDeadline = performance.now() + 1500;
        while (performance.now() < cleanupDeadline) {
          const sample = await metrics();
          const resource = sample.resources;
          const terminal = sample.telemetry.recentTerminals.find(
            (entry) => entry.requestId === requestId,
          );
          const status = providerStatusSchema.parse(
            await fixture.provider.call(`/v1/operations/${operationId}`),
          );
          const view = operations
            .parse(await fixture.store.snapshot())
            .operations.filter((operation) => operation.generation === worker.binding.generation);
          const originalIntentCount = await fixture.operationCount(worker.binding.generation);
          if (
            terminal?.logical === "cancelled" &&
            terminal.transport === "interrupted" &&
            terminal.cleanup === "released" &&
            status.state === "settled" &&
            status.receipt.providerId === fixture.providerServerId &&
            status.receipt.operationId === operationId &&
            resource.owned === 0 &&
            resource.preparations === 0 &&
            resource.executions === 0 &&
            resource.memoryBytes === 0 &&
            resource.quarantine === 0 &&
            resource.postgres.active === 0 &&
            resource.postgres.cancelActive === 0 &&
            resource.postgres.debt === 0 &&
            resource.postgres.pool.queued === 0 &&
            resource.delivery.active === 0 &&
            resource.delivery.debt === 0 &&
            resource.physical.active === 0 &&
            resource.physical.debt === 0 &&
            resource.sources.every(
              (source) => source.active === 0 && source.queued === 0 && source.debt === 0,
            ) &&
            originalIntentCount > 0 &&
            view.length === originalIntentCount &&
            view.every(
              (operation) =>
                operation.phase === "settled" && operation.unknown_remote_outcomes === 0,
            )
          ) {
            cleaned = true;
            break;
          }
          await pause(5);
        }
        assert.equal(
          cleaned,
          true,
          "Original terminal finally, strict provider status and durable source ownership must independently prove cleanup",
        );
        const idle = await fixture.admin.query<Record<string, unknown>>({
          text: "SELECT pid,backend_start::text AS started,state,xact_start IS NOT NULL AS transaction FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader' AND application_name=$1",
          values: [`pqe.pro.${worker.binding.generation}`],
        });
        assert.ok(
          z
            .array(z.object({ state: z.literal("idle"), transaction: z.literal(false) }))
            .parse(idle.rows).length <= 6,
        );
        const providerMetrics = fixture.provider.metrics;
        assert.ok(providerMetrics);
        const provider = await rawHttps(providerMetrics.origin, "/metrics", providerMetrics.ca, {
          headers: { authorization: `Bearer ${providerMetrics.credential}` },
        });
        assert.equal(provider.status, 200);
        z.object({
          store: z.object({ running: z.literal(0), unknown: z.literal(0) }),
          local: z.object({
            active: z.literal(0),
            debt: z.literal(0),
            contractViolations: z.literal(0),
          }),
        }).parse(provider.body);
        z.strictObject({ ready: z.literal(true) }).parse(
          await fixture.call(worker.origin, "/health/ready"),
        );
        assert.equal(watchdogFired, false);
        process.stdout.write(
          JSON.stringify({
            scope: "small production-capped compiled query through Nginx; no TCP saturation claim",
            pausedReader: true,
            originalProviderRunning: true,
            originalIntentPhase: observedIntentPhase,
            preboundLocatorValidated: true,
            requestIdVersion: requestId.slice(14, 15),
            handlerFinally: "cancelled/interrupted/released",
            sourceDebt: 0,
            providerDebt: 0,
            originalBackendIdentities: backends.map((backend) => ({
              pid: backend.pid,
              started: backend.started,
            })),
          }) + "\n",
        );
      } finally {
        clearTimeout(watchdog);
        stopClient();
        await closedRequest.promise;
        if (incoming) {
          await closedResponse.promise;
        }
      }
      await proxy.close();
      proxy = undefined;
      await fixture.retire(worker);
      const absent = await fixture.admin.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND usename='pqe_pro_reader' AND application_name=ANY($1::text[])",
        values: [
          [`pqe.pro.${worker.binding.generation}`, `pqe.probe.${worker.binding.generation}`],
        ],
      });
      z.object({ count: z.literal(0) }).parse(absent.rows[0]);
    } finally {
      stopClient?.();
      try {
        await proxy?.close();
      } finally {
        await fixture.close();
      }
    }
  },
);
