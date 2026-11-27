import assert from "node:assert/strict";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { TestContext } from "node:test";
import { z } from "zod";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";

interface StartupFacts {
  pid: number;
  backendStart: string;
  database: string;
  role: string;
  version: number;
  serverVersion: string;
  readonly: string;
  marker: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  qualified: boolean;
}

/** An unconnected, controlled session for startup ownership tests; never native PostgreSQL evidence. */
export function postgresStartupSession(
  t: TestContext,
  input: {
    readonly pid: number;
    readonly backendStart: string;
    readonly database: string;
    readonly role: string;
    readonly serverId: string;
    readonly major: 17 | 18;
    readonly serverVersion: string;
    readonly rlsRelations: readonly string[];
  },
) {
  const socket = new TLSSocket(new Socket());
  socket.authorized = true;
  const releases: (boolean | Error | undefined)[] = [];
  const queries: string[] = [];
  const facts: StartupFacts = {
    pid: input.pid,
    backendStart: input.backendStart,
    database: input.database,
    role: input.role,
    version: input.major * 10000,
    serverVersion: input.serverVersion,
    readonly: "on",
    marker: input.serverId,
    rolsuper: false,
    rolbypassrls: false,
    rolcreatedb: false,
    rolcreaterole: false,
    qualified: true,
  };
  const client = Object.assign(new BoundedPostgresClient(), {
    processID: input.pid,
    secretKey: 17,
    release(destroy?: boolean | Error) {
      releases.push(destroy);
    },
  });
  const originalSocket = client.connection.stream;
  Reflect.set(client.connection, "stream", socket);
  socket.on("error", (error) => client.emit("error", error));
  t.after(() => {
    socket.destroy();
    originalSocket.destroy();
  });

  let replyEffect: ((phase: "metadata" | "policy") => void | Promise<void>) | undefined;
  t.mock.method(client, "query", async (raw: unknown) => {
    const query =
      typeof raw === "string"
        ? { text: raw, values: undefined }
        : z.object({ text: z.string(), values: z.array(z.unknown()) }).parse(raw);
    queries.push(query.text);

    let rows: readonly Record<string, unknown>[];
    if (typeof raw === "string") {
      assert.ok(query.text.includes("pg_backend_pid()"));
      assert.ok(query.text.includes('AS "backendStart"'));
      await replyEffect?.("metadata");
      rows = [Object.fromEntries(Object.entries(facts).filter(([key]) => key !== "qualified"))];
    } else {
      assert.ok(query.text.includes("AS qualified"));
      assert.deepEqual(query.values, [[...input.rlsRelations]]);
      await replyEffect?.("policy");
      rows = [{ qualified: facts.qualified }];
    }

    return { command: "SELECT", rowCount: rows.length, oid: 0, fields: [], rows };
  });

  return {
    client,
    socket,
    releases,
    queries,
    facts,
    beforeReply(effect: (phase: "metadata" | "policy") => void | Promise<void>) {
      replyEffect = effect;
    },
  };
}
