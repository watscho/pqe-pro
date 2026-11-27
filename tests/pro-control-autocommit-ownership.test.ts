import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { DatabaseError, Pool } from "pg";
import { z } from "zod";
import { ManualClock } from "./helpers.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import { PostgresCoordinationStore } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import {
  FencedPostgresPool,
  PostgresPoolOverloadedError,
} from "../src/execution/infrastructure/postgres/fenced-pool.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const token = { owner: "33333333-3333-4333-8333-333333333333", epoch: "1" };
const commandId = "44444444-4444-4444-8444-444444444444";
const receipt = { generation, operationId: "owned:authorization", sourceId: "data" };
const querySchema = z.object({ name: z.string(), text: z.string(), values: z.array(z.unknown()) });
type Query = z.infer<typeof querySchema>;

function latch() {
  let release: () => void = () => {
    throw new Error("LATCH_NOT_INITIALIZED");
  };
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
}

function rows(values: readonly Record<string, unknown>[], command = "SELECT") {
  return { rows: values, command, rowCount: values.length, fields: [], oid: 0 };
}

function serverAbort(code: string): DatabaseError {
  const error = new DatabaseError("PRIVATE_SERVER_DETAIL", 0, "error");
  error.code = code;
  return error;
}

interface FixtureOptions {
  readonly backendPid?: number;
  readonly failure?: unknown;
  readonly failOperation?: boolean;
  readonly markTransportFailed?: boolean;
  readonly rollbackFailure?: unknown;
  readonly failRollback?: boolean;
  readonly rollbackCommand?: string;
  readonly blockOperation?: ReturnType<typeof latch>;
  readonly blockRollback?: ReturnType<typeof latch>;
  readonly reply?: (query: Query) => readonly Record<string, unknown>[];
  readonly operationCommand?: string;
  readonly operationRowCount?: number;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const calls: string[] = [];
  const releases: boolean[] = [];
  let checkouts = 0;
  const operationEntered = latch();
  const rollbackEntered = latch();
  const client = Object.assign(new BoundedPostgresClient(), {
    release(destroy = false) {
      releases.push(destroy);
    },
  });
  if (options.backendPid !== undefined) {
    Object.defineProperty(client, "processID", { value: options.backendPid, configurable: true });
  }

  t.mock.method(Pool.prototype, "connect", async () => {
    checkouts++;
    return client;
  });
  t.mock.method(client, "query", async (input: unknown) => {
    if (typeof input === "string") {
      calls.push(input);
      if (input.startsWith("SELECT current_database()")) {
        return rows([
          {
            database: "owned_control",
            role: "owned_writer",
            version: 170011,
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
        ]);
      }
      if (input === "ROLLBACK") {
        rollbackEntered.release();
        await options.blockRollback?.promise;
        if (options.failRollback) {
          throw options.rollbackFailure;
        }
        return rows([], options.rollbackCommand ?? "ROLLBACK");
      }
      return rows([], input);
    }
    const query = querySchema.parse(input);
    calls.push(query.name);
    if (
      query.name === "pqe_control_operations_v8_attestation" ||
      query.name === "pqe_control_outcome_lookup_v2_attestation" ||
      query.name === "pqe_control_registered_session_borrow_v2_attestation"
    ) {
      return rows([{ qualified: true }]);
    }
    if (query.name === "pqe_control_operation_lock_v2") {
      return rows([
        {
          authenticated: true,
          owner: token.owner,
          epoch: token.epoch,
          valid: true,
          isolation: "read committed",
          locked_count: 1,
        },
      ]);
    }
    operationEntered.release();
    await options.blockOperation?.promise;
    if (options.markTransportFailed) {
      client.emit("error", new Error("PRIVATE_TRANSPORT_DETAIL"));
    }
    if (options.failOperation) {
      throw options.failure;
    }
    if (options.reply) {
      const result = rows(options.reply(query), options.operationCommand ?? "SELECT");
      result.rowCount = options.operationRowCount ?? result.rowCount;
      return result;
    }
    const expectedIndex = query.name.endsWith("_v8") ? 8 : 4;
    const outcome: unknown = JSON.parse(z.string().parse(query.values[expectedIndex]));
    return rows([{ error: null, replayed: false, outcome, changed_count: 1, outcome_count: 1 }]);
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
    {
      healthy: true,
      verify: async () => false,
      verifyAll: async () => false,
    },
  );
  t.after(async () => {
    options.blockOperation?.release();
    options.blockRollback?.release();
    await store.close();
    client.connection.stream.destroy();
  });
  await store.verify();
  calls.length = 0;
  releases.length = 0;
  checkouts = 0;
  return {
    store,
    client,
    calls,
    releases,
    operationEntered,
    rollbackEntered,
    checkouts: () => checkouts,
  };
}

function rejected(disposition: "not_started" | "uncertain", code: AuthorityError["code"]) {
  return (error: unknown) =>
    error instanceof AuthorityError && error.disposition === disposition && error.code === code;
}

for (const operation of ["autocommit", "renewal"] as const) {
  void test(`${operation} maps local checkout overload before any SQL or business dispatch`, async (t) => {
    const value = await fixture(t);
    const cause = new PostgresPoolOverloadedError("queue_timeout");
    t.mock.method(FencedPostgresPool.prototype, "connect", async () => {
      throw cause;
    });

    const attempted =
      operation === "autocommit"
        ? value.store.begin(token, commandId, receipt)
        : value.store.renew(token);

    await assert.rejects(attempted, (error: unknown) => {
      assert.ok(error instanceof AuthorityError);
      assert.equal(error.code, "OVERLOADED");
      assert.equal(error.disposition, "not_started");
      assert.equal(error.cause, cause);

      return true;
    });
    assert.deepEqual(value.calls, []);
    assert.deepEqual(value.releases, []);
    assert.equal(value.checkouts(), 0);
    assert.equal(value.store.healthy, true);
    assert.equal(value.store.diagnostics().pool.fenced, false);
  });
}

for (const backendPid of [418, 0]) {
  void test(`backend observation with PID ${backendPid} preserves the original successful query and checkout`, async (t) => {
    const blocked = latch();
    const value = await fixture(t, { backendPid, blockOperation: blocked });
    let monotonic = 0;
    t.mock.method(performance, "now", () => monotonic);
    t.mock.method(Date, "now", () => 1000 + monotonic);
    const pending = value.store.begin(token, commandId, receipt);

    try {
      await value.operationEntered.promise;
      assert.deepEqual(value.releases, []);
      monotonic = 80;
      blocked.release();
      assert.deepEqual(await pending, receipt);
      assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
      assert.deepEqual(value.releases, [false]);
      assert.equal(value.checkouts(), 1);
      assert.equal(value.store.healthy, true);
      const timing = value.store.diagnostics().pool.timings.recentSlow.at(-1);
      assert.ok(timing);
      assert.equal(timing.queryMs, 80);

      if (backendPid === 418) {
        assert.ok(timing.correlation);
        assert.equal(timing.correlation.backendPid, backendPid);
        assert.equal(timing.correlation.serverId, serverId);
        assert.equal(timing.correlation.commandId, commandId);
        assert.equal(timing.correlation.driverPromiseMs, 80);
        assert.equal(timing.correlation.handlingMs, 0);
      } else {
        assert.equal(timing.correlation, undefined);
      }
    } finally {
      blocked.release();
      await pending.catch(() => undefined);
    }
  });
}

void test("backend observation preserves the original server-abort rollback barrier and separates handling time", async (t) => {
  const operation = latch();
  const rollback = latch();
  const value = await fixture(t, {
    backendPid: 418,
    blockOperation: operation,
    blockRollback: rollback,
    failOperation: true,
    failure: serverAbort("57014"),
  });
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  t.mock.method(Date, "now", () => 1000 + monotonic);
  const pending = value.store.begin(token, commandId, receipt);
  const checked = assert.rejects(pending, rejected("not_started", "CONTROL_REJECTED"));

  try {
    await value.operationEntered.promise;
    monotonic = 80;
    operation.release();
    await value.rollbackEntered.promise;
    assert.deepEqual(value.releases, []);
    monotonic = 120;
    rollback.release();
    await checked;
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8", "ROLLBACK"]);
    assert.deepEqual(value.releases, [false]);
    assert.equal(value.checkouts(), 1);
    assert.equal(value.store.healthy, true);
    const timing = value.store.diagnostics().pool.timings.recentSlow.at(-1);
    assert.ok(timing);
    assert.equal(timing.failed, true);
    assert.ok(timing.correlation);
    assert.equal(timing.correlation.commandId, commandId);
    assert.equal(timing.correlation.backendPid, 418);
    assert.equal(timing.correlation.driverPromiseMs, 80);
    assert.equal(timing.correlation.handlingMs, 40);
  } finally {
    operation.release();
    rollback.release();
    await checked.catch(() => undefined);
  }
});

void test("a successful ownership command awaits the original implicit transaction before releasing its borrowed client", async (t) => {
  const blocked = latch();
  const value = await fixture(t, { blockOperation: blocked });
  let completed = false;
  const result = value.store.begin(token, commandId, receipt).then((observed) => {
    completed = true;
    return observed;
  });
  try {
    await value.operationEntered.promise;
    assert.equal(completed, false);
    assert.deepEqual(value.releases, []);
    assert.equal(value.checkouts(), 1);
    blocked.release();
    assert.deepEqual(await result, receipt);
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
    assert.deepEqual(value.releases, [false]);
    assert.equal(value.store.healthy, true);
  } finally {
    blocked.release();
    await result.catch(() => undefined);
  }
});

for (const code of ["57014", "55P03", "40P01", "40001"]) {
  void test(`a genuine ${code} server abort becomes not_started only after a completed same-client rollback barrier`, async (t) => {
    const blocked = latch();
    const value = await fixture(t, {
      failOperation: true,
      failure: serverAbort(code),
      blockRollback: blocked,
    });
    let completed = false;
    const observed = value.store.begin(token, commandId, receipt);
    const checked = assert
      .rejects(observed, rejected("not_started", "CONTROL_REJECTED"))
      .then(() => {
        completed = true;
      });
    try {
      await value.rollbackEntered.promise;
      assert.equal(completed, false);
      assert.deepEqual(value.releases, []);
      assert.equal(value.checkouts(), 1);
      blocked.release();
      await checked;
      assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8", "ROLLBACK"]);
      assert.deepEqual(value.releases, [false]);
      assert.equal(value.store.healthy, true);
    } finally {
      blocked.release();
      await checked;
    }
  });
}

const uncertainFailures: readonly [string, () => unknown][] = [
  ["driver read timeout", () => new Error("Query read timeout")],
  ["transport failure", () => Object.assign(new Error("PRIVATE_NETWORK"), { code: "ECONNRESET" })],
  [
    "untrusted SQLSTATE property",
    () => Object.assign(new Error("PRIVATE_SPOOF"), { code: "57014" }),
  ],
  ["SQL postcondition failure", () => serverAbort("P0001")],
  ["uniqueness failure after a possible write", () => serverAbort("23505")],
  ["unavailable physical server", () => serverAbort("08006")],
];
for (const [label, failure] of uncertainFailures) {
  void test(`an autocommit ${label} remains uncertain without a speculative rollback or replacement client`, async (t) => {
    const value = await fixture(t, { failOperation: true, failure: failure() });
    await assert.rejects(
      value.store.begin(token, commandId, receipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    );
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.store.healthy, false);
    await assert.rejects(value.store.begin(token, commandId, receipt));
    assert.equal(value.checkouts(), 1);
  });
}

void test("a genuine server abort with failed transport cannot qualify a rollback barrier", async (t) => {
  const value = await fixture(t, {
    failOperation: true,
    failure: serverAbort("57014"),
    markTransportFailed: true,
  });
  await assert.rejects(
    value.store.begin(token, commandId, receipt),
    rejected("uncertain", "CONTROL_UNAVAILABLE"),
  );
  assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
  assert.deepEqual(value.releases, [true]);
  assert.equal(value.store.healthy, false);
});

for (const [label, options] of [
  ["rollback rejection", { failRollback: true, rollbackFailure: new Error("PRIVATE_ROLLBACK") }],
  ["wrong completed command", { rollbackCommand: "SELECT" }],
] as const) {
  void test(`a ${label} after a server abort fences the original client and retains uncertainty`, async (t) => {
    const value = await fixture(t, {
      failOperation: true,
      failure: serverAbort("57014"),
      ...options,
    });
    await assert.rejects(
      value.store.begin(token, commandId, receipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    );
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8", "ROLLBACK"]);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.store.healthy, false);
    assert.equal(value.store.diagnostics().firstFailure?.sqlState, "57014");
  });
}

void test("a finite SQL rejection proves no mutation without adding another query", async (t) => {
  const value = await fixture(t, {
    reply: () => [
      {
        error: "OPERATION_INTENT_BUDGET_EXHAUSTED",
        replayed: false,
        outcome: null,
        changed_count: 0,
        outcome_count: 0,
      },
    ],
  });
  await assert.rejects(
    value.store.begin(token, commandId, receipt),
    rejected("not_started", "OVERLOADED"),
  );
  assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
  assert.deepEqual(value.releases, [false]);
  assert.equal(value.store.healthy, true);
});

const malformedReplies: readonly [string, readonly Record<string, unknown>[]][] = [
  ["missing row", []],
  [
    "unknown rejection",
    [
      {
        error: "PRIVATE_REASON",
        replayed: false,
        outcome: null,
        changed_count: 0,
        outcome_count: 0,
      },
    ],
  ],
  [
    "rejection with a write",
    [
      {
        error: "GENERATION_FENCED",
        replayed: false,
        outcome: null,
        changed_count: 1,
        outcome_count: 0,
      },
    ],
  ],
  [
    "replay with a write",
    [{ error: null, replayed: true, outcome: receipt, changed_count: 1, outcome_count: 0 }],
  ],
  [
    "missing saved outcome",
    [{ error: null, replayed: false, outcome: receipt, changed_count: 1, outcome_count: 0 }],
  ],
  [
    "invalid public receipt",
    [
      {
        error: null,
        replayed: false,
        outcome: { committed: true },
        changed_count: 1,
        outcome_count: 1,
      },
    ],
  ],
];
for (const [label, reply] of malformedReplies) {
  void test(`an autocommit ${label} cannot become a known rejection after a possible commit`, async (t) => {
    const value = await fixture(t, { reply: () => reply });
    await assert.rejects(
      value.store.begin(token, commandId, receipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    );
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.store.healthy, false);
  });
}

for (const [label, options] of [
  ["wrong completed command tag", { operationCommand: "UPDATE" }],
  ["inconsistent completed row count", { operationRowCount: 0 }],
] as const) {
  void test(`a valid ownership row with ${label} retains uncertain commit ownership`, async (t) => {
    const value = await fixture(t, {
      ...options,
      reply: () => [
        { error: null, replayed: false, outcome: receipt, changed_count: 1, outcome_count: 1 },
      ],
    });
    await assert.rejects(
      value.store.begin(token, commandId, receipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    );
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.store.healthy, false);
  });
}

for (const [field, foreign] of [
  ["generation", "66666666-6666-4666-8666-666666666666"],
  ["operationId", "foreign:operation"],
  ["sourceId", "foreign-source"],
] as const) {
  for (const authenticated of [false, true]) {
    for (const replayed of [false, true]) {
      const caller = authenticated ? "worker" : "owner";
      const outcomeKind = replayed ? "replayed" : "new";
      const name = `a ${caller} begin rejects foreign ${field} before releasing its ${outcomeKind} receipt`;

      void test(name, async (t) => {
        const value = await fixture(t, {
          reply: () => [
            {
              error: null,
              replayed,
              outcome: { ...receipt, [field]: foreign },
              changed_count: replayed ? 0 : 1,
              outcome_count: replayed ? 0 : 1,
            },
          ],
        });
        const original = authenticated
          ? value.store.dispatchAuthenticatedOperation(
              token,
              { kind: "begin", commandId, body: receipt },
              "c".repeat(64),
            )
          : value.store.begin(token, commandId, receipt);

        await assert.rejects(original, rejected("uncertain", "CONTROL_UNAVAILABLE"));
        assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
        assert.deepEqual(value.releases, [true]);
        assert.equal(value.store.healthy, false);
      });
    }
  }
}

for (const hostile of ["getter", "proxy"] as const) {
  void test(`a hostile SQL error ${hostile} cannot execute code or establish a server-abort proof`, async (t) => {
    let reads = 0;
    const original = serverAbort("57014");
    let failure: unknown = original;
    if (hostile === "getter") {
      Object.defineProperty(original, "code", {
        get() {
          reads++;
          throw new Error("PRIVATE_GETTER");
        },
      });
    } else {
      failure = new Proxy(original, {
        getPrototypeOf() {
          reads++;
          throw new Error("PRIVATE_PROXY");
        },
        getOwnPropertyDescriptor() {
          reads++;
          throw new Error("PRIVATE_PROXY");
        },
      });
    }
    const value = await fixture(t, { failOperation: true, failure });
    await assert.rejects(
      value.store.begin(token, commandId, receipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    );
    assert.equal(reads, 0);
    assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.store.healthy, false);
  });
}

function transportBegin(store: PostgresCoordinationStore, id: string, body: typeof receipt) {
  return store.dispatchAuthenticatedOperation(
    token,
    { kind: "begin", commandId: id, body },
    "a".repeat(64),
    {
      clock: new ManualClock(),
      deadlineAtMs: 100,
      signal: new AbortController().signal,
    },
  );
}

const secondCommandId = "55555555-5555-4555-8555-555555555555";
const secondReceipt = { ...receipt, operationId: "owned:second" };

function successfulOperation(outcome: unknown) {
  return { error: null, replayed: false, outcome, changed_count: 1, outcome_count: 1 };
}

function pairedReplies(query: Query): readonly Record<string, unknown>[] {
  const first: unknown = JSON.parse(z.string().parse(query.values[8]));

  if (!query.name.startsWith("pqe_control_write_pair_v4_")) {
    return [successfulOperation(first)];
  }

  const second: unknown = JSON.parse(z.string().parse(query.values[19]));

  return [
    { batch_index: 0, payload: successfulOperation(first) },
    { batch_index: 1, payload: successfulOperation(second) },
  ];
}

void test("two admitted writes share one physical checkout and publish distinct validated receipts", async (t) => {
  const value = await fixture(t, { reply: pairedReplies });
  const result = await Promise.all([
    transportBegin(value.store, commandId, receipt),
    transportBegin(value.store, secondCommandId, secondReceipt),
  ]);

  assert.deepEqual(result, [receipt, secondReceipt]);
  assert.deepEqual(value.calls, ["pqe_control_write_pair_v4_begin_begin"]);
  assert.deepEqual(value.releases, [false]);
  assert.equal(value.checkouts(), 1);
  assert.equal(value.store.healthy, true);
  assert.equal(value.store.diagnostics().writes.paired, 1);
});

for (const corruption of ["duplicate_index", "second_postcondition", "missing_row"] as const) {
  void test(`write pair ${corruption} never publishes the valid first receipt`, async (t) => {
    const value = await fixture(t, {
      reply(query) {
        const result = [...pairedReplies(query)];

        if (corruption === "duplicate_index") {
          result[1] = { batch_index: 0, payload: successfulOperation(secondReceipt) };
        } else if (corruption === "second_postcondition") {
          result[1] = {
            batch_index: 1,
            payload: { ...successfulOperation(secondReceipt), changed_count: 0 },
          };
        } else {
          result.pop();
        }

        return result;
      },
    });
    const calls = [
      transportBegin(value.store, commandId, receipt),
      transportBegin(value.store, secondCommandId, secondReceipt),
    ];
    const settled = await Promise.allSettled(calls);

    for (const result of settled) {
      assert.equal(result.status, "rejected");

      if (result.status === "rejected") {
        assert.ok(result.reason instanceof AuthorityError);
        assert.equal(result.reason.disposition, "uncertain");
      }
    }

    assert.equal(value.store.healthy, false);
    assert.deepEqual(value.releases, [true]);
    assert.equal(value.checkouts(), 1);
  });
}

void test("a valid independent server rejection preserves the other committed pair outcome", async (t) => {
  const value = await fixture(t, {
    reply(query) {
      const result = [...pairedReplies(query)];
      result[1] = {
        batch_index: 1,
        payload: {
          error: "OPERATION_INTENT_BUDGET_EXHAUSTED",
          replayed: false,
          outcome: null,
          changed_count: 0,
          outcome_count: 0,
        },
      };

      return result;
    },
  });
  const first = transportBegin(value.store, commandId, receipt);
  const second = assert.rejects(
    transportBegin(value.store, secondCommandId, secondReceipt),
    rejected("not_started", "OVERLOADED"),
  );

  assert.deepEqual(await first, receipt);
  await second;
  assert.equal(value.store.healthy, true);
  assert.deepEqual(value.releases, [false]);
});

void test("pair lost acknowledgement retains both outcomes as uncertain without a second SQL dispatch", async (t) => {
  const value = await fixture(t, {
    failOperation: true,
    failure: new Error("PRIVATE_CUT_AFTER_DISPATCH"),
  });
  const failures = [
    assert.rejects(
      transportBegin(value.store, commandId, receipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    ),
    assert.rejects(
      transportBegin(value.store, secondCommandId, secondReceipt),
      rejected("uncertain", "CONTROL_UNAVAILABLE"),
    ),
  ];
  await Promise.all(failures);

  assert.deepEqual(value.calls, ["pqe_control_write_pair_v4_begin_begin"]);
  assert.deepEqual(value.releases, [true]);
  assert.equal(value.store.healthy, false);
});

void test("expiry after physical checkout excludes only the expired write before SQL dispatch", async (t) => {
  const value = await fixture(t, { reply: pairedReplies });
  const clock = new ManualClock();
  const entered = latch();
  const release = latch();
  t.mock.method(FencedPostgresPool.prototype, "connect", async () => {
    entered.release();
    await release.promise;

    return value.client;
  });
  const body = { kind: "begin" as const, commandId, body: receipt };
  const first = assert.rejects(
    value.store.dispatchAuthenticatedOperation(token, body, "a".repeat(64), {
      clock,
      deadlineAtMs: 10,
      signal: new AbortController().signal,
    }),
    rejected("not_started", "OVERLOADED"),
  );
  const second = value.store.dispatchAuthenticatedOperation(
    token,
    { ...body, commandId: secondCommandId, body: secondReceipt },
    "a".repeat(64),
    {
      clock,
      deadlineAtMs: 100,
      signal: new AbortController().signal,
    },
  );
  await entered.promise;
  clock.advance(10);
  release.release();
  await first;
  assert.deepEqual(await second, secondReceipt);
  assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
  assert.deepEqual(value.releases, [false]);
  assert.equal(value.store.healthy, true);
  assert.equal(value.store.diagnostics().writes.paired, 0);
});

void test("direct infrastructure-owner calls keep independent physical command admission", async (t) => {
  const value = await fixture(t, { reply: pairedReplies });
  const result = await Promise.all([
    value.store.begin(token, commandId, receipt),
    value.store.begin(token, secondCommandId, secondReceipt),
  ]);

  assert.deepEqual(result, [receipt, secondReceipt]);
  assert.equal(value.checkouts(), 2);
  assert.deepEqual(value.calls, [
    "pqe_control_operation_begin_v8",
    "pqe_control_operation_begin_v8",
  ]);
  assert.deepEqual(value.releases, [false, false]);
  assert.equal(value.store.diagnostics().writes.paired, 0);
});

void test("actual store records expired checkout preparation independently of an eligible companion", async (t) => {
  const value = await fixture(t, { reply: pairedReplies });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const clock = new ManualClock();
  const entered = latch();
  const release = latch();
  t.mock.method(FencedPostgresPool.prototype, "connect", async () => {
    entered.release();
    await release.promise;

    return value.client;
  });
  const body = { kind: "begin" as const, commandId, body: receipt };
  const expired = assert.rejects(
    value.store.dispatchAuthenticatedOperation(token, body, "a".repeat(64), {
      clock,
      deadlineAtMs: 10,
      signal: new AbortController().signal,
    }),
    rejected("not_started", "OVERLOADED"),
  );
  const eligible = value.store.dispatchAuthenticatedOperation(
    token,
    { ...body, commandId: secondCommandId, body: secondReceipt },
    "a".repeat(64),
    { clock, deadlineAtMs: 100, signal: new AbortController().signal },
  );

  // A ready pair enters checkout without advancing the fallback timer.
  now = 15;
  await entered.promise;
  now = 215;
  clock.advance(10);
  release.release();
  await expired;
  assert.deepEqual(await eligible, secondReceipt);

  const preparation = value.store.diagnostics().writes.preparation;
  assert.deepEqual(preparation.firstSlow, {
    commandId,
    admission: "rejected",
    batchMs: 0,
    microtaskMs: 15,
    checkoutMs: 200,
    totalMs: 215,
  });
  assert.equal(preparation.observed, 2);
  assert.equal(preparation.unobserved, 0);
  assert.deepEqual(value.calls, ["pqe_control_operation_begin_v8"]);
  assert.deepEqual(value.releases, [false]);
  assert.equal(value.store.healthy, true);
});
