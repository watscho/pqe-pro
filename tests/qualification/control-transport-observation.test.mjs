import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import test from "node:test";
import { installControlTransportObservation } from "../pro/control-transport-observation.mjs";
import { controlTransportObservationSchema } from "../pro/control-transport-observation-schema.ts";

const errors = channel("http.client.request.error");
const endpoint = "https://control.example.test:9443";
const commandId = "12fa9eda-1d53-4338-aa6e-ef380fc47c6b";

function request(overrides = {}) {
  return {
    method: "POST",
    path: "/v1/control",
    reusedSocket: true,
    socket: { bytesWritten: 1234 },
    writableFinished: true,
    destroyed: true,
    get body() {
      throw new Error("PRIVATE_BODY_MUST_NOT_BE_READ");
    },
    getHeader(name) {
      if (name === "host") {
        return "control.example.test:9443";
      }

      assert.equal(name, "x-pqe-command-id", "no credentials or other headers may be read");
      return commandId;
    },
    ...overrides,
  };
}

function observe(t, options = {}) {
  const records = [];
  const stop = installControlTransportObservation({
    endpoint,
    emit: (record) => records.push(record),
    now: () => 123456789,
    ...options,
  });
  t.after(stop);
  return { records, stop };
}

void test("control transport observation correlates a reused-socket reset without reading private data", (t) => {
  const { records } = observe(t);
  const error = Object.assign(new Error("PRIVATE_ERROR_MESSAGE"), {
    code: "ECONNRESET",
    detail: "PRIVATE_ERROR_DETAIL",
  });

  errors.publish({ request: request(), error });

  assert.equal(records.length, 1);
  assert.deepEqual(controlTransportObservationSchema.parse(records[0]), {
    event: "worker_control_transport_error",
    commandId,
    path: "/v1/control",
    errorCode: "ECONNRESET",
    reusedSocket: true,
    socketAssigned: true,
    socketBytesWritten: 1234,
    requestFinished: true,
    requestDestroyed: true,
    responseStarted: false,
    recordedAtUnixMs: 123456789,
  });
  assert.ok(Object.isFrozen(records[0]));
  assert.ok(Buffer.byteLength(JSON.stringify(records[0])) < 1024);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE|example|9443/u);
});

void test("control transport observation ignores foreign hosts, paths, methods and malformed command IDs", (t) => {
  const { records } = observe(t);
  for (const foreign of [
    { path: "/v1/control?secret=value" },
    { path: "/business" },
    { method: "GET" },
    { getHeader: () => "foreign.example.test:9443" },
    { getHeader: (name) => (name === "host" ? "control.example.test:9443" : "PRIVATE_ID") },
    { getHeader: undefined },
  ]) {
    errors.publish({ request: request(foreign), error: { code: "ECONNRESET" } });
  }
  errors.publish({ request: null, error: null });

  assert.deepEqual(records, []);
});

void test("control transport observation redacts unknown error codes and absent or unsafe socket counters", (t) => {
  const { records } = observe(t);
  for (const socket of [
    undefined,
    { bytesWritten: -1 },
    { bytesWritten: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    errors.publish({
      request: request({ path: "/v1/lookup", socket, reusedSocket: false, res: {} }),
      error: { code: "PRIVATE_REMOTE_STRING" },
    });
  }

  for (const record of records) {
    assert.equal(controlTransportObservationSchema.parse(record).errorCode, "OTHER");
    assert.equal(record.socketBytesWritten, null);
    assert.equal(record.reusedSocket, false);
    assert.equal(record.responseStarted, true);
  }
  assert.equal(records.length, 3);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/u);
});

void test("control transport observation stops after eight bounded records and leaves other subscribers intact", (t) => {
  let originalCalls = 0;
  const original = () => originalCalls++;
  errors.subscribe(original);
  t.after(() => errors.unsubscribe(original));
  const { records, stop } = observe(t);

  for (let index = 0; index < 10; index++) {
    errors.publish({ request: request(), error: { code: "EPIPE" } });
  }
  stop();
  stop();
  errors.publish({ request: request(), error: { code: "ECONNRESET" } });

  assert.equal(records.length, 8);
  assert.equal(originalCalls, 11);
  assert.ok(records.every((record) => controlTransportObservationSchema.safeParse(record).success));
});

void test("control transport observation detaches on sink backpressure, sink failure or getter failure", (t) => {
  for (const failure of ["backpressure", "sink", "getter"]) {
    let calls = 0;
    const { stop } = observe(t, {
      emit() {
        calls++;
        if (failure === "sink") {
          throw new Error("PRIVATE_SINK_ERROR");
        }
        return false;
      },
    });
    const first = request();
    if (failure === "getter") {
      Object.defineProperty(first, "path", {
        get() {
          throw new Error("PRIVATE_GETTER_ERROR");
        },
      });
    }

    assert.doesNotThrow(() => errors.publish({ request: first, error: { code: "ECONNRESET" } }));
    errors.publish({ request: request(), error: { code: "ECONNRESET" } });
    assert.equal(calls, failure === "getter" ? 0 : 1);
    stop();
  }
});

void test("control transport observation rejects invalid endpoints and does not emit invalid timestamps", (t) => {
  for (const invalid of [
    "http://control.example.test",
    "https://user:password@control.example.test",
    "https://control.example.test/path",
    "https://control.example.test?secret=value",
  ]) {
    assert.throws(() => installControlTransportObservation({ endpoint: invalid, emit() {} }));
  }

  for (const timestamp of [-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const { records, stop } = observe(t, { now: () => timestamp });
    errors.publish({ request: request(), error: { code: "ECONNRESET" } });
    assert.deepEqual(records, []);
    stop();
  }
});
