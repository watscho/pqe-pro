import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createConnection } from "mysql2/promise";

const execute = promisify(execFile);
const image =
  "docker.io/library/mysql:8.4.13.1@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5";
const docker = (args, options) =>
  execute("docker", ["--host", "unix:///var/run/docker.sock", ...args], options);

async function observeUntil(probe, message, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await probe();
    if (value) {
      return value;
    }
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail(message);
}

async function connectionId(connection) {
  const [[row]] = await connection.query("SELECT CAST(CONNECTION_ID() AS CHAR) AS id");
  assert.match(row.id, /^[1-9][0-9]{0,19}$/u);
  return row.id;
}

async function matchingProcesses(observer, id, running = false) {
  const [rows] = await observer.execute(
    "SELECT ID FROM performance_schema.processlist WHERE ID = ? " +
      (running ? "AND COMMAND IN ('Query', 'Execute')" : ""),
    [id],
  );
  return rows.length;
}

test("MySQL observes cancellation and isolates two tenant readers without administrative privileges", async () => {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use the disposable hosted CI runner");
  assert.equal(process.env.PQE_MYSQL_COMPONENT_TEST, "1", "Explicit MySQL test opt-in required");
  const directory = await mkdtemp(join(tmpdir(), "pqe-mysql-component-"));
  const tls = join(directory, "tls");
  // Give mysql2 a DNS name for its TLS identity check. Docker still binds IPv4 loopback.
  const serverName = "localhost";
  const password = () => randomBytes(24).toString("hex");
  const rootPassword = password();
  const readerA = password();
  const readerB = password();
  const connections = [];
  let container;
  try {
    await mkdir(tls);
    await execute("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${serverName}`,
      "-addext",
      `subjectAltName=DNS:${serverName}`,
      "-out",
      join(tls, "server.pem"),
      "-keyout",
      join(tls, "server-key.pem"),
    ]);
    // The enclosing mkdtemp directory stays private on the host.
    await chmod(join(tls, "server-key.pem"), 0o444);
    const ca = await readFile(join(tls, "server.pem"), "utf8");
    const launched = await docker(
      [
        "run",
        "--detach",
        "--rm",
        "--publish",
        "127.0.0.1::3306",
        "--env",
        "MYSQL_ROOT_PASSWORD",
        "--env",
        "MYSQL_ROOT_HOST=%",
        "--mount",
        `type=bind,source=${tls},target=/pqe-tls,readonly`,
        image,
        "--ssl-ca=/pqe-tls/server.pem",
        "--ssl-cert=/pqe-tls/server.pem",
        "--ssl-key=/pqe-tls/server-key.pem",
        "--require_secure_transport=ON",
      ],
      { env: { ...process.env, MYSQL_ROOT_PASSWORD: rootPassword } },
    );
    container = launched.stdout.trim();
    assert.match(container, /^[0-9a-f]{64}$/u);
    const result = await docker(["port", container, "3306/tcp"]);
    const port = Number(/^127\.0\.0\.1:([0-9]+)$/u.exec(result.stdout.trim())?.[1]);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);

    const connect = async (user, secret) => {
      const connection = await createConnection({
        host: serverName,
        port,
        user,
        password: secret,
        ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
        connectTimeout: 1000,
        multipleStatements: false,
      });
      connections.push(connection);
      return connection;
    };
    const admin = await observeUntil(
      async () => {
        try {
          return await connect("root", rootPassword);
        } catch (error) {
          if (
            !["ECONNREFUSED", "ECONNRESET", "PROTOCOL_CONNECTION_LOST", "ETIMEDOUT"].includes(
              error.code,
            )
          ) {
            throw error;
          }
          return undefined;
        }
      },
      "Disposable MySQL did not start",
      120_000,
    );
    const [[server]] = await admin.query("SELECT VERSION() AS version");
    // The 8.4.13.1 container update retains the server's 8.4.13 SQL version string.
    assert.equal(server.version, "8.4.13");
    await admin.query("CREATE DATABASE pqe_a");
    await admin.query("CREATE DATABASE pqe_b");
    await admin.query("CREATE TABLE pqe_a.items (id INT PRIMARY KEY)");
    await admin.query("CREATE TABLE pqe_b.items (id INT PRIMARY KEY)");
    await admin.query("INSERT INTO pqe_a.items VALUES (1)");
    await admin.query("INSERT INTO pqe_b.items VALUES (2)");
    await admin.query("CREATE USER 'pqe_reader_a'@'%' IDENTIFIED BY ? REQUIRE SSL", [readerA]);
    await admin.query("CREATE USER 'pqe_reader_b'@'%' IDENTIFIED BY ? REQUIRE SSL", [readerB]);
    await admin.query("GRANT SELECT ON pqe_a.* TO 'pqe_reader_a'@'%'");
    await admin.query("GRANT SELECT ON pqe_b.* TO 'pqe_reader_b'@'%'");
    await admin.query("GRANT SELECT ON performance_schema.processlist TO 'pqe_reader_a'@'%'");

    const worker = await connect("pqe_reader_a", readerA);
    const canceller = await connect("pqe_reader_a", readerA);
    const observer = await connect("pqe_reader_a", readerA);
    const other = await connect("pqe_reader_b", readerB);
    const [[cipher]] = await worker.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    assert.ok(cipher.Value, "The source session uses TLS");
    const [[ownRow]] = await worker.execute("SELECT id FROM pqe_a.items");
    const [[otherRow]] = await other.execute("SELECT id FROM pqe_b.items");
    assert.equal(ownRow.id, 1);
    assert.equal(otherRow.id, 2);
    await assert.rejects(worker.execute("SELECT id FROM pqe_b.items"), {
      code: "ER_TABLEACCESS_DENIED_ERROR",
    });
    assert.equal(await matchingProcesses(observer, await connectionId(other)), 0);
    await assert.rejects(worker.execute("INSERT INTO pqe_a.items VALUES (3)"), {
      code: "ER_TABLEACCESS_DENIED_ERROR",
    });

    const id = await connectionId(worker);
    const observerId = await connectionId(observer);
    assert.notEqual(id, observerId);
    assert.notEqual(id, await connectionId(canceller));
    assert.equal(
      await matchingProcesses(observer, id),
      1,
      "Observer sees the exact source session",
    );
    await worker.query("START TRANSACTION READ ONLY");
    const query = worker.execute("SELECT SLEEP(?) AS held", [30]).then(
      () => "completed",
      () => "interrupted",
    );
    await observeUntil(
      () => matchingProcesses(observer, id, true),
      "Observer never saw the running SELECT",
      5_000,
    );
    await canceller.query(`KILL CONNECTION ${id}`);
    await observeUntil(
      async () => (await matchingProcesses(observer, id)) === 0,
      "The killed source session remained visible",
      5_000,
    );
    assert.equal(await connectionId(observer), observerId, "The observer did not reconnect");
    assert.equal(await query, "interrupted", "Cancellation stopped the held query");
    const [[unaffected]] = await other.execute("SELECT id FROM pqe_b.items");
    assert.equal(unaffected.id, 2, "The other tenant's session remains usable");
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      throw error;
    }
    // Driver errors can contain the SQL text. Report only the bounded error code.
    const code =
      typeof error.code === "string" && /^[A-Z0-9_]{1,50}$/u.test(error.code)
        ? error.code
        : "MYSQL_COMPONENT_FAILED";
    const tlsReason =
      code === "HANDSHAKE_SSL_ERROR" && typeof error.message === "string"
        ? /Hostname\/IP does not match/u.test(error.message)
          ? " (certificate identity mismatch)"
          : /self.signed|unable to verify/u.test(error.message)
            ? " (certificate trust failure)"
            : ""
        : "";
    assert.fail(`MySQL component failed: ${code}${tlsReason}`);
  } finally {
    for (const connection of connections) {
      connection.destroy();
    }
    try {
      if (container && /^[0-9a-f]{64}$/u.test(container)) {
        await docker(["rm", "--force", container]);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
