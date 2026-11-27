import { readFileSync } from "node:fs";
import net, { Socket } from "node:net";
import tls from "node:tls";
import { installControlTransportObservation } from "./control-transport-observation.mjs";

/** Observe framing categories only. Never retain authentication bytes or cancellation keys. */
export class StartupFrames {
  #header = Buffer.alloc(5);
  #prefix = Buffer.alloc(4);
  #headerUsed = 0;
  #bodyUsed = 0;
  #remaining = 0;
  #type;
  #emit;
  invalid = false;

  constructor(emit) {
    this.#emit = emit;
  }

  accept(chunk) {
    if (this.invalid || !Buffer.isBuffer(chunk)) {
      this.invalid = true;
      return;
    }

    let offset = 0;
    while (offset < chunk.length) {
      if (this.#headerUsed < 5) {
        const count = Math.min(5 - this.#headerUsed, chunk.length - offset);
        chunk.copy(this.#header, this.#headerUsed, offset, offset + count);
        this.#headerUsed += count;
        offset += count;
        if (this.#headerUsed < 5) {
          return;
        }

        const length = this.#header.readUInt32BE(1);
        if (length < 4 || length > 65535) {
          this.invalid = true;
          return;
        }

        this.#type = this.#header[0];
        this.#remaining = length - 4;
        this.#bodyUsed = 0;
      }

      const count = Math.min(this.#remaining, chunk.length - offset);
      if (this.#type === 0x52 && this.#bodyUsed < 4) {
        const prefixCount = Math.min(4 - this.#bodyUsed, count);
        chunk.copy(this.#prefix, this.#bodyUsed, offset, offset + prefixCount);
      }
      this.#bodyUsed += count;
      this.#remaining -= count;
      offset += count;
      if (this.#remaining > 0) {
        continue;
      }

      if (this.#type === 0x52 && this.#bodyUsed >= 4) {
        const phase = new Map([
          [0, "auth_ok"],
          [10, "auth_sasl"],
          [11, "auth_continue"],
          [12, "auth_final"],
        ]).get(this.#prefix.readUInt32BE(0));
        if (phase) {
          this.#emit(phase);
        }
      } else if (this.#type === 0x4b) {
        this.#emit("backend_key_received");
      } else if (this.#type === 0x5a) {
        this.#emit("ready_received");
      }

      this.#headerUsed = 0;
    }
  }
}

function throttling() {
  try {
    const text = readFileSync("/sys/fs/cgroup/cpu.stat", "utf8");
    if (Buffer.byteLength(text) > 4096) {
      return null;
    }

    const value = (key) => {
      const matched = new RegExp(`^${key} ([0-9]{1,16})$`, "mu").exec(text);
      const parsed = matched ? Number(matched[1]) : NaN;
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    };
    return { periods: value("nr_throttled"), microseconds: value("throttled_usec") };
  } catch {
    return null;
  }
}

/** Test-only first-connection observer; forwards original calls and never owns source settlement. */
export function installConnectionTiming({ host, port, emit }) {
  const originalConnect = Socket.prototype.connect;
  const originalTls = tls.connect;
  const cleanups = [];
  const events = [];
  let raw;
  let encrypted;
  let originalWrite;
  let originalWriteDescriptor;
  let wrappedWrite;
  let startedAt;
  let startedCpu;
  let startedThrottle;
  let interval;
  let cutoff;
  let nextTick;
  let maxEventLoopDelayMs = 0;
  let done = false;
  let truncated = false;

  const listen = (target, event, listener) => {
    target.on(event, listener);
    cleanups.push(() => target.removeListener(event, listener));
  };
  const mark = (phase) => {
    if (done) {
      return;
    }
    if (events.length === 32) {
      truncated = true;
      return;
    }

    const cpu = process.cpuUsage(startedCpu);
    events.push({
      phase,
      elapsedMs: Math.min(60000, Math.max(0, performance.now() - startedAt)),
      userUs: cpu.user,
      systemUs: cpu.system,
    });
  };
  const restore = () => {
    if (Socket.prototype.connect === connect) {
      Socket.prototype.connect = originalConnect;
    }
    if (tls.connect === secure) {
      tls.connect = originalTls;
    }
    if (encrypted && encrypted.write === wrappedWrite) {
      if (originalWriteDescriptor) {
        Object.defineProperty(encrypted, "write", originalWriteDescriptor);
      } else {
        delete encrypted.write;
      }
    }

    clearInterval(interval);
    clearTimeout(cutoff);
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  };
  const finish = (outcome) => {
    if (done) {
      return;
    }

    done = true;
    restore();
    const final = throttling();
    const delta = (key) => {
      const before = startedThrottle?.[key];
      const after = final?.[key];
      return before !== null && after !== null && before !== undefined && after >= before
        ? after - before
        : null;
    };
    try {
      emit({
        event: "worker_postgres_connection_timing",
        outcome,
        events,
        maxEventLoopDelayMs,
        throttledPeriods: delta("periods"),
        throttledUs: delta("microseconds"),
        truncated,
      });
    } catch {
      // Diagnostic output cannot replace the original connection outcome.
    }
  };

  function connect(...args) {
    if (!raw && args[0] === port && args[1] === host && this instanceof Socket) {
      raw = this;
      startedAt = performance.now();
      startedCpu = process.cpuUsage();
      startedThrottle = throttling();
      mark("tcp_start");
      nextTick = performance.now() + 10;
      interval = setInterval(() => {
        const now = performance.now();
        maxEventLoopDelayMs = Math.min(60000, Math.max(maxEventLoopDelayMs, now - nextTick));
        nextTick = now + 10;
      }, 10);
      interval.unref();
      cutoff = setTimeout(() => {
        mark("observation_cutoff");
        finish("observation_cutoff");
      }, 2000);
      cutoff.unref();
      listen(raw, "connect", () => mark("tcp_ready"));
      listen(raw, "error", () => {
        mark("transport_error");
        finish("error");
      });
      listen(raw, "close", () => {
        mark("transport_close");
        finish("closed_before_ready");
      });
    }

    return Reflect.apply(originalConnect, this, args);
  }

  function secure(...args) {
    const options = args[0];
    if (!raw || !options || options.socket !== raw || done) {
      return Reflect.apply(originalTls, this, args);
    }

    mark("tls_start");
    const result = Reflect.apply(originalTls, this, args);
    encrypted = result;
    mark("tls_created");
    const frames = new StartupFrames((phase) => {
      mark(phase);
      if (phase === "ready_received") {
        finish("ready");
      }
    });
    originalWrite = result.write;
    originalWriteDescriptor = Object.getOwnPropertyDescriptor(result, "write");
    wrappedWrite = function (...writeArgs) {
      const chunk = writeArgs[0];
      if (Buffer.isBuffer(chunk)) {
        if (chunk[0] === 0x70) {
          mark("auth_response_queued");
        } else if (chunk.length >= 8 && chunk.readUInt32BE(4) === 0x00030000) {
          mark("startup_queued");
        }
      }

      return Reflect.apply(originalWrite, this, writeArgs);
    };
    result.write = wrappedWrite;
    listen(result, "secureConnect", () => mark("tls_ready"));
    listen(result, "data", (chunk) => {
      frames.accept(chunk);
      truncated ||= frames.invalid;
    });
    listen(result, "error", () => {
      mark("transport_error");
      finish("error");
    });
    listen(result, "close", () => {
      mark("transport_close");
      finish("closed_before_ready");
    });
    return result;
  }

  Socket.prototype.connect = connect;
  tls.connect = secure;
  return restore;
}

if (process.env.PQE_CONNECTION_TIMING === "1") {
  const bytes = readFileSync("/private/config.json");
  if (bytes.length > 65536) {
    throw new Error("CONNECTION_TIMING_CONFIG_BOUND");
  }

  const config = JSON.parse(bytes.toString("utf8"));
  const host = config?.postgres?.host;
  const port = config?.postgres?.port;
  if (typeof host !== "string" || net.isIP(host) !== 4 || port !== 5432) {
    throw new Error("CONNECTION_TIMING_EXACT_SOURCE_REQUIRED");
  }

  installConnectionTiming({
    host,
    port,
    emit: (record) => process.stderr.write(JSON.stringify(record) + "\n"),
  });

  installControlTransportObservation({
    endpoint: config?.authority?.endpoint,
    emit: (record) => process.stderr.write(JSON.stringify(record) + "\n"),
  });
}
