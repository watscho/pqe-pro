import assert from "node:assert/strict";
import test from "node:test";
import { createServer, createConnection, type Socket } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { join } from "node:path";
import { Client } from "pg";
import { z } from "zod";
import { PostgresCoordinationStore } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresProviderStore } from "../../src/provider/infrastructure/postgres-store.ts";
import {
  FencedPostgresPool,
  PostgresPoolOverloadedError,
} from "../../src/execution/infrastructure/postgres/fenced-pool.ts";
import { controlConfig } from "./config.ts";
import { guardProfile, connectionConfig } from "./profiles.mjs";

async function ownedRelay(port: number) {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    connections++;
    sockets.add(client);
    const remote = createConnection({ host: "127.0.0.1", port });
    sockets.add(remote);
    for (const [socket, peer] of [
      [client, remote],
      [remote, client],
    ] as const) {
      socket.on("error", () => peer.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
    client.pipe(remote);
    remote.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const cut = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  return {
    port: address.port,
    connections: () => connections,
    cut,
    async close() {
      cut();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

const backendsSchema = z.array(z.object({ pid: z.number().int(), started: z.string() }));

for (const [name, major] of [
  ["control", 17],
  ["pg18", 18],
] as const) {
  void test(`PG${major} TLS local checkout overload preserves and reuses healthy physical sessions`, async () => {
    const profile = await guardProfile(name);
    const application = "pqe.pool-admission." + randomUUID();
    const base = await connectionConfig(name, "pqe_pro_owner");
    const pool = new FencedPostgresPool({
      ...base,
      application_name: application,
      connectionTimeoutMillis: 250,
      statement_timeout: 250,
      query_timeout: 500,
      options: "-c default_transaction_read_only=on",
    });
    const observer = new Client({
      ...base,
      application_name: application + ".observer",
      connectionTimeoutMillis: 250,
      statement_timeout: 250,
      query_timeout: 500,
      options: "-c default_transaction_read_only=on",
    });
    const held = new Set<Awaited<ReturnType<FencedPostgresPool["connect"]>>>();

    try {
      await observer.connect();
      const first = await pool.connect();
      held.add(first);
      const second = await pool.connect();
      held.add(second);
      const identitySql =
        "SELECT pg_backend_pid() AS pid,backend_start::text AS started,current_setting('server_version_num')::int / 10000 AS major,(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls FROM pg_stat_activity WHERE pid=pg_backend_pid()";
      const identitySchema = z
        .array(
          z.strictObject({
            pid: z.number().int(),
            started: z.string(),
            major: z.literal(major),
            tls: z.literal(true),
          }),
        )
        .length(1);
      const identities = [];

      for (const client of [first, second]) {
        identities.push(...identitySchema.parse((await client.query(identitySql)).rows));
      }

      const startedAt = performance.now();
      await assert.rejects(
        pool.connect(),
        (error: unknown) => error instanceof PostgresPoolOverloadedError,
      );
      const checkoutMs = performance.now() - startedAt;

      assert.equal(pool.isUsable(), true);
      assert.equal(pool.snapshot().total, 2);
      assert.equal(pool.snapshot().queued, 0);
      assert.equal(pool.snapshot().configuredMaximumUnits, 4);

      for (const client of [first, second]) {
        held.delete(client);
        client.release();
      }

      const reused = await Promise.all([pool.connect(), pool.connect()]);

      for (const client of reused) {
        held.add(client);
      }

      assert.deepEqual(new Set(reused), new Set([first, second]));

      for (const client of reused) {
        const current = identitySchema.parse((await client.query(identitySql)).rows)[0];
        assert.ok(current);
        assert.ok(
          identities.some(
            (identity) => identity.pid === current.pid && identity.started === current.started,
          ),
        );
        held.delete(client);
        client.release();
      }

      await pool.close();
      // PostgreSQL removes a session from pg_stat_activity only when its process has exited, a few
      // milliseconds after the client-side close. Only an observed absence passes.
      let remaining = 2;
      const absenceDeadline = performance.now() + 750;
      while (remaining && performance.now() < absenceDeadline) {
        remaining = (
          await observer.query({
            text: "SELECT pid FROM pg_stat_activity WHERE datname=$1 AND application_name=$2",
            values: [profile.database, application],
          })
        ).rows.length;
        if (remaining) {
          await setTimeout(5);
        }
      }
      assert.equal(remaining, 0, "The independent observer must prove final source absence");

      const directory = process.env.PQE_EVIDENCE_DIR;

      if (directory) {
        await writeFile(
          join(directory, `pg${major}-local-checkout.json`),
          JSON.stringify(
            {
              serverId: profile.id,
              major,
              verifiedTls: true,
              checkoutMs,
              identities,
              reused: true,
              finalBackends: 0,
              businessCalls: 0,
              ledgerWrites: 0,
              configuredMaximumUnits: 4,
            },
            null,
            2,
          ) + "\n",
          { flag: "wx", mode: 0o600 },
        );
      }
    } finally {
      for (const client of held) {
        client.release(true);
      }

      const cleanup = await Promise.allSettled([pool.close(), observer.end()]);
      assert.ok(cleanup.every((result) => result.status === "fulfilled"));
    }
  });
}

void test("control and provider read faults permanently fence queued and future connections", async () => {
  const profile = await guardProfile("control");
  const base = await controlConfig(3);
  const providerRole = z
    .strictObject({
      serverId: z.literal(profile.id),
      role: z.literal("pqe_provider_writer_1"),
      password: z.string().regex(/^[a-f0-9]{48}$/u),
    })
    .parse(
      JSON.parse(await readFile(join(profile.directory, "pqe_provider_writer_1.json"), "utf8")),
    );
  const evidence: unknown[] = [];
  for (const kind of ["control", "provider"] as const) {
    // The relay can reach only the identity-verified owned control profile, preserving verified TLS end to end.
    const relay = await ownedRelay(profile.port);
    const blocker = new Client(await connectionConfig("control", "pqe_pro_owner"));
    const observer = new Client(await connectionConfig("control", "pqe_pro_owner"));
    const rejectsReceipt = {
      async verify() {
        return false;
      },
    };
    const control =
      kind === "control"
        ? new PostgresCoordinationStore({ ...base, port: relay.port }, rejectsReceipt, {
            async verify() {
              return false;
            },
            async verifyAll() {
              return false;
            },
          })
        : undefined;
    const provider =
      kind === "provider"
        ? new PostgresProviderStore(
            {
              host: base.host,
              port: relay.port,
              database: base.database,
              user: providerRole.role,
              password: providerRole.password,
              ca: base.ca,
              servername: base.servername,
              serverId: base.serverId,
              providerId: randomUUID(),
              owner: {
                generation: randomUUID(),
                runtimeId: "unclaimed-read-component",
                containerId: randomBytes(32).toString("hex"),
                artifactHash: randomBytes(32).toString("hex"),
              },
            },
            rejectsReceipt,
          )
        : undefined;
    const store = control ?? provider;
    assert.ok(store);
    const role = control ? base.user : providerRole.role;
    let blocked = false;
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await Promise.all([blocker.connect(), observer.connect()]);
      await store.verify();
      await blocker.query("BEGIN");
      blocked = true;
      await blocker.query(
        kind === "control"
          ? "LOCK TABLE pqe_control.generations IN ACCESS EXCLUSIVE MODE"
          : "LOCK TABLE pqe_meta.identity IN ACCESS EXCLUSIVE MODE",
      );
      const read = () => (control ? control.snapshot() : store.verify());
      pending = Promise.allSettled(Array.from({ length: 16 }, read));
      let identities: z.infer<typeof backendsSchema> = [];
      const deadline = performance.now() + 200;
      while (performance.now() < deadline) {
        identities = backendsSchema.parse(
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND state='active' AND wait_event_type='Lock' ORDER BY pid",
              values: [profile.database, role],
            })
          ).rows,
        );
        if (identities.length === 2) {
          break;
        }
        await setTimeout(2);
      }
      assert.equal(
        identities.length,
        2,
        "Both owned pool sessions must be blocked before the network cut",
      );
      assert.equal(relay.connections(), 2);
      relay.cut();
      const outcomes = await pending;
      assert.ok(outcomes.every((outcome) => outcome.status === "rejected"));
      const diagnostics = store.diagnostics();
      const firstFailure = diagnostics.pool.firstFailure;
      assert.ok(firstFailure, "The original owned transport fault must remain observable");
      assert.ok(["query", "client_transport", "idle_transport"].includes(firstFailure.stage));
      assert.equal(firstFailure.category, "connection");
      assert.equal(firstFailure.sqlState, null);
      assert.equal(diagnostics.ledger, "not_sampled");
      assert.equal(diagnostics.ready, false);
      assert.equal(control?.healthy ?? false, false);
      for (let attempt = 0; attempt < 16; attempt++) {
        await assert.rejects(store.verify(), /PERMANENTLY_FENCED/u);
      }
      const after = await Promise.allSettled(Array.from({ length: 16 }, read));
      assert.ok(after.every((outcome) => outcome.status === "rejected"));
      assert.equal(relay.connections(), 2, "A fenced store must perform no connection replacement");
      await blocker.query("ROLLBACK");
      blocked = false;
      let remaining = 2;
      const absenceDeadline = performance.now() + 1000;
      while (remaining && performance.now() < absenceDeadline) {
        remaining = (
          await observer.query({
            text: "SELECT pid FROM pg_stat_activity WHERE datname=$1 AND usename=$2",
            values: [profile.database, role],
          })
        ).rows.length;
        if (remaining) {
          await setTimeout(5);
        }
      }
      assert.equal(
        remaining,
        0,
        "An independent owner must confirm the original physical sessions are absent",
      );
      evidence.push({
        kind,
        role,
        verifiedTls: true,
        concurrentReads: 16,
        originalBackends: identities,
        queuedAndFutureRejected: true,
        totalConnections: relay.connections(),
        finalRoleBackends: remaining,
        mutationDispatched: false,
        firstFailure,
      });
    } finally {
      relay.cut();
      await pending;
      try {
        if (blocked) {
          await blocker.query("ROLLBACK");
        }
      } finally {
        const cleanup = await Promise.allSettled([
          store.close(),
          relay.close(),
          blocker.end(),
          observer.end(),
        ]);
        assert.ok(
          cleanup.every((result) => result.status === "fulfilled"),
          "Every owned fixture resource must close",
        );
      }
    }
  }
  const directory = process.env.PQE_EVIDENCE_DIR;
  if (directory) {
    await writeFile(join(directory, "read-faults.json"), JSON.stringify(evidence, null, 2) + "\n");
  }
});
