import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:tls";
import test from "node:test";
import { ManualClock } from "../helpers.ts";
import { fixture, start } from "./fixture.mjs";

test("TLS interruptions preserve Redis dispatch accounting", { timeout: 15000 }, async (t) => {
  const { ca, path, create } = await fixture(t);
  let scenario;
  let dispatches = 0;
  const sockets = new Set();
  const server = createServer({ cert: ca, key: await readFile(path("server.key")) }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", () => {
      if (scenario === "auth") {
        socket.end("-WRONGPASS private\r\n");
        return;
      }
      if (scenario === "loading") {
        socket.end("-LOADING private\r\n");
        return;
      }
      socket.write("+OK\r\n");
      socket.once("data", () => {
        dispatches++;
        if (scenario === "truncate") {
          socket.end("$8\r\ncut");
        } else if (scenario === "size") {
          socket.end("$70000\r\n");
        } else if (scenario === "error") {
          socket.end("-WRONGTYPE private\r\n");
        } else {
          scenario();
        }
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const { port } = server.address();
    const source = create(port);
    for (const [mode, code, unknown, category, reason] of [
      ["auth", "UPSTREAM_ERROR", 0, "rejected", "Redis WRONGPASS"],
      ["loading", "UPSTREAM_ERROR", 0, "server", undefined],
      ["truncate", "UPSTREAM_ERROR", 1, "transport", undefined],
      ["size", "RESPONSE_LIMIT", 1, "invalid_response", undefined],
      ["error", "UPSTREAM_ERROR", 0, "rejected", "Redis WRONGTYPE"],
    ]) {
      scenario = mode;
      const op = start(source, "name", ["a"]);
      await assert.rejects(op.result, (error) => {
        assert.deepEqual(
          [error.message, error.category, error.cause?.message],
          [code, category, reason],
        );
        return true;
      });
      assert.deepEqual(await op.settled, { state: "settled", unknownRemoteOutcomes: unknown });
    }
    for (const timeout of [true, false]) {
      const clock = new ManualClock();
      const op = start(source, "name", ["a"], "blue", clock);
      scenario = () => {
        if (timeout) {
          clock.advance(1500);
        } else {
          op.cancel(new Error("cancelled"));
        }
      };
      await assert.rejects(op.result, { message: timeout ? "UPSTREAM_TIMEOUT" : "cancelled" });
      assert.deepEqual(await op.settled, { state: "settled", unknownRemoteOutcomes: 1 });
    }
    const untrusted = create(port, { servername: "other.invalid" });
    const op = start(untrusted, "name", ["a"]);
    await assert.rejects(op.result, (error) => {
      assert.deepEqual(
        [error.message, error.cause?.message],
        ["UPSTREAM_ERROR", "ERR_TLS_CERT_ALTNAME_INVALID"],
      );
      return true;
    });
    assert.deepEqual(await op.settled, { state: "settled", unknownRemoteOutcomes: 0 });
    assert.deepEqual(source.snapshot(), { active: 0, debt: 0, businessRequests: 5 });
    assert.equal(dispatches, 5);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});
