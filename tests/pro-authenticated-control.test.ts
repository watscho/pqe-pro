import { ManualClock } from "./helpers.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import {
  CoordinationService,
  type SharedControlStore,
  type AuthenticatedOperationCommand,
} from "../src/execution/application/coordination-service.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import type { AuthorityToken } from "../src/execution/application/distributed-ports.ts";
import {
  PostgresCoordinationStore,
  commandHash,
} from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { controlOperationV8Queries } from "../src/execution/infrastructure/coordination/operation-functions.ts";
import {
  registeredSessionBorrowV2Query,
  registeredSessionBorrowV2Version,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2Definitions,
} from "../src/execution/infrastructure/coordination/registered-session-function.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const token: AuthorityToken = { owner: "33333333-3333-4333-8333-333333333333", epoch: "1" };
const stale = { ...token, epoch: "0" };
const credential = "a".repeat(64);
const wrongCredential = "b".repeat(64);
const expectedDigest = createHash("sha256").update(credential).digest("hex");
const receipt = { generation, operationId: "request:root", sourceId: "data" };
const identity = { generation, serverId, pid: 101, backendStart: "2026-10-27 00:00:00+00" };
const binding = {
  generation,
  runtimeId: "owned-runtime",
  containerId: "c".repeat(64),
  artifactHash: "d".repeat(64),
  bootId: "44444444-4444-4444-8444-444444444444",
};
type LegacyOperationCommand = Exclude<
  AuthenticatedOperationCommand,
  { readonly kind: "begin_registered" }
>;
const commands: readonly LegacyOperationCommand[] = [
  { kind: "begin", commandId: "55555555-5555-4555-8555-555555555555", body: receipt },
  {
    kind: "acquired",
    commandId: "66666666-6666-4666-8666-666666666666",
    body: { receipt, identity },
  },
  {
    kind: "settle",
    commandId: "77777777-7777-4777-8777-777777777777",
    body: { receipt, report: { state: "settled", unknownRemoteOutcomes: 0 } },
  },
];

async function serviceFixture(t: TestContext, optimized: boolean) {
  const events: string[] = [];
  const store: SharedControlStore = {
    healthy: true,
    async elect() {
      return token;
    },
    async renew() {
      return undefined;
    },
    async resign() {
      return undefined;
    },
    async authenticate(_generation, presented) {
      events.push("authenticate");
      return presented === credential;
    },
    async bindBoot() {
      events.push("boot");
      return { ...binding, allocations: [{ serverId, units: 13 }] };
    },
    async begin() {
      events.push("begin");
      return receipt;
    },
    async acquired() {
      events.push("acquired");
    },
    async settle() {
      events.push("settle");
    },
    async scopedOutcome() {
      events.push("lookup");
      return { committed: true };
    },
  };
  if (optimized) {
    store.dispatchAuthenticatedOperation = async (authority, command, presented) => {
      events.push(`authenticated:${command.kind}`);
      assert.deepEqual(authority, token);
      if (presented !== credential) {
        throw new AuthorityError("not_started", "GENERATION_FENCED");
      }
      return command.kind === "begin" ? receipt : { committed: true };
    };
  }
  const service = new CoordinationService(
    store,
    { now: () => 0, schedule: () => () => undefined },
    1000,
  );
  t.after(async () => service.close());
  assert.equal(await service.elect(token.owner), true);
  return { service, store, events };
}

void test("the explicit authenticated operation port owns exactly one dispatch for each durable command", async (t) => {
  const value = await serviceFixture(t, true);
  for (const command of commands) {
    assert.deepEqual(await value.service.dispatch(command, credential), {
      ok: true,
      value: command.kind === "begin" ? receipt : { committed: true },
    });
  }
  assert.deepEqual(value.events, [
    "authenticated:begin",
    "authenticated:acquired",
    "authenticated:settle",
  ]);
});

void test("fallback stores retain per-command credential authentication and existing operation calls", async (t) => {
  const value = await serviceFixture(t, false);
  for (const command of commands) {
    assert.equal((await value.service.dispatch(command, credential)).ok, true);
  }
  assert.deepEqual(value.events, [
    "authenticate",
    "begin",
    "authenticate",
    "acquired",
    "authenticate",
    "settle",
  ]);
  const command = commands[0];
  assert.ok(command);
  assert.deepEqual(await value.service.dispatch(command, wrongCredential), {
    ok: false,
    disposition: "not_started",
    code: "GENERATION_FENCED",
  });
  assert.equal(value.events.at(-1), "authenticate");
});

void test("boot and committed-outcome lookup retain authentication even when the operation port exists", async (t) => {
  const value = await serviceFixture(t, true);
  assert.equal(
    (
      await value.service.dispatch(
        { kind: "boot", commandId: binding.bootId, body: binding },
        credential,
      )
    ).ok,
    true,
  );
  await value.service.lookup(
    { generation, commandId: binding.bootId, hash: "e".repeat(64), requiresActive: true },
    credential,
  );
  assert.deepEqual(value.events, ["authenticate", "boot", "authenticate", "lookup"]);
});

void test("authenticated operation rejection is not started and never falls back or replays", async (t) => {
  const value = await serviceFixture(t, true);
  const command = commands[0];
  assert.ok(command);
  assert.deepEqual(await value.service.dispatch(command, wrongCredential), {
    ok: false,
    disposition: "not_started",
    code: "GENERATION_FENCED",
  });
  assert.deepEqual(value.events, ["authenticated:begin"]);
});

void test("an unknown optimized dispatch failure never invokes fallback authentication or mutation", async (t) => {
  const value = await serviceFixture(t, true);
  value.store.dispatchAuthenticatedOperation = async () => {
    value.events.push("optimized_failure");
    throw new Error("private database failure");
  };
  const command = commands[0];
  assert.ok(command);
  assert.deepEqual(await value.service.dispatch(command, credential), {
    ok: false,
    disposition: "uncertain",
    code: "CONTROL_UNAVAILABLE",
  });
  assert.deepEqual(value.events, ["optimized_failure"]);
});

const querySchema = z.object({ name: z.string(), text: z.string(), values: z.array(z.unknown()) });
async function storeFixture(
  t: TestContext,
  options: {
    readonly verify?: boolean;
    readonly registeredAttestation?: boolean | null | "missing";
  } = {},
) {
  const calls: string[] = [];
  const texts = new Map<string, string>();
  const credentials: unknown[] = [];
  const queries: z.infer<typeof querySchema>[] = [];
  let generationState = "active";
  let replay = false;
  let checkouts = 0;
  let releases = 0;
  let acknowledgementLost = false;
  let rejection: string | undefined;
  let mismatchedReceipt = false;
  const releaseModes: boolean[] = [];
  const client = Object.assign(new BoundedPostgresClient(), {
    release(destroy?: boolean) {
      releases++;
      releaseModes.push(destroy === true);
    },
  });
  const result = (rows: readonly Record<string, unknown>[]) => ({
    rows,
    command: "SELECT",
    rowCount: rows.length,
    fields: [],
    oid: 0,
  });
  const rejected = (reason: string) =>
    result([
      {
        error: reason,
        replayed: false,
        outcome: null,
        changed_count: 0,
        outcome_count: 0,
      },
    ]);
  t.mock.method(Pool.prototype, "connect", async () => {
    checkouts++;
    return client;
  });
  t.mock.method(client, "query", (input: unknown) => {
    if (typeof input === "string") {
      calls.push(input);
      assert.ok(input.startsWith("SELECT current_database()"));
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
    const query = querySchema.parse(input);
    if (query.name === "pqe_control_registered_session_borrow_v2_attestation") {
      assert.deepEqual(query.values, [
        registeredSessionBorrowV2Version,
        registeredSessionBorrowV2Digest,
        JSON.stringify(registeredSessionBorrowV2Definitions),
      ]);
      const qualified =
        options.registeredAttestation === undefined ? true : options.registeredAttestation;

      return Promise.resolve(result(qualified === "missing" ? [] : [{ qualified }]));
    }
    if (
      query.name === "pqe_control_operations_v8_attestation" ||
      query.name === "pqe_control_outcome_lookup_v2_attestation"
    ) {
      return Promise.resolve(result([{ qualified: true }]));
    }
    const kind =
      query.name === registeredSessionBorrowV2Query.name
        ? "begin_registered"
        : (["begin", "acquired", "settle"] as const).find(
            (value) => controlOperationV8Queries[value].name === query.name,
          );
    assert.ok(kind, "Only a canonical operation function call is expected");
    const contract =
      kind === "begin_registered"
        ? registeredSessionBorrowV2Query
        : controlOperationV8Queries[kind];
    assert.equal(query.text, contract.text);
    let parameterCount = 11;
    if (kind === "begin_registered") {
      parameterCount = 12;
    } else if (kind === "settle") {
      parameterCount = 13;
    }
    assert.equal(query.values.length, parameterCount);
    calls.push(query.name);
    queries.push(query);
    const oldText = texts.get(query.name);
    if (oldText !== undefined) {
      assert.equal(
        query.text,
        oldText,
        "Prepared text is stable across owner and credential calls",
      );
    }
    texts.set(query.name, query.text);
    credentials.push(query.values[5]);
    if (acknowledgementLost) {
      return Promise.reject(new Error("private lost autocommit acknowledgement"));
    }
    // Controlled replies exercise the wrapper contract, not PostgreSQL locking or atomicity.
    const denied =
      query.values[5] !== null &&
      (query.values[5] !== expectedDigest || ["retired", "fenced"].includes(generationState));
    if (denied || (kind === "begin_registered" && generationState !== "active")) {
      return Promise.resolve(rejected("GENERATION_FENCED"));
    }
    if (query.values[0] !== token.owner || query.values[1] !== token.epoch) {
      return Promise.resolve(rejected("STALE_AUTHORITY_EPOCH"));
    }
    if (rejection) {
      return Promise.resolve(rejected(rejection));
    }
    const expected: unknown = JSON.parse(z.string().parse(query.values[8]));
    const outcome =
      mismatchedReceipt && kind === "begin_registered"
        ? { ...receipt, generation: "ffffffff-ffff-4fff-8fff-ffffffffffff" }
        : expected;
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
  if (options.verify !== false) {
    await store.verify();
  }
  calls.length = 0;
  checkouts = 0;
  releases = 0;
  releaseModes.length = 0;
  return {
    store,
    calls,
    texts,
    queries,
    credentials,
    checkouts: () => checkouts,
    releases: () => releases,
    releaseModes: () => [...releaseModes],
    state(value: string) {
      generationState = value;
    },
    reject(reason: string) {
      rejection = reason;
    },
    replay() {
      replay = true;
    },
    loseAcknowledgement() {
      acknowledgementLost = true;
    },
    mismatchReceipt() {
      mismatchedReceipt = true;
    },
  };
}

const registeredIdentity = { ...identity, database: "owned_source", role: "owned_reader" };
const registeredCommand: Extract<
  AuthenticatedOperationCommand,
  { readonly kind: "begin_registered" }
> = {
  kind: "begin_registered",
  commandId: "12121212-1212-4212-8212-121212121212",
  body: { ...receipt, identity: registeredIdentity },
};

void test("RSU1 registered dispatch uses one exact command, one checkout and a receipt without private identity", async (t) => {
  const value = await storeFixture(t);
  const reply = await value.store.dispatchAuthenticatedOperation(
    token,
    registeredCommand,
    credential,
  );

  assert.deepEqual(reply, receipt);
  assert.equal(value.checkouts(), 1);
  assert.equal(value.releases(), 1);
  assert.deepEqual(value.calls, [registeredSessionBorrowV2Query.name]);
  assert.equal(value.queries.length, 1);
  assert.deepEqual(value.queries[0]?.values, [
    token.owner,
    token.epoch,
    generation,
    registeredCommand.commandId,
    commandHash("begin_registered", registeredCommand.body),
    expectedDigest,
    receipt.operationId,
    receipt.sourceId,
    JSON.stringify(receipt),
    JSON.stringify(registeredIdentity),
    commandHash("resource", registeredIdentity),
    6,
  ]);
  assert.equal(JSON.stringify(reply).includes(credential), false);
  assert.equal(JSON.stringify(reply).includes(expectedDigest), false);
  assert.equal(JSON.stringify(reply).includes("backendStart"), false);
});

for (const qualified of [false, null, "missing"] as const) {
  void test(`RSU2 registered startup fails closed for ${String(qualified)} attestation`, async (t) => {
    const value = await storeFixture(t, { verify: false, registeredAttestation: qualified });

    await assert.rejects(value.store.verify(), /CONTROL_REGISTERED_SESSION_CONTRACT_UNVERIFIED/u);
    assert.equal(value.store.healthy, false);
    assert.equal(value.queries.length, 0);
  });
}

void test("RSU3 registered receipt mismatch fences the original checkout before release", async (t) => {
  const value = await storeFixture(t);
  value.mismatchReceipt();

  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(token, registeredCommand, credential),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.equal(value.store.healthy, false);
  assert.deepEqual(value.releaseModes(), [true]);
  assert.deepEqual(value.calls, [registeredSessionBorrowV2Query.name]);
});

void test("RSU4 registered lost ACK fences once without rollback, acquired or fallback", async (t) => {
  const value = await storeFixture(t);
  value.loseAcknowledgement();

  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(token, registeredCommand, credential),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "uncertain",
  );
  assert.equal(value.store.healthy, false);
  assert.equal(value.checkouts(), 1);
  assert.deepEqual(value.releaseModes(), [true]);
  assert.deepEqual(value.calls, [registeredSessionBorrowV2Query.name]);
});

for (const reason of ["REGISTERED_RESOURCE_UNSUPPORTED", "REGISTERED_RESOURCE_NOT_REGISTERED"]) {
  void test(`RSU5 registered ${reason} is confirmed not-started and preserves readiness`, async (t) => {
    const value = await storeFixture(t);
    value.reject(reason);

    await assert.rejects(
      value.store.dispatchAuthenticatedOperation(token, registeredCommand, credential),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "CONTROL_REJECTED",
    );
    assert.equal(value.store.healthy, true);
    assert.deepEqual(value.releaseModes(), [false]);
  });
}

void test("RSU6 oversized registered identity is rejected before any checkout", async (t) => {
  const value = await storeFixture(t);
  const oversized = Object.fromEntries(
    Array.from({ length: 40 }, (_item, index) => [`field${index}`, "x".repeat(200)]),
  );

  await assert.rejects(
    value.store.beginRegistered(token, registeredCommand.commandId, {
      ...receipt,
      identity: oversized,
    }),
    (error: unknown) => error instanceof AuthorityError && error.disposition === "not_started",
  );
  assert.equal(value.checkouts(), 0);
  assert.deepEqual(value.calls, []);
});

void test("RSU7 registered replay returns the scoped receipt with zero changes and one dispatch", async (t) => {
  const value = await storeFixture(t);
  value.replay();

  assert.deepEqual(
    await value.store.dispatchAuthenticatedOperation(token, registeredCommand, credential),
    receipt,
  );
  assert.deepEqual(value.calls, [registeredSessionBorrowV2Query.name]);
  assert.equal(value.checkouts(), 1);
  assert.deepEqual(value.releaseModes(), [false]);
  assert.equal(value.store.healthy, true);
});

for (const state of ["draining", "fenced", "retired"]) {
  void test(`RSU8 owner registered replay requires an active generation after ${state}`, async (t) => {
    const value = await storeFixture(t);
    value.replay();
    value.state(state);

    await assert.rejects(
      value.store.beginRegistered(token, registeredCommand.commandId, registeredCommand.body),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "GENERATION_FENCED",
    );
    assert.deepEqual(value.credentials, [null]);
    assert.equal(value.store.healthy, true);
    assert.deepEqual(value.releaseModes(), [false]);
  });
}

void test("the actual store binds one canonical function query per authenticated operation without publishing credentials", async (t) => {
  const value = await storeFixture(t);
  for (const command of commands) {
    const reply = await value.store.dispatchAuthenticatedOperation(token, command, credential);
    assert.deepEqual(reply, command.kind === "begin" ? receipt : { committed: true });
    assert.equal(JSON.stringify(reply).includes(credential), false);
    assert.equal(JSON.stringify(reply).includes(expectedDigest), false);
  }
  assert.equal(value.checkouts(), 3);
  assert.equal(value.releases(), 3);
  assert.deepEqual(
    value.calls,
    commands.map((command) => controlOperationV8Queries[command.kind].name),
  );
  assert.deepEqual(
    value.credentials,
    Array.from({ length: 3 }, () => expectedDigest),
  );
  for (const [index, command] of commands.entries()) {
    const query = value.queries[index];
    assert.ok(query);
    assert.deepEqual(query.values.slice(0, 9), [
      token.owner,
      token.epoch,
      generation,
      command.commandId,
      commandHash(command.kind, command.body),
      expectedDigest,
      receipt.operationId,
      receipt.sourceId,
      JSON.stringify(command.kind === "begin" ? receipt : { committed: true }),
    ]);
  }
  const beginQuery = value.queries[0];
  const acquiredQuery = value.queries[1];
  const settlementQuery = value.queries[2];
  assert.ok(beginQuery && acquiredQuery && settlementQuery);
  assert.deepEqual(beginQuery.values.slice(9), [null, 6]);
  assert.deepEqual(acquiredQuery.values.slice(9), [
    JSON.stringify(identity),
    commandHash("resource", identity),
  ]);
  assert.deepEqual(settlementQuery.values.slice(9), ["settled", 0, null, null]);
  await value.store.begin(token, "88888888-8888-4888-8888-888888888888", receipt);
  await value.store.acquired(token, "99999999-9999-4999-8999-999999999999", receipt, identity);
  await value.store.settle(token, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", receipt, {
    state: "settled",
    unknownRemoteOutcomes: 0,
  });
  assert.equal(value.texts.size, 3);
  assert.deepEqual(
    value.credentials.slice(-3),
    Array.from({ length: 3 }, () => null),
  );
});

void test("the actual store rejects malformed credentials before checkout and wrong credentials before stale authority", async (t) => {
  const value = await storeFixture(t);
  const command = commands[0];
  assert.ok(command);
  const fenced = (error: unknown) =>
    error instanceof AuthorityError &&
    error.disposition === "not_started" &&
    error.code === "GENERATION_FENCED";
  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(stale, command, "invalid"),
    fenced,
  );
  for (const missing of [undefined, null, ""]) {
    const invocation: unknown = Reflect.apply(
      value.store.dispatchAuthenticatedOperation.bind(value.store),
      value.store,
      [stale, command, missing],
    );
    assert.ok(invocation instanceof Promise);
    await assert.rejects(invocation, fenced);
  }
  assert.equal(value.checkouts(), 0);
  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(stale, command, wrongCredential),
    fenced,
  );
  assert.deepEqual(value.calls, [controlOperationV8Queries.begin.name]);
  value.calls.length = 0;
  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(stale, command, credential),
    (error: unknown) =>
      error instanceof AuthorityError &&
      error.code === "STALE_AUTHORITY_EPOCH" &&
      error.disposition === "not_started",
  );
  assert.deepEqual(value.calls, [controlOperationV8Queries.begin.name]);
});

void test("the actual authenticated store fences a lost autocommit acknowledgement without rollback or replay", async (t) => {
  const value = await storeFixture(t);
  value.loseAcknowledgement();
  const command = commands[0];
  assert.ok(command);
  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(token, command, credential),
    (error: unknown) =>
      error instanceof AuthorityError &&
      error.disposition === "uncertain" &&
      error.code === "CONTROL_UNAVAILABLE",
  );
  assert.equal(value.store.healthy, false);
  assert.equal(value.checkouts(), 1);
  assert.deepEqual(value.calls, [controlOperationV8Queries.begin.name]);
});

for (const state of ["retired", "fenced"]) {
  void test(`the actual store rejects authenticated ${state} generations before replay while preserving owner replay`, async (t) => {
    const value = await storeFixture(t);
    value.state(state);
    value.replay();
    const command = commands[0];
    assert.ok(command);
    await assert.rejects(
      value.store.dispatchAuthenticatedOperation(stale, command, credential),
      (error: unknown) => error instanceof AuthorityError && error.code === "GENERATION_FENCED",
    );
    assert.deepEqual(value.calls, [controlOperationV8Queries.begin.name]);
    assert.deepEqual(await value.store.begin(token, command.commandId, receipt), receipt);
  });
}

void test("the actual store maps an authenticated lifecycle recheck rejection without trusting a matching replay", async (t) => {
  const value = await storeFixture(t);
  value.reject("GENERATION_FENCED");
  value.replay();
  const command = commands[0];
  assert.ok(command);
  await assert.rejects(
    value.store.dispatchAuthenticatedOperation(token, command, credential),
    (error: unknown) => error instanceof AuthorityError && error.code === "GENERATION_FENCED",
  );
  assert.deepEqual(value.calls, [controlOperationV8Queries.begin.name]);
});

void test("the actual store maps a controlled operation budget rejection without fencing readiness", async (t) => {
  const value = await storeFixture(t);
  value.reject("OPERATION_INTENT_BUDGET_EXHAUSTED");
  const command = commands[0];
  assert.ok(command);
  await assert.rejects(
    value.store.begin(token, command.commandId, receipt),
    (error: unknown) =>
      error instanceof AuthorityError &&
      error.disposition === "not_started" &&
      error.code === "OVERLOADED",
  );
  assert.equal(value.store.healthy, true);
  assert.equal(value.checkouts(), 1);
  assert.deepEqual(value.calls, [controlOperationV8Queries.begin.name]);
});

void test("the actual store preserves a Unicode source identifier in the v8 function envelope", async (t) => {
  const value = await storeFixture(t);
  const unicodeReceipt = { ...receipt, sourceId: "資料.источник" };
  const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  assert.deepEqual(await value.store.begin(token, id, unicodeReceipt), unicodeReceipt);
  const query = value.queries[0];
  assert.ok(query);
  assert.deepEqual(query.values, [
    token.owner,
    token.epoch,
    generation,
    id,
    commandHash("begin", unicodeReceipt),
    null,
    unicodeReceipt.operationId,
    unicodeReceipt.sourceId,
    JSON.stringify(unicodeReceipt),
    null,
    6,
  ]);
});

void test("atomic authenticated outcome lookup owns authentication without a fallback snapshot", async (t) => {
  const value = await serviceFixture(t, true);
  const body = {
    generation,
    commandId: binding.bootId,
    hash: "e".repeat(64),
    requiresActive: true,
  };
  value.store.scopedAuthenticatedOutcome = async (input, presented) => {
    value.events.push("authenticated:lookup");
    assert.deepEqual(input, body);
    assert.equal(presented, credential);
    return receipt;
  };
  assert.deepEqual(await value.service.lookup(body, credential), receipt);
  assert.deepEqual(value.events, ["authenticated:lookup"]);
});

void test("atomic lookup rejection and unknown failure never fall back or dispatch a mutation", async (t) => {
  const value = await serviceFixture(t, true);
  const body = {
    generation,
    commandId: binding.bootId,
    hash: "e".repeat(64),
    requiresActive: true,
  };
  for (const failure of [
    new AuthorityError("not_started", "GENERATION_FENCED"),
    new Error("private lookup failure"),
  ]) {
    value.events.length = 0;
    value.store.scopedAuthenticatedOutcome = async () => {
      value.events.push("authenticated:lookup");
      throw failure;
    };
    await assert.rejects(value.service.lookup(body, wrongCredential), (error) => error === failure);
    assert.deepEqual(value.events, ["authenticated:lookup"]);
  }
});

void test("trusted dispatch budget reaches the authenticated store without another authentication boundary", async (t) => {
  const value = await serviceFixture(t, true);
  const clock = new ManualClock();
  const budget = { clock, deadlineAtMs: 25, signal: new AbortController().signal };
  value.store.dispatchAuthenticatedOperation = async (_token, _command, _credential, received) => {
    assert.equal(received, budget);

    return receipt;
  };
  const command = commands[0];
  assert.ok(command);

  assert.deepEqual(await value.service.dispatch(command, credential, budget), {
    ok: true,
    value: receipt,
  });
  assert.deepEqual(value.events, []);
  clock.advance(25);
  assert.deepEqual(await value.service.dispatch(command, credential, budget), {
    ok: false,
    disposition: "not_started",
    code: "OVERLOADED",
  });
  assert.deepEqual(value.events, []);
});
