import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { open, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { z } from "zod";
import { envelopeSchema, workerSnapshotSchema, type Envelope } from "./contracts.ts";
import { journalSchema, reservationSchema, type FleetReservation } from "./budget.ts";
import { freePort, stop } from "../soak/owners.ts";
import { localPostgresTarget } from "../postgres/target.ts";
import { until } from "../postgres/helpers.ts";
import { command } from "../resilience/harness.ts";

export class RpcChild {
  readonly child: ChildProcess;
  readonly events: Envelope[] = [];
  readonly boot: Promise<unknown>;
  readonly ready: Promise<unknown>;
  closed: unknown;
  #id = 0;
  #pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(child: ChildProcess) {
    this.child = child;
    let bootResolve: (value: unknown) => void = () => {
      /* Explicit no-op: this callback has no owned work. */
    };
    let readyResolve: (value: unknown) => void = () => {
      /* Explicit no-op: this callback has no owned work. */
    };
    let readyReject: (error: Error) => void = () => {
      /* Explicit no-op: this callback has no owned work. */
    };
    let bootReject: (error: Error) => void = () => {
      /* Explicit no-op: this callback has no owned work. */
    };
    this.boot = new Promise((resolveBoot, reject) => {
      bootResolve = resolveBoot;
      bootReject = reject;
    });
    void this.boot.catch(() => {
      /* Explicit no-op: this callback has no owned work. */
    });
    this.ready = new Promise((resolveReady, reject) => {
      readyResolve = resolveReady;
      readyReject = reject;
    });
    void this.ready.catch(() => {
      /* Explicit no-op: this callback has no owned work. */
    });
    const startup = setTimeout(() => {
      bootReject(new Error("CHILD_START_TIMEOUT"));
      readyReject(new Error("CHILD_START_TIMEOUT"));
    }, 6000);
    const failed = (error: Error) => {
      clearTimeout(startup);
      bootReject(error);
      readyReject(error);
      for (const value of this.#pending.values()) {
        clearTimeout(value.timer);
        value.reject(error);
      }
      this.#pending.clear();
    };
    child.on("error", failed);
    child.once("exit", () => failed(new Error("CHILD_EXITED")));
    child.on("message", (raw) => {
      const parsed = envelopeSchema.safeParse(raw);
      if (!parsed.success) {
        failed(new Error("INVALID_CHILD_ENVELOPE"));
        return;
      }
      const value = parsed.data;
      if (value.type === "boot") {
        bootResolve(value.data);
        return;
      }
      if (value.type === "ready") {
        clearTimeout(startup);
        readyResolve(value.data);
        return;
      }
      if (value.type === "event") {
        if (this.events.length < 100) {
          this.events.push(value);
        }
        return;
      }
      if (value.type === "closed") {
        this.closed = value.data;
        return;
      }
      if (value.id === undefined) {
        return;
      }
      const waiter = this.#pending.get(value.id);
      if (!waiter) {
        return;
      }
      this.#pending.delete(value.id);
      clearTimeout(waiter.timer);
      if (value.ok) {
        waiter.resolve(value.data);
      } else {
        waiter.reject(new Error(value.code ?? "CHILD_REQUEST_FAILED"));
      }
    });
  }
  call(action: string, data?: unknown): Promise<unknown> {
    return new Promise((resolveReply, reject) => {
      const id = ++this.#id;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("CHILD_RPC_TIMEOUT"));
      }, 8000);
      this.#pending.set(id, { resolve: resolveReply, reject, timer });
      this.child.send({ id, action, ...(data === undefined ? {} : { data }) }, (error) => {
        if (error) {
          clearTimeout(timer);
          this.#pending.delete(id);
          reject(error);
        }
      });
    });
  }
  async exited(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    await once(this.child, "exit");
  }
  async terminate(): Promise<void> {
    await stop(this.child);
  }
}
export async function launch(entry: string, data: unknown, logPath: string): Promise<RpcChild> {
  const log = await open(logPath, "wx", 0o600);
  try {
    return new RpcChild(
      spawn(process.execPath, [entry, JSON.stringify(data)], {
        stdio: ["ignore", log.fd, log.fd, "ipc"],
      }),
    );
  } finally {
    await log.close();
  }
}
export class Coordinator {
  readonly rpc: RpcChild;
  private constructor(rpc: RpcChild) {
    this.rpc = rpc;
  }
  static async adopt(rpc: RpcChild) {
    await rpc.ready;
    return new Coordinator(rpc);
  }
  static async start(
    file: string,
    fleetId: string,
    initialize: boolean,
    log: string,
    options: { recoverStaleOwner?: boolean } = {},
  ) {
    const rpc = await launch(
      "tests/fleet/coordinator.ts",
      { file, fleetId, initialize, ...options },
      log,
    );
    try {
      await rpc.ready;
      return new Coordinator(rpc);
    } catch (error) {
      await rpc.terminate();
      throw error;
    }
  }
  async snapshot() {
    return journalSchema.parse(await this.rpc.call("snapshot"));
  }
  async reserve(slot: number) {
    return reservationSchema.parse(await this.rpc.call("reserve", slot));
  }
  async transition(
    generation: string,
    action: "claim" | "drain" | "noteDebt" | "exited",
    value?: number,
  ) {
    return reservationSchema.parse(
      await this.rpc.call("transition", {
        generation,
        action,
        ...(value === undefined ? {} : { value }),
      }),
    );
  }
  async reconcile(generation: string) {
    return z.boolean().parse(await this.rpc.call("reconcile", generation));
  }
  async close() {
    await this.rpc.call("close");
    await this.rpc.exited();
    assert.equal(this.rpc.child.exitCode, 0);
  }
}
export class Worker {
  readonly rpc: RpcChild;
  readonly reservation: FleetReservation;
  readonly port: number;
  constructor(rpc: RpcChild, reservation: FleetReservation, port: number) {
    this.rpc = rpc;
    this.reservation = reservation;
    this.port = port;
  }
  static async start(coordinator: Coordinator, slot: number, log: string, drainMs = 1500) {
    const reservation = await coordinator.reserve(slot);
    const port = 9681 + slot * 10;
    await freePort(port);
    await freePort(port + 1);
    const rpc = await launch("tests/fleet/worker.ts", { reservation, port, drainMs }, log);
    try {
      const identity = z
        .strictObject({ pid: z.number().int().positive(), generation: z.uuid() })
        .parse(await rpc.boot);
      assert.equal(identity.generation, reservation.generation);
      assert.equal(identity.pid, rpc.child.pid);
      await coordinator.transition(reservation.generation, "claim", identity.pid);
      await rpc.call("admit");
      await rpc.ready;
      return new Worker(rpc, reservation, port);
    } catch (error) {
      await rpc.terminate();
      throw error;
    }
  }
  async snapshot() {
    return workerSnapshotSchema.parse(await this.rpc.call("snapshot"));
  }
  async call(action: string, data?: unknown) {
    return this.rpc.call(action, data);
  }
  signal(signal: NodeJS.Signals) {
    this.rpc.child.kill(signal);
  }
  async exited() {
    await this.rpc.exited();
  }
}
export class FleetProxy {
  #runtime = resolve(localPostgresTarget().directory, "..", "nginx-9680");
  #child: ChildProcess | undefined;
  readonly errors: string[] = [];
  /** For each reload, how long the old Nginx workers still ran; `configure` allows 5 seconds. */
  readonly reloadMs: number[] = [];
  async configure(slots: readonly number[], reload = false) {
    if (!slots.length) {
      throw new Error("EMPTY_PROXY_FLEET");
    }
    await mkdir(this.#runtime + "/body", { recursive: true });
    await mkdir(this.#runtime + "/proxy", { recursive: true });
    await mkdir(this.#runtime + "/logs", { recursive: true });
    const route = slots.join("-");
    const proxy = (target: string) =>
      `proxy_pass ${target};proxy_http_version 1.1;proxy_set_header Host $http_host;proxy_set_header Connection "";proxy_buffering off;proxy_cache off;proxy_next_upstream off;proxy_connect_timeout 1s;proxy_read_timeout 5s;proxy_send_timeout 5s;`;
    const locations = [
      `location / {${proxy("http://fleet_nodes")}}`,
      ...[0, 1, 2].map(
        (slot) =>
          `location /w/${slot}/ {rewrite ^/w/${slot}/(.*)$ /$1 break;${proxy(`http://127.0.0.1:${9681 + slot * 10}`)}}`,
      ),
    ].join("\n");
    const config = `worker_processes 1;pid "${this.#runtime}/nginx.pid";error_log stderr warn;events{worker_connections 512;}http{access_log off;client_body_temp_path "${this.#runtime}/body";proxy_temp_path "${this.#runtime}/proxy";client_max_body_size 16k;gzip off;send_timeout 5s;upstream fleet_nodes{${slots.map((slot) => `server 127.0.0.1:${9681 + slot * 10} max_fails=0;`).join("")}}server{listen 127.0.0.1:9680;server_name localhost;add_header X-PQE-Proxy nginx always;add_header X-PQE-Upstream $upstream_addr always;add_header X-PQE-Route "${route}" always;${locations}}}`;
    await writeFile(this.#runtime + "/nginx.conf", config);
    if (reload) {
      const master = this.#child?.pid;
      if (!master) {
        throw new Error("PROXY_OWNER_MISSING");
      }
      const { stdout } = await promisify(execFile)("ps", ["-axo", "pid=,ppid="]);
      const previous = stdout
        .trim()
        .split("\n")
        .map((line) => line.trim().split(/\s+/u).map(Number))
        .filter((row) => row[1] === master)
        .map((row) => row[0])
        .filter((pid): pid is number => pid !== undefined && Number.isSafeInteger(pid) && pid > 0);
      assert.ok(previous.length > 0, "Owned Nginx worker must be observed before reload");
      const started = performance.now();
      await command(["tests/fleet/reload-nginx.ts", this.#runtime]);
      // A new config header on one connection does not fence every old Nginx worker.
      await until(
        async () =>
          previous.every((pid) => {
            try {
              process.kill(pid, 0);
              return false;
            } catch (error) {
              if (Reflect.get(Object(error), "code") !== "ESRCH") {
                throw error;
              }
              return true;
            }
          }),
        Boolean,
        5000,
      );
      this.reloadMs.push(performance.now() - started);
    } else {
      await freePort(9680);
      this.#child = spawn(
        process.env.PQE_NGINX_BIN ?? "nginx",
        ["-p", this.#runtime + "/", "-c", this.#runtime + "/nginx.conf", "-g", "daemon off;"],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      this.#child.stderr?.on("data", (value) => {
        if (this.errors.length < 100) {
          this.errors.push(String(value).slice(0, 1000));
        }
      });
      this.#child.on("error", (error) => this.errors.push(error.name));
    }
    await until(
      async () => {
        try {
          const response = await fetch("http://127.0.0.1:9680/health");
          await response.arrayBuffer();
          return (
            response.ok &&
            response.headers.get("x-pqe-proxy") === "nginx" &&
            response.headers.get("x-pqe-route") === route
          );
        } catch {
          return false;
        }
      },
      Boolean,
      5000,
    );
  }
  async close() {
    if (this.#child) {
      await stop(this.#child, "SIGQUIT");
    }
  }
}
