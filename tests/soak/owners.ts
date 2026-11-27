import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile, open, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "node:net";
import { replySchema, type Telemetry } from "./contracts.ts";

export class JsonLines {
  #file: FileHandle;
  #tail: Promise<unknown> = Promise.resolve();
  constructor(file: FileHandle) {
    this.#file = file;
  }
  static async create(path: string): Promise<JsonLines> {
    return new JsonLines(await open(path, "wx", 0o600));
  }
  append(value: unknown): Promise<void> {
    const data = JSON.stringify(value) + "\n";
    const next = this.#tail.then(() => this.#file.writeFile(data));
    this.#tail = next;
    return next;
  }
  async close(): Promise<void> {
    try {
      await this.#tail;
      await this.#file.sync();
    } finally {
      await this.#file.close();
    }
  }
}
export async function freePort(port: number): Promise<void> {
  await new Promise<void>((resolveFree, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      server.close((error) => (error ? reject(error) : resolveFree())),
    );
  });
}
export async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const done = once(child, "exit");
  child.kill(signal);
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await done;
  } finally {
    clearTimeout(timer);
  }
}
export async function startProxy() {
  await freePort(9580);
  const runtime = resolve(".runtime/nginx-9580");
  await mkdir(`${runtime}/body`, { recursive: true });
  await mkdir(`${runtime}/proxy`, { recursive: true });
  const template = await readFile("infra/nginx.conf.template", "utf8");
  await writeFile(
    `${runtime}/nginx.conf`,
    template
      .replaceAll("__RUNTIME__", runtime)
      .replaceAll("__APP_PORT__", "9581")
      .replaceAll("__PORT__", "9580"),
  );
  const child = spawn(
    process.env.PQE_NGINX_BIN ?? "nginx",
    ["-p", `${runtime}/`, "-c", `${runtime}/nginx.conf`, "-g", "daemon off;"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const errors: string[] = [];
  child.stderr?.on("data", (value) => {
    if (errors.length < 100) {
      errors.push(String(value).slice(0, 1000));
    }
  });
  child.on("error", (error) => errors.push(error.name));
  return { child, errors };
}
export async function startApplication(logPath: string) {
  await freePort(9581);
  await freePort(9582);
  const log = await open(logPath, "wx", 0o600);
  const child = spawn(
    process.execPath,
    ["--expose-gc", "--max-old-space-size=512", "tests/soak/application.ts"],
    { stdio: ["ignore", log.fd, log.fd, "ipc"] },
  );
  await log.close();
  let next = 0;
  type Reply = ReturnType<typeof replySchema.parse>;
  const pending = new Map<
    number,
    {
      resolve: (value: Reply) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let readyResolve: (value: { pid: number; applicationName: string }) => void = () => {
    /* Explicit no-op: this callback has no owned work. */
  };
  let readyReject: (error: Error) => void = () => {
    /* Explicit no-op: this callback has no owned work. */
  };
  const ready = new Promise<{ pid: number; applicationName: string }>((resolveReady, reject) => {
    readyResolve = resolveReady;
    readyReject = reject;
  });
  const startup = setTimeout(() => readyReject(new Error("APP_START_TIMEOUT")), 8000);
  child.on("message", (raw) => {
    const parsed = replySchema.safeParse(raw);
    if (!parsed.success) {
      readyReject(new Error("INVALID_APP_IPC"));
      return;
    }
    const value = parsed.data;
    if (value.type === "ready") {
      clearTimeout(startup);
      readyResolve(value);
      return;
    }
    const waiter = pending.get(value.id);
    if (!waiter) {
      return;
    }
    pending.delete(value.id);
    clearTimeout(waiter.timer);
    if (value.type === "failure") {
      waiter.reject(new Error(value.code));
    } else {
      waiter.resolve(value);
    }
  });
  const fail = (error: Error) => {
    clearTimeout(startup);
    readyReject(error);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  };
  child.on("error", fail);
  child.once("exit", () => fail(new Error("APP_EXITED")));
  const ask = (action: "snapshot" | "gc" | "shutdown"): Promise<Reply> =>
    new Promise((resolveReply, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("IPC_TIMEOUT"));
      }, 8000);
      pending.set(id, { resolve: resolveReply, reject, timer });
      child.send({ id, action }, (error) => {
        if (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    });
  try {
    const identity = await ready;
    const snapshot = async (action: "snapshot" | "gc" = "snapshot"): Promise<Telemetry> => {
      const value = await ask(action);
      assert.equal(value.type, "reply");
      if (value.type !== "reply") {
        throw new Error("INVALID_SNAPSHOT_REPLY");
      }
      return value.value;
    };
    return {
      child,
      ...identity,
      snapshot,
      async close() {
        const value = await ask("shutdown");
        assert.equal(value.type, "closed");
        if (child.exitCode === null && child.signalCode === null) {
          const done = once(child, "exit");
          const timer = setTimeout(() => child.kill("SIGTERM"), 4000);
          try {
            await done;
          } finally {
            clearTimeout(timer);
          }
        }
        assert.equal(child.exitCode, 0, "Application must exit naturally after teardown");
        return value;
      },
    };
  } catch (error) {
    await stop(child);
    throw error;
  }
}
