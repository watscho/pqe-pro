import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer as createTlsServer, rootCertificates } from "node:tls";
import { Server, ServerCredentials, status } from "@grpc/grpc-js";
import { z } from "zod";
import { GrpcSource } from "@pqe-pro/source-grpc";
import { SourceFacades } from "@pqe-pro/core/internal/execution/application/source-facade";
import {
  callContext,
  TaskFailure,
} from "@pqe-pro/core/internal/execution/application/task-boundary";
import { systemClock } from "@pqe-pro/node";
import { ManualClock } from "../helpers.ts";

function latch() {
  let resolve;
  const promise = new Promise((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const schema = z.strictObject({ id: z.number().int().min(0).max(127) });
const encode = ({ id }) => Buffer.from([8, id]);
function decode(buffer) {
  if (buffer.length !== 2 || buffer[0] !== 8) {
    throw new Error("Invalid test protobuf");
  }
  return { id: buffer[1] };
}
const path = "/pqe.test.v1.Catalog/Get";
const definition = {
  get: {
    path,
    requestStream: false,
    responseStream: false,
    requestSerialize: encode,
    requestDeserialize: decode,
    responseSerialize: (response) => response,
    responseDeserialize: decode,
  },
};

test("gRPC source over real TLS and HTTP/2", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-grpc-component-"));
  const server = new Server();
  try {
    const key = join(directory, "tls.key");
    const cert = join(directory, "tls.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    const certificate = readFileSync(cert);
    const pending = new Map(
      [2, 3, 8, 9].map((id) => [id, { entered: latch(), cancelled: latch() }]),
    );
    let requests = 0;
    server.addService(definition, {
      get(call, respond) {
        requests++;
        const { id } = call.request;
        const waiting = pending.get(id);
        if (waiting) {
          call.once("cancelled", () => waiting.cancelled.resolve());
          waiting.entered.resolve(call.getDeadline());
          if (id === 9) {
            // Longer than any source accepted before.
            setTimeout(() => respond(null, encode({ id })), 1700);
          }
        } else if (id === 4) {
          respond(null, Buffer.alloc(65537));
        } else if (id === 5) {
          respond(null, Buffer.from([42]));
        } else if (id === 6) {
          respond({ code: status.UNAVAILABLE, details: "private upstream detail" });
        } else if (id >= 100) {
          respond({ code: id - 100, details: "private upstream detail" });
        } else {
          respond(null, encode({ id }));
        }
      },
    });
    const port = await new Promise((resolve, reject) =>
      server.bindAsync(
        "127.0.0.1:0",
        ServerCredentials.createSsl(null, [
          { private_key: readFileSync(key), cert_chain: certificate },
        ]),
        (error, actualPort) => (error ? reject(error) : resolve(actualPort)),
      ),
    );
    const config = {
      id: "catalog",
      endpoint: `https://127.0.0.1:${port}`,
      ca: certificate.toString("utf8"),
      capacity: 1,
      rootReserve: 0,
      maxQueuedTasks: 0,
      maxDurationMs: 1000,
    };
    const method = { id: "get", path, request: schema, response: schema, encode, decode };
    const adapter = new GrpcSource(config, [
      method,
      { ...method, id: "oversized", encode: () => Buffer.alloc(16385) },
    ]);
    let sequence = 0;
    const observed = new Map();
    const makeFacade = (source, clock = systemClock) =>
      new SourceFacades([source], clock, {
        healthy: () => true,
        async begin(context, sourceId) {
          return { operationId: context.operationId, sourceId, generation: "test" };
        },
        async acquired() {},
        async settle() {},
      });
    const facades = makeFacade(adapter);
    function call(input, deadlineMs = 2500, facade = facades, clock = systemClock) {
      const controller = new AbortController();
      const requestId = `grpc-component-${++sequence}`;
      const context = facade.context(
        callContext({
          clock,
          deadlineAtMs: clock.now() + deadlineMs,
          operationId: requestId,
          requestId,
          tenantId: "tenant-a",
          kind: "root",
          signal: controller.signal,
        }),
        { tenantId: "tenant-a", principalId: "reader", authScopeVersion: "v1", context: null },
        null,
        ["catalog"],
        1,
        ({ settlement }) => observed.set(requestId, settlement),
      );
      const result = context.call("catalog", input, schema);
      void result.catch(() => {});
      return { result, controller, settlement: () => observed.get(requestId) };
    }
    const get = (id) => call({ method: "get", input: { id } });
    // Control only the client clock. The TLS server enforces the real grpc-timeout header.
    const deadlineMs = 500;
    const deadlineClock = new ManualClock();
    const timedFacade = makeFacade(adapter, deadlineClock);
    const timedGet = (id) =>
      call({ method: "get", input: { id } }, deadlineMs, timedFacade, deadlineClock);

    await t.test(
      "success waits for settlement and unregistered methods never reach the server",
      async () => {
        assert.deepEqual(await get(1).result, { id: 1 });
        await assert.rejects(call({ method: "unknown", input: { id: 1 } }).result, (error) => {
          assert.equal(error.code, "INVALID_RESULT");
          assert.equal(error.cause.message, "UNREGISTERED_GRPC_METHOD");
          return true;
        });
        assert.equal(requests, 1);
        assert.equal(facades.snapshot()[0].active, 0);
      },
    );
    await t.test(
      "invalid TLS trust and oversized requests are refused before dispatch",
      async () => {
        await assert.rejects(call({ method: "oversized", input: { id: 1 } }).result, {
          code: "RESPONSE_LIMIT",
        });
        const untrusted = makeFacade(
          new GrpcSource({ ...config, ca: rootCertificates[0] }, [method]),
        );
        const operation = call({ method: "get", input: { id: 1 } }, 2500, untrusted);
        await assert.rejects(operation.result, (error) => {
          assert.deepEqual([error.code, error.category], ["UPSTREAM_ERROR", "rejected"]);
          assert.match(error.cause.message, /^[A-Z_]*(?:CERT|SIGNATURE)[A-Z_]*$/u);
          return true;
        });
        assert.deepEqual(await operation.settlement(), {
          state: "settled",
          unknownRemoteOutcomes: 0,
        });
        assert.equal(requests, 1);
      },
    );
    await t.test("TLS must negotiate HTTP/2 before an RPC is dispatched", async () => {
      const tlsOnly = createTlsServer({ key: readFileSync(key), cert: certificate }, (socket) => {
        socket.resume();
      });
      const sockets = new Set();
      tlsOnly.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      try {
        await new Promise((resolve, reject) => {
          tlsOnly.once("error", reject);
          tlsOnly.listen(0, "127.0.0.1", resolve);
        });
        const endpoint = `https://127.0.0.1:${tlsOnly.address().port}`;
        const noH2 = makeFacade(new GrpcSource({ ...config, endpoint }, [method]));
        const operation = call({ method: "get", input: { id: 1 } }, 2500, noH2);
        await assert.rejects(operation.result, { code: "UPSTREAM_ERROR" });
        assert.deepEqual(await operation.settlement(), {
          state: "settled",
          unknownRemoteOutcomes: 0,
        });
      } finally {
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise((resolve) => tlsOnly.close(resolve));
      }
    });
    await t.test("abort closes the stream and records an unknown remote outcome", async () => {
      const operation = get(2);
      assert.ok(
        Number.isFinite(await pending.get(2).entered.promise),
        "gRPC timeout reached the server",
      );
      operation.controller.abort(new TaskFailure("CANCELLED"));
      await assert.rejects(operation.result, { code: "CANCELLED" });
      assert.deepEqual(await operation.settlement(), {
        state: "settled",
        unknownRemoteOutcomes: 1,
      });
      await pending.get(2).cancelled.promise;
      assert.equal(facades.snapshot()[0].active, 0);
    });
    await t.test("the local deadline closes a running RPC before a terminal status", async () => {
      const operation = timedGet(3);
      assert.ok(Number.isFinite(await pending.get(3).entered.promise));
      deadlineClock.advance(deadlineMs);
      await assert.rejects(operation.result, { code: "UPSTREAM_TIMEOUT" });
      assert.deepEqual(await operation.settlement(), {
        state: "settled",
        unknownRemoteOutcomes: 1,
      });
      await pending.get(3).cancelled.promise;
      assert.equal(timedFacade.snapshot()[0].active, 0);
    });
    await t.test(
      "bounded receive, decoder failure and upstream errors preserve the next call",
      async () => {
        for (const [id, code] of [
          [4, "RESPONSE_LIMIT"],
          [5, "INVALID_RESULT"],
          [6, "UPSTREAM_ERROR"],
        ]) {
          const operation = get(id);
          await assert.rejects(operation.result, { code, message: code });
          assert.equal((await operation.settlement()).state, "settled");
        }
        assert.deepEqual(await get(7).result, { id: 7 });
        assert.equal(requests, 7);
      },
    );
    await t.test(
      "the server deadline returns a terminal status before local cancellation",
      async () => {
        const operation = timedGet(8);
        assert.ok(Number.isFinite(await pending.get(8).entered.promise));
        await assert.rejects(operation.result, { code: "UPSTREAM_TIMEOUT" });
        assert.deepEqual(await operation.settlement(), {
          state: "settled",
          unknownRemoteOutcomes: 0,
        });
        await pending.get(8).cancelled.promise;
        assert.equal(timedFacade.snapshot()[0].active, 0);
        assert.equal(requests, 8);
      },
    );
    await t.test("a slow method gets the longer time that its source allows", async () => {
      const slow = makeFacade(new GrpcSource({ ...config, maxDurationMs: 20_000 }, [method]));
      const sent = Date.now();
      const operation = call({ method: "get", input: { id: 9 } }, 19_200, slow);
      const allowedMs = (await pending.get(9).entered.promise).valueOf() - sent;
      assert.ok(allowedMs > 18_000 && allowedMs < 20_000, `${allowedMs} ms`);
      assert.deepEqual(await operation.result, { id: 9 });
      assert.deepEqual(await operation.settlement(), {
        state: "settled",
        unknownRemoteOutcomes: 0,
      });
    });
    await t.test("only a status about the request itself has a reason", async () => {
      for (const [name, category] of [
        ["INVALID_ARGUMENT", "rejected"],
        ["PERMISSION_DENIED", "rejected"],
        ["UNIMPLEMENTED", "rejected"],
        ["UNAUTHENTICATED", "rejected"],
        ["RESOURCE_EXHAUSTED", "server"],
        ["INTERNAL", "server"],
      ]) {
        await assert.rejects(get(100 + status[name]).result, (error) => {
          assert.deepEqual([error.code, error.category], ["UPSTREAM_ERROR", category]);
          const reason = category === "rejected" ? `gRPC ${name}: ${path}` : undefined;
          assert.equal(error.cause?.message, reason);
          return true;
        });
      }
    });
  } finally {
    server.forceShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
