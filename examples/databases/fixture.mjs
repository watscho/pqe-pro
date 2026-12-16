import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const images = {
  postgres: "postgres@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
  mysql: "mysql:8.4.13.1@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5",
  redis: "redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe",
};
const password = () => randomBytes(24).toString("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const base = { capacity: 2, rootReserve: 0, maxQueuedTasks: 1, maxDurationMs: 1500 };
const exec = (file, args, options = {}) =>
  execFileSync(file, args, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120000,
    ...options,
  }).trim();

function docker(args, input, env = {}) {
  try {
    return exec("docker", args, { input, env: { ...process.env, ...env } });
  } catch {
    // Do not pass driver diagnostics or environment details to example output.
    throw new Error(
      "Docker " + args[0] + " failed. Check the local engine, image and container readiness.",
    );
  }
}

async function waitFor(probe) {
  const deadline = performance.now() + 120000;
  do {
    try {
      if (probe()) {
        return;
      }
    } catch {
      /* The service may still be initializing. */
    }
    await delay(500);
  } while (performance.now() < deadline);
  throw new Error("Container did not become ready within two minutes");
}

async function postgres(start, ca) {
  const serverId = randomUUID();
  const generation = randomUUID();
  const secret = password();
  const { id, port } = start(
    "postgres",
    5432,
    ["--env", "POSTGRES_PASSWORD"],
    [
      "sh",
      "-ec",
      "cp /tls/server.key /tmp/server.key && chown postgres /tmp/server.key && chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tmp/server.key",
    ],
    { POSTGRES_PASSWORD: password() },
  );
  await waitFor(() =>
    docker(["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).includes(
      "accepting connections",
    ),
  );
  const version = docker(
    [
      "exec",
      "-i",
      "-u",
      "postgres",
      id,
      "psql",
      "-XAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-d",
      "postgres",
    ],
    `
 CREATE ROLE reader LOGIN PASSWORD '${secret}';
 CREATE SCHEMA pqe_meta;
 CREATE TABLE pqe_meta.identity(singleton boolean PRIMARY KEY,server_id uuid NOT NULL);
 INSERT INTO pqe_meta.identity VALUES(true,'${serverId}');
 CREATE SCHEMA app;
 CREATE TABLE app.items(tenant_id text, board text, id text, title text, PRIMARY KEY(tenant_id,id));
 INSERT INTO app.items VALUES ('blue','main','1','blue'),('green','main','1','green'),('blue','public','2','public');
 ALTER TABLE app.items ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.items FORCE ROW LEVEL SECURITY;
 CREATE POLICY tenant_read ON app.items FOR SELECT TO reader USING (tenant_id=current_setting('pqe.tenant_id',true));
 GRANT USAGE ON SCHEMA pqe_meta,app TO reader;
 GRANT SELECT ON pqe_meta.identity,app.items TO reader;
 SHOW server_version;
 `,
  );
  assert.match(version, /^17\./);
  console.log("PostgreSQL", version.split(" ")[0]);
  return {
    ...base,
    id: "items",
    ca,
    serverId,
    generation,
    host: "127.0.0.1",
    servername: "localhost",
    port,
    user: "reader",
    database: "postgres",
    password: secret,
    expectedMajor: 17,
    rlsRelations: ["app.items"],
    cleanupMs: 1000,
  };
}

async function mysql(start, ca) {
  const { id, port } = start(
    "mysql",
    3306,
    ["--env", "MYSQL_ROOT_PASSWORD"],
    [
      "--ssl-ca=/tls/server.crt",
      "--ssl-cert=/tls/server.crt",
      "--ssl-key=/tls/server.key",
      "--require_secure_transport=ON",
    ],
    { MYSQL_ROOT_PASSWORD: password() },
  );
  const sql = (input) =>
    docker(
      [
        "exec",
        "-i",
        id,
        "sh",
        "-ec",
        'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql --protocol=TCP -h 127.0.0.1 -u root --batch --skip-column-names',
      ],
      input,
    );
  await waitFor(() => sql("SELECT 1;") === "1");
  const [version, serverId] = sql("SELECT VERSION(),@@server_uuid;").split("\t");
  assert.match(version, /^8\.4\./);
  console.log("MySQL", version);
  const tenants = ["blue", "green"].map((tenantId) => ({
    tenantId,
    database: "db_" + tenantId,
    user: "reader_" + tenantId,
    password: password(),
  }));
  for (const tenant of tenants) {
    const { database, user, tenantId } = tenant;
    sql(`CREATE DATABASE ${database};
 CREATE TABLE ${database}.items(id VARCHAR(10) PRIMARY KEY,board VARCHAR(20),title VARCHAR(20));
 INSERT INTO ${database}.items VALUES ('1','main','${tenantId}');
 CREATE USER '${user}'@'%' IDENTIFIED BY '${tenant.password}' REQUIRE SSL;
 GRANT SELECT ON ${database}.items TO '${user}'@'%';
 GRANT SELECT ON performance_schema.processlist TO '${user}'@'%';`);
  }
  return { ...base, id: "titles", ca, serverId, host: "localhost", port, tenants, cleanupMs: 1000 };
}

async function redis(start, ca, directory) {
  const seed = password();
  const tenants = ["blue", "green"].map((tenantId) => ({
    tenantId,
    username: tenantId,
    namespace: tenantId,
    password: password(),
  }));
  writeFileSync(
    join(directory, "redis.conf"),
    [
      "port 0",
      "tls-port 6379",
      "tls-cert-file /tls/server.crt",
      "tls-key-file /tls/server.key",
      "tls-ca-cert-file /tls/server.crt",
      "tls-auth-clients no",
      'save ""',
      "appendonly no",
      "user default off",
      "user seed on #" + digest(seed) + " ~* +hset +echo",
      ...tenants.map(
        (t) =>
          "user " +
          t.username +
          " on #" +
          digest(t.password) +
          " ~" +
          t.namespace +
          ":* +get +hmget",
      ),
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  const { id, port } = start(
    "redis",
    6379,
    ["--user", process.getuid() + ":" + process.getgid()],
    ["redis-server", "/tls/redis.conf"],
  );
  const version = docker(["exec", id, "redis-server", "--version"]).match(/v=(7\.4\.\d+)/)?.[1];
  assert.ok(version);
  console.log("Redis", version);
  const cli = ["exec", "-i", id, "redis-cli", "--tls", "--cacert", "/tls/server.crt"];
  await waitFor(() => docker(cli, "AUTH seed " + seed + "\nECHO ready\n").includes("ready"));
  const output = docker(
    [...cli, "--pipe"],
    [
      ["AUTH", "seed", seed],
      ["HSET", "blue:stock", "1", "0"],
      ["HSET", "green:stock", "1", "8"],
    ]
      .map(
        (args) =>
          "*" +
          args.length +
          "\r\n" +
          args.map((s) => "$" + Buffer.byteLength(s) + "\r\n" + s + "\r\n").join(""),
      )
      .join(""),
  );
  assert.match(output, /errors: 0, replies: 3/);
  return {
    ...base,
    id: "inventory",
    ca,
    host: "127.0.0.1",
    servername: "localhost",
    port,
    tenants,
  };
}

export async function withDatabase(kind, work) {
  assert.ok(Object.hasOwn(images, kind));
  const endpoint = docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  assert.ok(
    endpoint.startsWith("unix:///") &&
      (!process.env.DOCKER_HOST || process.env.DOCKER_HOST === endpoint),
    "Use a local Docker Unix socket",
  );
  const parent = mkdtempSync(join(tmpdir(), "pqe-example-"));
  const directory = join(parent, "tls");
  mkdirSync(directory, { mode: 0o755 });
  let container;
  function start(name, port, flags, command, env) {
    container = docker(
      [
        "run",
        "--rm",
        "--detach",
        "--publish",
        "127.0.0.1::" + port,
        "--mount",
        "type=bind,source=" + directory + ",target=/tls,readonly",
        ...flags,
        images[name],
        ...command,
      ],
      undefined,
      env,
    );
    assert.match(container, /^[a-f0-9]{64}$/);
    const address = docker(["port", container, port + "/tcp"]);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    return { id: container, port: Number(address.split(":")[1]) };
  }
  try {
    writeFileSync(
      join(directory, "openssl.cnf"),
      "[req]\ndistinguished_name=dn\nx509_extensions=tls\nprompt=no\n[dn]\nCN=localhost\n[tls]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n",
    );
    exec("openssl", [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-days",
      "1",
      "-config",
      join(directory, "openssl.cnf"),
      "-keyout",
      join(directory, "server.key"),
      "-out",
      join(directory, "server.crt"),
    ]);
    // Only the disposable server needs this key. The host directory is private.
    chmodSync(join(directory, "server.key"), 0o444);
    const config = await { postgres, mysql, redis }[kind](
      start,
      readFileSync(join(directory, "server.crt"), "utf8"),
      directory,
    );
    await work(config);
  } finally {
    try {
      if (container && /^[a-f0-9]{64}$/.test(container)) {
        docker(["stop", container]);
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
}
