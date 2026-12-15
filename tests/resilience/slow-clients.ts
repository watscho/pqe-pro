import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import { once } from "node:events";
import { writeBounded } from "../../src/execution/presentation/node/query-server.ts";
import { TaskFailure } from "../../src/execution/application/task-boundary.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { deliveryReducer } from "../delivery/protocol.ts";
import { baseUrl, requestBody, closeServer, until } from "./harness.ts";

export async function pausedQuery() {
  const body = JSON.stringify(requestBody);
  const response = await new Promise<IncomingMessage>((resolveResponse, reject) => {
    const req = request(
      `${baseUrl}/v1/query/ndjson`,
      {
        method: "POST",
        agent: false,
        headers: {
          accept: "application/x-ndjson",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          connection: "close",
        },
      },
      (res) => {
        res.pause();
        resolveResponse(res);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
  response.on("error", () => {
    /* The harness owns intentional disconnects. */
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.isPaused(), true);
  return {
    response,
    async resume() {
      let bytes = 0;
      const chunks: Buffer[] = [];
      const text = await new Promise<string>((resolveText, reject) => {
        response.on("data", (value: Buffer) => {
          bytes += value.byteLength;
          if (bytes > 524_288) {
            reject(new Error("BODY_LIMIT"));
            response.destroy();
          } else {
            chunks.push(value);
          }
        });
        response.once("end", () => resolveText(Buffer.concat(chunks).toString("utf8")));
        response.once("error", reject);
        response.resume();
      });
      const id = response.headers["x-pqe-request-id"];
      assert.equal(typeof id, "string");
      assert.ok(typeof id === "string");
      const reducer = deliveryReducer(true, id);
      const events = text
        .trimEnd()
        .split("\n")
        .map((line) => reducer.accept(JSON.parse(line)));
      reducer.end();
      const last = events.at(-1);
      assert.ok(last?.type === "complete" && last.status === "full");
      return { bytes, events: events.map((event) => event.type) };
    },
    async disconnect() {
      const closed = once(response, "close");
      response.destroy();
      await closed;
    },
  };
}

/** Separate bounded writer probe; its padded body is deliberately outside the query DTO budget. */
export async function writerPressure(disconnect: boolean) {
  const chunk = new Uint8Array(65_536);
  const maximumChunks = 128;
  let pendingAt = 0;
  let pending = false;
  let writes = 0;
  let peakWritableLength = 0;
  let resolveResult: (value: {
    code: string;
    writes: number;
    attemptedBytes: number;
    peakWritableLength: number;
    elapsedMs: number;
    listenerCounts: number[];
  }) => void = () => {
    /* Explicit no-op: this callback has no owned work. */
  };
  const result = new Promise<Parameters<typeof resolveResult>[0]>((resolveResultValue) => {
    resolveResult = resolveResultValue;
  });
  const server = createServer({ highWaterMark: 1024 }, (req, res) => {
    req.resume();
    const start = performance.now();
    void (async () => {
      let code = "PROBE_BUDGET_EXHAUSTED";
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
      });
      try {
        for (let index = 0; index < maximumChunks; index++) {
          writes++;
          pendingAt = performance.now();
          pending = true;
          const write = writeBounded(res, chunk, referencePolicy.writeIdleTimeoutMs);
          peakWritableLength = Math.max(peakWritableLength, res.writableLength);
          await write;
          pending = false;
        }
      } catch (error) {
        code = error instanceof TaskFailure ? error.code : "UNEXPECTED_ERROR";
      } finally {
        pending = false;
        const listenerCounts = [
          res.listenerCount("drain"),
          res.listenerCount("close"),
          res.listenerCount("error"),
        ];
        res.destroy();
        resolveResult({
          code,
          writes,
          attemptedBytes: writes * chunk.byteLength,
          peakWritableLength,
          elapsedMs: performance.now() - start,
          listenerCounts,
        });
      }
    })();
  });
  server.listen(9491, "127.0.0.1");
  await once(server, "listening");
  const socket = createConnection({ host: "127.0.0.1", port: 9491 });
  socket.on("error", () => {
    /* Explicit no-op: this callback has no owned work. */
  });
  socket.pause();
  try {
    await once(socket, "connect");
    socket.write("GET /pressure HTTP/1.1\r\nHost: 127.0.0.1:9491\r\nConnection: close\r\n\r\n");
    await until(
      async () => ({ pending, age: performance.now() - pendingAt, writes }),
      (value) => value.pending && value.age > 40 && value.writes > 1,
      2000,
    );
    const observedStalledWrite = true;
    if (disconnect) {
      socket.destroy();
    }
    const outcome = await result;
    assert.equal(outcome.code, "WRITE_FAILED");
    assert.ok(outcome.writes < maximumChunks);
    assert.ok(outcome.peakWritableLength <= 66_000);
    assert.deepEqual(outcome.listenerCounts, [0, 0, 0]);
    assert.ok(outcome.elapsedMs < 1500);
    if (!disconnect) {
      assert.ok(outcome.elapsedMs >= referencePolicy.writeIdleTimeoutMs);
    }
    return {
      mode: disconnect ? "disconnect_during_drain" : "nonreading_tcp_client",
      observedStalledWrite,
      writeIdleMs: referencePolicy.writeIdleTimeoutMs,
      probeMaximumBytes: maximumChunks * chunk.byteLength,
      ...outcome,
      scope:
        "Actual Node TCP/ServerResponse and production writeChunk; padded component probe, not an accepted query payload or proxy throughput claim",
    };
  } finally {
    socket.destroy();
    await closeServer(server);
  }
}
