import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import {
  PostgresCoordinationStore,
  commandHash,
} from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { controlOperationV8Queries } from "../src/execution/infrastructure/coordination/operation-functions.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const token = { owner: "33333333-3333-4333-8333-333333333333", epoch: "1" };
const commandId = "44444444-4444-4444-8444-444444444444";
const receipt = { generation, operationId: "request:root", sourceId: "data" };
const identity = {
  generation,
  serverId,
  database: "owned_source",
  role: "owned_reader",
  pid: 101,
  backendStart: "2026-10-27 00:00:00+00",
};
const querySchema = z.object({ name: z.string(), text: z.string(), values: z.array(z.unknown()) });

async function fixture(t: TestContext) {
  const calls: string[] = [];
  const mutations: z.infer<typeof querySchema>[] = [];
  let replay = false;
  let releases = 0;
  const client = Object.assign(new BoundedPostgresClient(), {
    release() {
      releases++;
    },
  });
  const result = (rows: readonly Record<string, unknown>[]) => ({
    rows,
    command: "SELECT",
    rowCount: rows.length,
    fields: [],
    oid: 0,
  });
  t.mock.method(Pool.prototype, "connect", async () => client);
  t.mock.method(client, "query", (input: unknown) => {
    if (typeof input === "string") {
      calls.push(input);
      if (input.startsWith("SELECT current_database()")) {
        return Promise.resolve(
          result([
            {
              database: "owned_control",
              role: "owned_writer",
              version: 170000,
              marker: serverId,
              rolconnlimit: 2,
              isolation: "read committed",
              fsync: "on",
              fullPageWrites: "on",
              synchronousCommit: "on",
              rolsuper: false,
              rolbypassrls: false,
              rolcreatedb: false,
              rolcreaterole: false,
            },
          ]),
        );
      }
      return Promise.resolve(result([]));
    }
    const query = querySchema.parse(input);
    if (
      query.name === "pqe_control_operations_v8_attestation" ||
      query.name === "pqe_control_outcome_lookup_v2_attestation" ||
      query.name === "pqe_control_registered_session_borrow_v2_attestation"
    ) {
      return Promise.resolve(result([{ qualified: true }]));
    }
    assert.equal(query.name, controlOperationV8Queries.settle.name);
    assert.equal(query.text, controlOperationV8Queries.settle.text);
    assert.equal(query.values.length, 13);
    calls.push(query.name);
    mutations.push(query);
    const outcome: unknown = JSON.parse(z.string().parse(query.values[8]));
    return Promise.resolve(
      result([
        {
          error: null,
          replayed: replay,
          outcome,
          changed_count: replay ? 0 : 1,
          outcome_count: replay ? 0 : 1,
        },
      ]),
    );
  });
  const store = new PostgresCoordinationStore(
    {
      host: "127.0.0.1",
      port: 1,
      database: "owned_control",
      user: "owned_writer",
      password: "unused",
      ca: "unused".repeat(16),
      servername: "localhost",
      serverId,
      leaseMs: 5000,
      maxGenerations: 4,
      maxActiveGenerations: 3,
      maxOperationsPerSource: 6,
    },
    { verify: async () => false },
    { healthy: true, verify: async () => false, verifyAll: async () => false },
  );
  t.after(async () => {
    await store.close();
    client.connection.stream.destroy();
  });
  await store.verify();
  calls.length = 0;
  releases = 0;
  return {
    store,
    calls,
    mutations,
    releases: () => releases,
    replay() {
      replay = true;
    },
  };
}

void test("settlement binds known physical identity and its resource hash in one canonical function query", async (t) => {
  const value = await fixture(t);
  const report = { state: "debt" as const, unknownRemoteOutcomes: 0, resourceIdentity: identity };
  await value.store.settle(token, commandId, receipt, report);
  assert.deepEqual(value.calls, [controlOperationV8Queries.settle.name]);
  assert.equal(value.releases(), 1);
  const mutation = value.mutations[0];
  assert.ok(mutation);
  assert.deepEqual(mutation.values, [
    token.owner,
    token.epoch,
    generation,
    commandId,
    commandHash("settle", { receipt, report }),
    null,
    receipt.operationId,
    receipt.sourceId,
    JSON.stringify({ committed: true }),
    "debt",
    0,
    JSON.stringify(identity),
    commandHash("resource", identity),
  ]);
  assert.equal(mutation.text, controlOperationV8Queries.settle.text);
  assert.equal(mutation.text.includes(identity.backendStart), false);
  // Parameter binding is unit proof; function atomicity belongs to native qualification.
});

void test("identity-free settlement keeps its original command body hash and null identity fields", async (t) => {
  const value = await fixture(t);
  const report = { state: "settled" as const, unknownRemoteOutcomes: 0 };
  await value.store.settle(token, commandId, receipt, report);
  const mutation = value.mutations[0];
  assert.ok(mutation);
  assert.deepEqual(mutation.values, [
    token.owner,
    token.epoch,
    generation,
    commandId,
    commandHash("settle", { receipt, report }),
    null,
    receipt.operationId,
    receipt.sourceId,
    JSON.stringify({ committed: true }),
    "settled",
    0,
    null,
    null,
  ]);
});

void test("authenticated settlement retains one mutation RPC and stable prepared text for absent, known and replayed identities", async (t) => {
  const value = await fixture(t);
  const credential = "a".repeat(64);
  const report = {
    state: "settled" as const,
    unknownRemoteOutcomes: 0,
    resourceIdentity: identity,
  };
  await value.store.settle(token, "55555555-5555-4555-8555-555555555555", receipt, {
    state: "settled",
    unknownRemoteOutcomes: 0,
  });
  const command = { kind: "settle" as const, commandId, body: { receipt, report } };
  await value.store.dispatchAuthenticatedOperation(token, command, credential);
  value.replay();
  await value.store.dispatchAuthenticatedOperation(token, command, credential);
  assert.equal(value.mutations.length, 3);
  assert.equal(new Set(value.mutations.map((mutation) => mutation.name)).size, 1);
  assert.equal(new Set(value.mutations.map((mutation) => mutation.text)).size, 1);
  assert.equal(value.calls.length, 3);
  assert.equal(
    value.mutations[1]?.values[5],
    createHash("sha256").update(credential).digest("hex"),
  );
  assert.equal(value.mutations[2]?.values[4], commandHash("settle", command.body));
});

void test("a known identity exceeding 4096 bytes is rejected before any store checkout or mutation", async (t) => {
  const value = await fixture(t);
  const oversized = {
    ...identity,
    ...Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`detail${index}`, "x".repeat(240)]),
    ),
  };
  await assert.rejects(
    value.store.settle(token, commandId, receipt, {
      state: "debt",
      unknownRemoteOutcomes: 0,
      resourceIdentity: oversized,
    }),
    /RESOURCE_IDENTITY_LIMIT/u,
  );
  assert.deepEqual(value.calls, []);
  assert.deepEqual(value.mutations, []);
  assert.equal(value.releases(), 0);
});
