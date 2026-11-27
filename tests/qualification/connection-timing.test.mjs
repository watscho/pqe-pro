import assert from "node:assert/strict";
import test from "node:test";
import { Socket } from "node:net";
import tls from "node:tls";
import { StartupFrames, installConnectionTiming } from "../pro/connection-timing-preload.mjs";
import { connectionTimingSchema } from "../pro/connection-timing-schema.ts";
import { workerStartupLogEvidence } from "../pro/worker-startup-evidence.ts";
import { sourceNeighbors } from "../pro/connection-network-observation.ts";

function frame(type, body) {
  const bytes = Buffer.alloc(5 + body.length);
  bytes[0] = type.charCodeAt(0);
  bytes.writeUInt32BE(body.length + 4, 1);
  body.copy(bytes, 5);
  return bytes;
}

function authentication(code) {
  const body = Buffer.concat([Buffer.alloc(4), Buffer.from("PRIVATE_AUTH_DATA")]);
  body.writeUInt32BE(code);
  return frame("R", body);
}

function fixture(t, emit) {
  const raw = new Socket();
  const encrypted = new Socket();
  const calls = [];
  t.mock.method(Socket.prototype, "connect", function (...args) {
    calls.push({ kind: "connect", receiver: this, args });
    return this;
  });
  t.mock.method(tls, "connect", function (...args) {
    calls.push({ kind: "tls", receiver: this, args });
    return encrypted;
  });
  t.mock.method(encrypted, "write", function (...args) {
    calls.push({ kind: "write", receiver: this, args });
    return false;
  });
  const previousConnect = Socket.prototype.connect;
  const previousTls = tls.connect;
  const previousWrite = Object.getOwnPropertyDescriptor(encrypted, "write");
  const stop = installConnectionTiming({ host: "127.0.0.1", port: 5432, emit });
  t.after(() => {
    stop();
    raw.destroy();
    encrypted.destroy();
  });

  return { raw, encrypted, calls, previousConnect, previousTls, previousWrite, stop };
}

void test("source neighbor observation validates the complete bounded table without hiding corrupt entries", () => {
  const header = "IP address       HW type     Flags       HW address            Mask     Device\n";
  assert.deepEqual(sourceNeighbors(header + "172.17.0.9 0x1 0x2 02:42:ac:11:00:09 * eth0\n"), [
    { ip: "172.17.0.9", mac: "02:42:ac:11:00:09", complete: true },
  ]);
  assert.throws(() => sourceNeighbors(header + "PRIVATE 0x1 0x2 corrupt * eth0\n"));
  assert.throws(() => sourceNeighbors("x".repeat(16385)), /OBSERVATION_BOUND/u);
  assert.throws(
    () => sourceNeighbors(header + "172.17.0.9 0x1 0x2 02:42:ac:11:00:09 * eth0\n".repeat(65)),
    /OBSERVATION_FORMAT/u,
  );
});

void test("startup frame observation handles every split and discards password and cancellation bodies", () => {
  const wire = Buffer.concat([
    authentication(10),
    authentication(11),
    authentication(12),
    authentication(0),
    frame("K", Buffer.from("PRIVATEKEY")),
    frame("Z", Buffer.from("I")),
  ]);
  for (let split = 0; split <= wire.length; split++) {
    const phases = [];
    const frames = new StartupFrames((phase) => phases.push(phase));
    frames.accept(wire.subarray(0, split));
    frames.accept(wire.subarray(split));
    assert.deepEqual(phases, [
      "auth_sasl",
      "auth_continue",
      "auth_final",
      "auth_ok",
      "backend_key_received",
      "ready_received",
    ]);
    assert.equal(frames.invalid, false);
    assert.doesNotMatch(JSON.stringify(phases), /PRIVATE/u);
  }
  const frames = new StartupFrames(() => assert.fail("Oversized observer frames have no phase"));
  const oversized = Buffer.from([0x52, 0, 1, 0, 0]);
  frames.accept(oversized);
  assert.equal(frames.invalid, true);
});

void test("first exact connection observation preserves receivers, write backpressure and all original methods", (t) => {
  const records = [];
  const run = fixture(t, (record) => records.push(record));
  assert.equal(run.raw.connect(1, "unrelated"), run.raw);
  assert.equal(records.length, 0);
  assert.equal(run.raw.connect(5432, "127.0.0.1"), run.raw);
  run.raw.emit("connect");
  const options = { socket: run.raw, servername: "localhost" };
  assert.equal(tls.connect(options), run.encrypted);
  run.encrypted.emit("secureConnect");
  assert.equal(run.encrypted.write(frame("p", Buffer.from("PRIVATE_PASSWORD"))), false);
  run.encrypted.emit("data", authentication(11));
  run.encrypted.emit("data", frame("K", Buffer.from("PRIVATEKEY")));
  run.encrypted.emit("data", frame("Z", Buffer.from("I")));

  assert.equal(records.length, 1);
  const record = connectionTimingSchema.parse(records[0]);
  assert.equal(record.outcome, "ready");
  assert.equal(record.truncated, false);
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE|password|secretKey|127\.0\.0\.1/u);
  assert.equal(Socket.prototype.connect, run.previousConnect);
  assert.equal(tls.connect, run.previousTls);
  assert.deepEqual(Object.getOwnPropertyDescriptor(run.encrypted, "write"), run.previousWrite);
  assert.equal(run.raw.listenerCount("connect"), 0);
  assert.equal(run.encrypted.listenerCount("data"), 0);
  assert.equal(run.encrypted.listenerCount("secureConnect"), 0);
  assert.equal(run.calls[1].receiver, run.raw);
  assert.deepEqual(run.calls[1].args, [5432, "127.0.0.1"]);
  assert.equal(run.calls[2].args[0], options);
  run.encrypted.emit("close");
  assert.equal(records.length, 1);
});

void test("observer cutoff removes its timers and listeners without cancelling the connection", (t) => {
  let cutoff;
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    cutoff = callback;
    return originalTimeout(callback, delay, ...args);
  });
  const records = [];
  const run = fixture(t, (record) => records.push(record));
  run.raw.connect(5432, "127.0.0.1");
  assert.equal(typeof cutoff, "function");
  cutoff();
  assert.equal(connectionTimingSchema.parse(records[0]).outcome, "observation_cutoff");
  assert.equal(run.raw.destroyed, false);
  assert.equal(run.raw.listenerCount("close"), 0);
  assert.equal(Socket.prototype.connect, run.previousConnect);
  assert.equal(tls.connect, run.previousTls);
});

void test("timing evidence is strictly bounded and unknown process output remains discarded", (t) => {
  const records = [];
  const run = fixture(t, (record) => records.push(record));
  run.raw.connect(5432, "127.0.0.1");
  tls.connect({ socket: run.raw });
  for (let index = 0; index < 40; index++) {
    run.encrypted.emit("data", authentication(11));
  }
  run.encrypted.emit("data", frame("Z", Buffer.from("I")));
  const record = connectionTimingSchema.parse(records[0]);
  assert.equal(record.events.length, 32);
  assert.equal(record.truncated, true);
  const output = [
    JSON.stringify(record),
    JSON.stringify({ ...record, password: "PRIVATE" }),
    "PRIVATE RAW LOG",
  ].join("\n");
  const evidence = workerStartupLogEvidence(output);
  assert.deepEqual(evidence.connectionTimings, [record]);
  assert.equal(evidence.ignoredLines, 2);
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|password/u);
});
