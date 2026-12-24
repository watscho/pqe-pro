import assert from "node:assert/strict";
import test from "node:test";
import { IncomingMessage, ServerResponse } from "node:http";
import { createServer, Socket, type AddressInfo } from "node:net";
import { writeBounded } from "../src/execution/presentation/node/node-exchange.ts";
import { sendTlsCancel } from "../src/execution/infrastructure/postgres/tls-cancel.ts";
import { ManualClock, flush } from "./helpers.ts";

// §9.1: one injected monotonic clock and timer domain per process. These timers fire only when the
// injected clock says so, never by wall time.

void test("writeBounded's idle timeout is scheduled on the injected clock", async () => {
  const clock = new ManualClock();
  const socket = new Socket();
  const response = new ServerResponse(new IncomingMessage(socket));
  try {
    let settled = false;
    const written = writeBounded(response, new Uint8Array(131072), 100, undefined, clock);
    void written.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flush();
    clock.advance(99);
    await flush();
    assert.equal(settled, false, "no wall-clock timer may end the wait");
    clock.advance(1);
    await flush();
    assert.equal(settled, true, "the injected clock alone ends the wait");
    await assert.rejects(written, /WRITE_FAILED/u);
    assert.equal(response.destroyed, true);
  } finally {
    response.destroy();
    socket.destroy();
  }
});

void test("sendTlsCancel's transport timeout is scheduled on the injected clock", async () => {
  const clock = new ManualClock();
  const sockets = new Set<Socket>();
  // Accepts the connection and never answers the SSLRequest.
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    let settled = false;
    const cancel = sendTlsCancel(
      { host: "127.0.0.1", port, servername: "localhost", ca: "" },
      { pid: 1, secret: 1 },
      250,
      clock,
    );
    void cancel.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    for (let attempt = 0; attempt < 100 && sockets.size === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(sockets.size, 1, "the cancel connection reached the silent server");
    clock.advance(249);
    await flush();
    assert.equal(settled, false);
    clock.advance(1);
    await flush();
    assert.equal(settled, true, "the injected clock alone ends the cancel attempt");
    await assert.rejects(cancel, /CANCEL_TRANSPORT_TIMEOUT/u);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
