import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createConnection } from "mysql2/promise";
import { z } from "zod";
import { MysqlSource } from "@pqe-pro/source-mysql";
import { SourceFacades } from "@pqe-pro/core/internal/execution/application/source-facade";
import {
  callContext,
  TaskFailure,
} from "@pqe-pro/core/internal/execution/application/task-boundary";
import { systemClock } from "@pqe-pro/node";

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

test("MySQL observes cancellation and isolates two tenant readers without administrative privileges", async (t) => {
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
    const [[server]] = await admin.query("SELECT VERSION() AS version, @@server_uuid AS uuid");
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

    await admin.query("GRANT SELECT ON performance_schema.processlist TO 'pqe_reader_b'@'%'");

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

    const item = z.strictObject({ id: z.number().int() });
    const payload = z.strictObject({ payload: z.string() });
    const variant = (id, text, row, options = {}) => ({
      id,
      text,
      row,
      parameters: z.tuple([]),
      maxRows: 2,
      maxBytes: 1024,
      ...options,
    });
    const variants = [
      variant("items", "SELECT id FROM items WHERE id >= ?", item, {
        parameters: z.tuple([z.number().int()]),
      }),
      variant("foreign", "SELECT id FROM pqe_b.items", item),
      variant("hold", "SELECT SLEEP(30) AS id", item),
      variant(
        "rows",
        "SELECT id FROM items UNION ALL SELECT id FROM items UNION ALL SELECT id FROM items",
        item,
      ),
      variant(
        "bytes",
        "SELECT CAST(REPEAT('a', 2048) AS CHAR CHARACTER SET utf8mb4) AS payload",
        payload,
      ),
      variant(
        "packet",
        "SELECT CAST(REPEAT('a', 1048576) AS CHAR CHARACTER SET utf8mb4) AS payload",
        payload,
      ),
      variant("write", "SELECT 1 AS id INTO @pqe_test", item),
      variant("invalid", "SELECT 'not-a-number' AS id", item),
      variant("column", "SELECT prise AS id FROM items WHERE id = ?", item, {
        parameters: z.tuple([z.string()]),
      }),
      variant("table", "SELECT id FROM itemz", item),
      variant("syntax", "SELECT id FORM items", item),
      variant("ambiguous", "SELECT id FROM items a JOIN items b ON a.id = b.id", item),
    ];
    const sourceConfig = {
      id: "mysql",
      serverId: server.uuid,
      host: serverName,
      port,
      ca,
      capacity: 1,
      rootReserve: 0,
      maxQueuedTasks: 0,
      maxDurationMs: 1500,
      cleanupMs: 1000,
      tenants: [
        { tenantId: "tenant-a", user: "pqe_reader_a", password: readerA, database: "pqe_a" },
        { tenantId: "tenant-b", user: "pqe_reader_b", password: readerB, database: "pqe_b" },
      ],
    };
    let sequence = 0;
    function sourceCall(source, variantId, tenantId = "tenant-a", parameters = [], registration) {
      const requestId = `native-mysql-${++sequence}`;
      const controller = new AbortController();
      const receipts = [];
      const acquired = [];
      const observations = [];
      const facades = new SourceFacades([source], systemClock, {
        healthy: () => true,
        async begin(context, sourceId, intent) {
          assert.deepEqual(intent, { serverId: server.uuid });
          return { operationId: context.operationId, sourceId, generation: "native-mysql" };
        },
        async acquired(_receipt, identity) {
          acquired.push(identity);
          await registration;
        },
        async settle(_receipt, report) {
          receipts.push(report);
        },
      });
      const context = facades.context(
        callContext({
          clock: systemClock,
          signal: controller.signal,
          tenantId,
          kind: "root",
          requestId,
          operationId: requestId,
          deadlineAtMs: systemClock.now() + 5000,
        }),
        { tenantId, principalId: "reader", authScopeVersion: "v1", context: null },
        null,
        [source.id],
        1,
        ({ settlement }) => observations.push(settlement),
      );
      const result = context.call(
        source.id,
        { variant: variantId, parameters },
        z.array(z.unknown()),
      );
      void result.catch(() => {});
      return { result, controller, receipts, acquired, observations, facades };
    }

    await t.test(
      "an unverified startup session never dispatches business SQL or releases capacity",
      async () => {
        const unexpected = new MysqlSource({ ...sourceConfig, serverId: randomUUID() }, variants);
        const acquired = [];
        const operation = unexpected.start(
          { variant: "items", parameters: [1] },
          {
            ...callContext({
              clock: systemClock,
              signal: new AbortController().signal,
              tenantId: "tenant-a",
              kind: "root",
              requestId: "mysql-wrong-server",
              operationId: "mysql-wrong-server",
              deadlineAtMs: systemClock.now() + 5000,
            }),
            async acquired(identity) {
              acquired.push(identity);
            },
          },
        );
        await assert.rejects(operation.result, (error) => {
          assert.equal(error.code, "UPSTREAM_ERROR");
          assert.equal(error.cause?.message, "MYSQL_SERVER_ID_DIFFERS");
          return true;
        });
        assert.deepEqual(await operation.settled, { state: "debt", unknownRemoteOutcomes: 0 });
        assert.deepEqual(acquired, []);
        assert.deepEqual(unexpected.snapshot(), { active: 1, debt: 1 });
      },
    );

    const source = new MysqlSource(sourceConfig, variants);
    await t.test(
      "registered source binds parameters and selects the authenticated tenant database",
      async () => {
        for (const [tenant, expected] of [
          ["tenant-a", 1],
          ["tenant-b", 2],
        ]) {
          const call = sourceCall(source, "items", tenant, [1]);
          assert.deepEqual(await call.result, [{ id: expected }]);
          assert.equal(call.receipts[0]?.state, "settled");
          assert.deepEqual(call.receipts[0]?.resourceIdentity, call.acquired[0]);
          assert.deepEqual(source.snapshot(), { active: 0, debt: 0 });
        }
        const unknown = sourceCall(source, "items", "unknown-tenant", [1]);
        await assert.rejects(unknown.result, { code: "INVALID_RESULT" });
        assert.equal((await unknown.observations[0]).state, "settled");
        assert.deepEqual(unknown.acquired, []);

        const foreign = sourceCall(source, "foreign");
        await assert.rejects(foreign.result, { code: "UPSTREAM_ERROR" });
        assert.equal((await foreign.observations[0]).state, "settled");
      },
    );
    await t.test(
      "row count, decoded bytes and incoming wire bytes fail without partial publication",
      async () => {
        for (const [variantId, code] of [
          ["rows", "RESPONSE_LIMIT"],
          ["bytes", "RESPONSE_LIMIT"],
          ["packet", "RESPONSE_LIMIT"],
          ["invalid", "INVALID_RESULT"],
          ["write", "INVALID_RESULT"],
        ]) {
          const call = sourceCall(source, variantId);
          await assert.rejects(call.result, { code }, variantId);
          if (variantId === "invalid") {
            // The reason is the host's row schema, never the driver's message.
            await assert.rejects(call.result, (error) => error.cause?.name === "ZodError");
          }
          const report = await call.observations[0];
          assert.equal(report.state, "settled");
          assert.equal(await matchingProcesses(observer, report.resourceIdentity.connectionId), 0);
          assert.deepEqual(source.snapshot(), { active: 0, debt: 0 });
        }
        assert.deepEqual(await sourceCall(source, "items", "tenant-a", [1]).result, [{ id: 1 }]);
      },
    );
    await t.test("a wrong statement or account has a reason without any value", async () => {
      for (const [variantId, parameters, reason] of [
        ["column", ["private"], /^ER_BAD_FIELD_ERROR: Unknown column 'prise' in 'field list'$/u],
        ["table", [], /^ER_NO_SUCH_TABLE: Table 'pqe_a\.itemz' doesn't exist$/u],
        ["syntax", [], /^ER_PARSE_ERROR: You have an error in your SQL syntax/u],
        ["ambiguous", [], /^ER_NON_UNIQ_ERROR: Column 'id'/u],
        ["foreign", [], /^ER_TABLEACCESS_DENIED_ERROR$/u],
      ]) {
        const call = sourceCall(source, variantId, "tenant-a", parameters);
        await assert.rejects(call.result, (error) => {
          assert.deepEqual([error.code, error.category], ["UPSTREAM_ERROR", "rejected"], variantId);
          assert.match(error.cause.message, reason);
          assert.doesNotMatch(error.cause.message, /private/u);
          return true;
        });
        assert.equal((await call.observations[0]).state, "settled");
      }
      const [tenant] = sourceConfig.tenants;
      const stranger = new MysqlSource(
        { ...sourceConfig, tenants: [{ ...tenant, password: password() }] },
        variants,
      );
      await assert.rejects(sourceCall(stranger, "items", "tenant-a", [1]).result, (error) => {
        assert.equal(error.cause?.message, "ER_ACCESS_DENIED_ERROR");
        return true;
      });
      // A service at its limit is an outage, although MySQL files it under the same SQLSTATE class.
      await admin.query("ALTER USER 'pqe_reader_b'@'%' WITH MAX_USER_CONNECTIONS 1");
      try {
        const crowded = new MysqlSource(sourceConfig, variants);
        await assert.rejects(sourceCall(crowded, "items", "tenant-b", [1]).result, (error) => {
          assert.deepEqual([error.code, error.category], ["UPSTREAM_ERROR", "server"]);
          assert.equal(error.cause, undefined);
          return true;
        });
      } finally {
        await admin.query("ALTER USER 'pqe_reader_b'@'%' WITH MAX_USER_CONNECTIONS 0");
      }
    });
    await t.test("the defaults and the scarce profile read from a real server", async () => {
      const { id, serverId, host, port, ca, tenants } = sourceConfig;
      const needed = { id, serverId, host, port, ca, tenants };
      for (const profile of ["standard", "scarce"]) {
        const configured = new MysqlSource({ ...needed, profile }, variants);
        assert.deepEqual(await sourceCall(configured, "items", "tenant-b", [1]).result, [
          { id: 2 },
        ]);
      }
    });
    for (const outcome of ["accepted", "refused"]) {
      await t.test(
        `cancelled MySQL waits for a late ${outcome} acquisition before settlement`,
        async () => {
          const gate = Promise.withResolvers();
          const call = sourceCall(source, "hold", "tenant-a", [], gate.promise);
          try {
            const { connectionId: held } = await observeUntil(
              () => call.acquired[0],
              "The source did not register its worker session",
              1_000,
            );
            assert.equal(await matchingProcesses(observer, held), 1);
            call.controller.abort(new TaskFailure("CANCELLED"));
            await assert.rejects(call.result, { code: "CANCELLED" });
            await observeUntil(
              async () => (await matchingProcesses(observer, held)) === 0,
              "Cancellation waited for registration before stopping the worker",
              1_000,
            );
            assert.deepEqual(source.snapshot(), { active: 1, debt: 0 });
            assert.equal(call.facades.snapshot()[0].active, 1);
            assert.deepEqual(call.receipts, []);
            if (outcome === "accepted") {
              gate.resolve();
            } else {
              gate.reject(new Error("REGISTRATION_REFUSED"));
            }
            const report = await call.observations[0];
            assert.equal(report.state, "settled");
            assert.deepEqual(report.resourceIdentity, call.acquired[0]);
            assert.deepEqual(call.receipts, [report]);
            assert.deepEqual(source.snapshot(), { active: 0, debt: 0 });
            assert.equal(call.facades.snapshot()[0].active, 0);
          } finally {
            gate.resolve();
            call.controller.abort(new TaskFailure("CANCELLED"));
            await Promise.allSettled(call.observations);
          }
        },
      );
    }
    await t.test(
      "SourceFacades holds capacity until an independently observed running session is gone",
      async () => {
        const call = sourceCall(source, "hold");
        const { connectionId: held } = await observeUntil(
          () => call.acquired[0],
          "The source did not register its worker session",
          1_000,
        );
        try {
          await observeUntil(
            () => matchingProcesses(observer, held, true),
            "The worker did not enter the held query",
            1_000,
          );
          call.controller.abort(new TaskFailure("CANCELLED"));
          await assert.rejects(call.result, { code: "CANCELLED" });
          assert.notEqual(call.facades.snapshot()[0].active, 0);
          assert.equal((await call.observations[0]).state, "settled");
          assert.equal(await matchingProcesses(observer, held), 0);
          assert.equal(call.facades.snapshot()[0].active, 0);
          assert.deepEqual(source.snapshot(), { active: 0, debt: 0 });
          assert.deepEqual(await sourceCall(source, "items", "tenant-b", [1]).result, [{ id: 2 }]);
        } finally {
          call.controller.abort(new TaskFailure("CANCELLED"));
          if (await matchingProcesses(observer, held)) {
            assert.match(held, /^[1-9][0-9]{0,19}$/u);
            await admin.query(`KILL CONNECTION ${held}`);
          }
        }
      },
    );
    await t.test("source deadline cancels a query already running on MySQL", async () => {
      const call = sourceCall(source, "hold");
      const { connectionId: held } = await observeUntil(
        () => call.acquired[0],
        "The source did not register its worker session",
        1_000,
      );
      try {
        await observeUntil(
          () => matchingProcesses(observer, held, true),
          "The worker did not enter the held query before the deadline",
          1_000,
        );
        await assert.rejects(call.result, { code: "UPSTREAM_TIMEOUT" });
        assert.equal((await call.observations[0]).state, "settled");
        assert.equal(await matchingProcesses(observer, held), 0);
        assert.deepEqual(source.snapshot(), { active: 0, debt: 0 });
      } finally {
        call.controller.abort(new TaskFailure("CANCELLED"));
        if (await matchingProcesses(observer, held)) {
          assert.match(held, /^[1-9][0-9]{0,19}$/u);
          await admin.query(`KILL CONNECTION ${held}`);
        }
      }
    });
    await t.test(
      "loss of the verified control session keeps the source and authority lease in debt",
      async () => {
        const readerIds = async () =>
          (
            await admin.query(
              "SELECT CAST(ID AS CHAR) AS id FROM performance_schema.processlist WHERE USER = 'pqe_reader_a'",
            )
          )[0].map((row) => row.id);
        const existing = new Set(await readerIds());
        const call = sourceCall(source, "hold");
        const { connectionId: held } = await observeUntil(
          () => call.acquired[0],
          "The source did not register its worker session",
          1_000,
        );
        try {
          await observeUntil(
            () => matchingProcesses(observer, held, true),
            "The worker did not enter the held query",
            1_000,
          );
          const [control, ...unexpected] = (await readerIds()).filter(
            (candidate) => candidate !== held && !existing.has(candidate),
          );
          assert.match(control, /^[1-9][0-9]{0,19}$/u);
          assert.deepEqual(unexpected, []);
          await admin.query(`KILL CONNECTION ${control}`);
          await observeUntil(
            async () => (await matchingProcesses(observer, control)) === 0,
            "The test did not remove the independent control session",
            1_000,
          );
          call.controller.abort(new TaskFailure("CANCELLED"));
          await assert.rejects(call.result, { code: "CANCELLED" });
          assert.equal((await call.observations[0]).state, "debt");
          assert.equal(call.receipts[0]?.state, "debt");
          assert.equal(call.facades.snapshot()[0].active, 1);
          assert.equal(call.facades.healthy, false);
          assert.deepEqual(source.snapshot(), { active: 1, debt: 1 });
        } finally {
          call.controller.abort(new TaskFailure("CANCELLED"));
          if (await matchingProcesses(observer, held)) {
            assert.match(held, /^[1-9][0-9]{0,19}$/u);
            await admin.query(`KILL CONNECTION ${held}`);
          }
        }
      },
    );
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
