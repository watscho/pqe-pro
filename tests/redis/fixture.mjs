import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "@pqe-pro/node";
import { RedisSource } from "@pqe-pro/source-redis";

export async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pqe-redis-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name) => join(directory, name);
  await writeFile(
    path("openssl.cnf"),
    "[req]\ndistinguished_name=dn\nx509_extensions=tls\nprompt=no\n[dn]\nCN=localhost\n[tls]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n",
  );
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
      "-config",
      path("openssl.cnf"),
      "-keyout",
      path("server.key"),
      "-out",
      path("server.crt"),
    ],
    { stdio: "ignore" },
  );
  const ca = await readFile(path("server.crt"), "utf8");
  const tenants = ["blue", "green"].map((name) => ({
    tenantId: name,
    namespace: name,
    username: name,
    password: randomBytes(32).toString("hex"),
  }));
  const create = (port, overrides = {}) =>
    new RedisSource(
      {
        id: "catalog",
        host: "127.0.0.1",
        port,
        servername: "localhost",
        ca,
        capacity: 2,
        rootReserve: 0,
        maxQueuedTasks: 1,
        maxDurationMs: 1500,
        tenants,
        ...overrides,
      },
      [
        { id: "stock", command: "HMGET", key: "stock" },
        { id: "name", command: "GET", key: "name" },
      ],
    );
  return { directory, path, ca, tenants, create };
}

export function start(source, lookup, ids, tenantId = "blue", clock = systemClock) {
  const deadlineAtMs = clock.now() + 1500;
  return source.start(
    { lookup, ids },
    {
      clock,
      tenantId,
      kind: "group",
      signal: new AbortController().signal,
      requestId: "read",
      operationId: "read",
      deadlineAtMs,
      remainingMs: () => deadlineAtMs - clock.now(),
      throwIfExpired() {
        if (clock.now() >= deadlineAtMs) {
          throw new Error("DEADLINE_EXCEEDED");
        }
      },
      async acquired() {
        return;
      },
    },
  );
}
