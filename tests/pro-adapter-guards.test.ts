import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { z } from "zod";
import type {
  OperationAuthority,
  SourceAdapter,
  SourceContext,
} from "../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { SourceFacades } from "../src/execution/application/source-facade.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { HttpSource, statusSchema } from "../src/execution/infrastructure/http/source.ts";
import { PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { ownerRejectionCode } from "../src/execution/infrastructure/coordination/postgres-store.ts";
import { providerStatusSchema } from "../src/provider/domain/model.ts";
import { deferred, ManualClock } from "./helpers.ts";

const authority: OperationAuthority = {
  healthy: () => true,
  async begin(context, sourceId) {
    return { operationId: context.operationId, sourceId, generation: "generation" };
  },
  async acquired() {
    /* The guards under test refuse before any acquisition. */
  },
  async settle() {
    /* No operation reaches settlement. */
  },
};
function sourceContext(clock: ManualClock): SourceContext {
  return Object.freeze({
    ...callContext({
      requestId: "guard-request",
      operationId: "guard-operation",
      tenantId: "tenant",
      kind: "root",
      signal: new AbortController().signal,
      deadlineAtMs: 1000,
      clock,
    }),
    async acquired() {
      assert.fail("an oversized input never acquires");
    },
  });
}
function adapter(overrides: Partial<SourceAdapter> = {}): SourceAdapter {
  return {
    id: "data",
    kind: "http",
    capacity: 2,
    rootReserve: 1,
    maxQueuedTasks: 2,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    capacityScope: "local_io",
    start() {
      assert.fail("registration guards never start work");
    },
    ...overrides,
  };
}

function localHttpConfig() {
  return {
    id: "delivery",
    generation: randomUUID(),
    endpoint: "https://127.0.0.1:1",
    ca: "unit-certificate".repeat(8),
    token: "t".repeat(32),
    capacity: 2,
    rootReserve: 1,
    maxQueuedTasks: 2,
    maxDurationMs: 1500,
    maxBodyBytes: 65536,
    capacityScope: "local_io" as const,
  };
}

void test("HttpSource answers an oversized server-built input as INTERNAL_ERROR and sends nothing", async () => {
  const clock = new ManualClock();
  let encoded = 0;
  const source = new HttpSource(localHttpConfig(), clock, {
    encode(value) {
      encoded++;
      return { padded: "x".repeat(15400), value };
    },
    decode: (value) => value,
  });
  await source.verify();
  assert.equal(source.cancellation, "local_abort");
  assert.throws(() => source.start({ value: "x".repeat(16400) }, sourceContext(clock)), {
    code: "INTERNAL_ERROR",
  });
  assert.equal(encoded, 0);
  assert.throws(() => source.start({ value: "small" }, sourceContext(clock)), {
    code: "INTERNAL_ERROR",
  });
  assert.equal(encoded, 1);
  source.close();
});

void test("HTTP settlement releases the slot and abort listener before a caller observes it", async () => {
  const clock = new ManualClock();
  const source = new HttpSource(localHttpConfig(), clock);
  await source.verify();
  const acquired = deferred<undefined>();
  const context = { ...sourceContext(clock), acquired: () => acquired.promise };
  const operation = source.start({}, context);
  const rejected = assert.rejects(operation.result, /ACQUISITION_REFUSED/u);
  try {
    acquired.reject(new Error("ACQUISITION_REFUSED"));
    assert.equal(source.snapshot().active, 1);
    assert.equal(getEventListeners(context.signal, "abort").length, 1);
    assert.deepEqual(await operation.settled, { state: "settled", unknownRemoteOutcomes: 0 });
    assert.equal(source.snapshot().active, 0);
    assert.equal(getEventListeners(context.signal, "abort").length, 0);
    assert.equal(source.snapshot().businessRequests, 0);
  } finally {
    await rejected;
    source.close();
  }
});

void test("HTTP acquisition rejected without a reason cannot produce a decoded result", async () => {
  const clock = new ManualClock();
  let decodes = 0;
  const source = new HttpSource(localHttpConfig(), clock, {
    encode: (value) => value,
    decode(value) {
      decodes++;
      return value;
    },
  });
  await source.verify();
  const acquired = deferred<undefined>();
  const operation = source.start({}, { ...sourceContext(clock), acquired: () => acquired.promise });
  try {
    acquired.reject(undefined);
    await assert.rejects(operation.result, { code: "UPSTREAM_ERROR" });
    assert.equal(decodes, 0);
    assert.deepEqual(await operation.settled, { state: "settled", unknownRemoteOutcomes: 0 });
    assert.equal(source.snapshot().businessRequests, 0);
  } finally {
    source.close();
  }
});

void test("running and unknown provider statuses require a 64-hex operation ID in both schemas", () => {
  const operationId = "a".repeat(64);
  for (const schema of [statusSchema, providerStatusSchema]) {
    for (const state of ["running", "unknown"]) {
      assert.equal(schema.safeParse({ state, operationId }).success, true);
      for (const invalid of ["", "A".repeat(64), "a".repeat(63), "../../etc"]) {
        assert.equal(schema.safeParse({ state, operationId: invalid }).success, false);
      }
    }
  }
});

void test("a host adapter queue above 128 is INVALID_SOURCE_REGISTRATION", () => {
  const clock = new ManualClock();
  assert.ok(new SourceFacades([adapter({ maxQueuedTasks: 128 })], clock, authority));
  for (const maxQueuedTasks of [129, -1, 1.5]) {
    assert.throws(
      () => new SourceFacades([adapter({ maxQueuedTasks })], clock, authority),
      /INVALID_SOURCE_REGISTRATION/u,
    );
  }
});

void test("a SQL variant above the 64 KiB result cap is INVALID_SQL_VARIANT", () => {
  const clock = new ManualClock();
  const variant = (maxBytes: number) => ({
    id: "guard.variant",
    text: "SELECT 1 AS id",
    parameters: z.tuple([]),
    row: z.strictObject({ id: z.number() }),
    maxRows: 1,
    maxBytes,
  });
  const create = (maxBytes: number) =>
    new PostgresSource(
      {
        id: "data",
        serverId: randomUUID(),
        host: "127.0.0.1",
        port: 1,
        database: "pqe_pro_source",
        user: "pqe_pro_reader",
        password: "test-only-business-password",
        servername: "localhost",
        ca: "unit-certificate".repeat(8),
        expectedMajor: 17,
        rlsRelations: ["work.items"],
        generation: randomUUID(),
        capacity: 6,
        rootReserve: 2,
        maxQueuedTasks: 32,
        maxDurationMs: 1500,
        cleanupMs: 1000,
      },
      [variant(maxBytes)],
      new PhysicalOperations(authority, clock, randomUUID()),
    );
  assert.throws(() => create(65537), /INVALID_SQL_VARIANT/u);
  const accepted = create(65536);
  assert.equal(accepted.cancellation, "active_cancel");
  void accepted.close();
});

void test("owner-command failures are classified by exact message, unknown ones as CONTROL_REJECTED", () => {
  const cases: readonly [string, string][] = [
    ["STALE_AUTHORITY_EPOCH", "STALE_AUTHORITY_EPOCH"],
    ["GENERATION_SLOTS_EXHAUSTED", "OVERLOADED"],
    ["SOURCE_BUDGET_EXHAUSTED", "OVERLOADED"],
    ["SETTLEMENT_PROOF_BUDGET_EXHAUSTED", "OVERLOADED"],
    ["GENERATION_FENCED", "GENERATION_FENCED"],
    ["WORKER_BOOT_BINDING_CONFLICT", "GENERATION_FENCED"],
    ["GENERATION_TRANSITION_REJECTED", "GENERATION_FENCED"],
    ["FOREIGN_RUNTIME_RECEIPT", "CONTROL_REJECTED"],
    ["RETIREMENT_RACED_NEW_OPERATION", "CONTROL_REJECTED"],
    ["NEW_UNLISTED_EXHAUSTED", "CONTROL_REJECTED"],
    ["SOME_GENERATION_TEXT", "CONTROL_REJECTED"],
    ["toString", "CONTROL_REJECTED"],
  ];
  for (const [message, code] of cases) {
    assert.equal(ownerRejectionCode(new Error(message)), code, message);
  }
  assert.equal(ownerRejectionCode("GENERATION_FENCED"), "CONTROL_REJECTED");
});

void test("a Redis adapter cannot promise remote settlement", () => {
  assert.throws(
    () =>
      new SourceFacades(
        [adapter({ kind: "redis", capacityScope: "local_and_remote" })],
        new ManualClock(),
        authority,
      ),
    /INVALID_SOURCE_REGISTRATION/u,
  );
});
