import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import {
  controlCommandSchema,
  resourceIdentitySchema,
  settlementSchema,
} from "../src/execution/domain/control-contracts.ts";
import type { AuthenticatedOperationCommand } from "../src/execution/application/coordination-service.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import type {
  AuthorityToken,
  SettlementProbe,
} from "../src/execution/application/distributed-ports.ts";
import { PostgresCoordinationStore } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { controlOperationV8Queries } from "../src/execution/infrastructure/coordination/operation-functions.ts";
import { SourceSettlementProbe } from "../src/execution/infrastructure/coordination/source-settlement.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { ManualClock } from "./helpers.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const foreignProviderId = "33333333-3333-4333-8333-333333333333";
const token: AuthorityToken = { owner: "44444444-4444-4444-8444-444444444444", epoch: "1" };
const credential = "a".repeat(64);
const receipt = { generation, operationId: "identity-discriminator:root", sourceId: "data" };
const postgresIdentity = {
  serverId,
  database: "owned_source",
  role: "owned_reader",
  pid: 101,
  backendStart: "2026-10-27 00:00:00+00",
  generation,
};
const remoteIdentity = {
  providerId: foreignProviderId,
  operationId: "b".repeat(64),
  generation,
  capacityScope: "local_and_remote",
};
const localIdentity = { operationId: "c".repeat(64), generation, capacityScope: "local_io" };
const mixedIdentity = { ...postgresIdentity, providerId: foreignProviderId };

function commandsForIdentity(
  identity: Readonly<Record<string, string | number>>,
): readonly AuthenticatedOperationCommand[] {
  return [
    { kind: "begin", commandId: randomUUID(), body: { ...receipt, intent: identity } },
    { kind: "acquired", commandId: randomUUID(), body: { receipt, identity } },
    {
      kind: "settle",
      commandId: randomUUID(),
      body: {
        receipt,
        report: { state: "settled", unknownRemoteOutcomes: 0, resourceIdentity: identity },
      },
    },
  ];
}

async function dispatchOwned(
  store: PostgresCoordinationStore,
  command: AuthenticatedOperationCommand,
): Promise<unknown> {
  switch (command.kind) {
    case "begin":
      return await store.begin(token, command.commandId, command.body);
    case "acquired":
      await store.acquired(token, command.commandId, command.body.receipt, command.body.identity);
      return;
    case "settle":
      await store.settle(token, command.commandId, command.body.receipt, command.body.report);
      return;
  }
}

const querySchema = z.object({ name: z.string(), text: z.string(), values: z.array(z.unknown()) });
async function storeFixture(t: TestContext) {
  let checkouts = 0;
  const preparedNames: string[] = [];
  const client = Object.assign(new BoundedPostgresClient(), {
    release() {
      /* The unconnected driver double owns no pool or database session. */
    },
  });
  const result = (rows: readonly Record<string, unknown>[]) => ({
    rows,
    command: "SELECT",
    rowCount: rows.length,
    fields: [],
    oid: 0,
  });
  t.mock.method(Pool.prototype, "connect", async () => {
    checkouts++;
    return client;
  });
  t.mock.method(client, "query", (input: unknown) => {
    if (typeof input === "string") {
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
    const kind = (["begin", "acquired", "settle"] as const).find(
      (value) => controlOperationV8Queries[value].name === query.name,
    );
    assert.ok(kind);
    assert.equal(query.text, controlOperationV8Queries[kind].text);
    assert.equal(query.values.length, kind === "settle" ? 13 : 11);
    preparedNames.push(query.name);
    const outcome: unknown = JSON.parse(z.string().parse(query.values[8]));
    return Promise.resolve(
      result([{ error: null, replayed: false, outcome, changed_count: 1, outcome_count: 1 }]),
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
  checkouts = 0;
  return { store, preparedNames, checkouts: () => checkouts };
}

void test("resource identity rejects both physical source keys by presence while preserving single-source and generic identities", () => {
  for (const identity of [
    postgresIdentity,
    remoteIdentity,
    localIdentity,
    {},
    { opaqueHandle: "owned-resource", sequence: 1 },
  ]) {
    assert.deepEqual(resourceIdentitySchema.parse(identity), identity);
    for (const command of commandsForIdentity(identity)) {
      assert.deepEqual(controlCommandSchema.parse(command), command);
    }
  }
  for (const identity of [
    mixedIdentity,
    { serverId, providerId: 7 },
    { serverId: 7, providerId: foreignProviderId },
  ]) {
    assert.equal(resourceIdentitySchema.safeParse(identity).success, false);
    for (const command of commandsForIdentity(identity)) {
      assert.equal(controlCommandSchema.safeParse(command).success, false);
    }
  }
  assert.equal(resourceIdentitySchema.safeParse({ handle: "x".repeat(257) }).success, false);
  assert.equal(resourceIdentitySchema.safeParse({ ["x".repeat(65)]: "handle" }).success, false);
  assert.equal(resourceIdentitySchema.safeParse({ handle: 1.5 }).success, false);
  assert.deepEqual(
    settlementSchema
      .extend({})
      .parse({ state: "debt", unknownRemoteOutcomes: 0, resourceIdentity: localIdentity }),
    { state: "debt", unknownRemoteOutcomes: 0, resourceIdentity: localIdentity },
  );
});

for (const command of commandsForIdentity(mixedIdentity)) {
  void test(`the actual store rejects mixed ${command.kind} identity before any owner or authenticated checkout`, async (t) => {
    const fixture = await storeFixture(t);
    await assert.rejects(dispatchOwned(fixture.store, command), z.ZodError);
    await assert.rejects(
      fixture.store.dispatchAuthenticatedOperation(token, command, credential),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "CONTROL_REJECTED",
    );
    assert.equal(fixture.checkouts(), 0);
    assert.deepEqual(fixture.preparedNames, []);
    assert.equal(fixture.store.healthy, true);
  });
}

void test("actual store single-source and opaque identity controls retain checkout and prepared command behavior", async (t) => {
  const fixture = await storeFixture(t);
  const identities = [
    postgresIdentity,
    remoteIdentity,
    localIdentity,
    { opaqueHandle: "owned-resource" },
    {},
  ];
  for (const identity of identities) {
    for (const command of commandsForIdentity(identity)) {
      await dispatchOwned(fixture.store, command);
      await fixture.store.dispatchAuthenticatedOperation(token, command, credential);
    }
  }
  assert.equal(fixture.checkouts(), identities.length * 6);
  assert.deepEqual(
    new Set(fixture.preparedNames),
    new Set(Object.values(controlOperationV8Queries).map((query) => query.name)),
  );
  assert.equal(fixture.store.healthy, true);
});

void test("actual store retains the 4096-byte acquired and settlement identity limit before checkout", async (t) => {
  const fixture = await storeFixture(t);
  const identity: Record<string, string | number> = {};
  for (let index = 0; index < 20; index++) {
    identity[`field${index}`] = "x".repeat(256);
  }
  assert.equal(resourceIdentitySchema.safeParse(identity).success, true);
  for (const command of commandsForIdentity(identity)) {
    if (command.kind === "begin") {
      continue;
    }
    await assert.rejects(dispatchOwned(fixture.store, command), /RESOURCE_IDENTITY_LIMIT/u);
    await assert.rejects(
      fixture.store.dispatchAuthenticatedOperation(token, command, credential),
      /RESOURCE_IDENTITY_LIMIT/u,
    );
  }
  assert.equal(fixture.checkouts(), 0);
});

void test("actual SourceSettlementProbe rejects a mixed legacy batch before delegating to a positive PostgreSQL port", async (t) => {
  const calls: (readonly Readonly<Record<string, string | number>>[])[] = [];
  const postgres: SettlementProbe = {
    healthy: true,
    async verify(identity) {
      calls.push([identity]);
      return true;
    },
    async verifyAll(identities) {
      calls.push(identities);
      return true;
    },
  };
  const probe = new SourceSettlementProbe(postgres, [], new ManualClock());
  t.after(() => probe.close());
  assert.equal(await probe.verify(mixedIdentity), false);
  assert.equal(await probe.verifyAll([postgresIdentity, mixedIdentity]), false);
  assert.equal(await probe.verify({ serverId: 7, providerId: foreignProviderId }), false);
  assert.deepEqual(calls, []);
  assert.equal(probe.healthy, true);
  assert.equal(await probe.verify(postgresIdentity), true);
  assert.deepEqual(calls, [[postgresIdentity]]);
  assert.equal(await probe.verify(localIdentity), true);
  assert.deepEqual(calls, [[postgresIdentity], []]);
});
