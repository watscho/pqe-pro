import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { AdmissionError } from "../src/execution/application/admission.ts";
import {
  GenericQueryEngine,
  referenceEngineLimits,
  type ExecutionHandle,
  type ExecutionInput,
} from "../src/execution/application/generic-engine.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceAdapter,
  SourceSettlement,
  TelemetryPhase,
} from "../src/execution/application/generic-contracts.ts";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import { referencePolicy } from "../src/execution/domain/query-model.ts";
import { publicProblem } from "../src/execution/presentation/node/problem.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const base = z.strictObject({ id: z.string() });
const contract = defineContract({
  id: "deadline.list.v1",
  input: z.null(),
  base,
  groups: {},
});
const page = z.strictObject({
  items: z.array(base),
  pageInfo: z.strictObject({ endCursor: z.null(), hasNextPage: z.literal(false) }),
});
const sourceInput = z.strictObject({ kind: z.enum(["authorization", "root"]) });
const settled: SourceSettlement = Object.freeze({ state: "settled", unknownRemoteOutcomes: 0 });
const envelope = { protocolVersion: 1, query: contract.id, input: null, defer: [] };
type PreparationStage = "request" | "identity" | "authorization" | "handoff";

function harness(
  options: {
    readonly expireAt?: PreparationStage;
    readonly authorizationSource?: boolean;
    readonly begin?: Promise<undefined>;
    readonly settle?: Promise<undefined>;
    readonly root?: Promise<unknown>;
    readonly memoryBytes?: number;
    readonly identityElapsedMs?: number;
    readonly executionQueue?: number;
  } = {},
) {
  const clock = new ManualClock();
  const starts: string[] = [];
  const intents: string[] = [];
  const settlements: string[] = [];
  const phases: TelemetryPhase[] = [];
  let identityCalls = 0;
  const expire = (stage: PreparationStage, context: CallContext) => {
    if (options.expireAt === stage) {
      // Advance monotonic time while deliberately withholding scheduled callbacks.
      clock.value = referenceEngineLimits.preparationTimeoutMs + 1;
      if (stage !== "handoff") {
        context.throwIfExpired();
      }
    }
  };
  const source: SourceAdapter = {
    id: "data",
    kind: "postgres",
    capacityScope: "local_and_remote",
    capacity: 2,
    rootReserve: 1,
    maxQueuedTasks: 0,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start(raw) {
      const input = sourceInput.parse(raw);
      starts.push(input.kind);
      const result =
        input.kind === "authorization"
          ? Promise.resolve(null)
          : (options.root ??
            Promise.resolve({
              items: [{ id: "item-1" }],
              pageInfo: { endCursor: null, hasNextPage: false },
            }));
      return {
        result,
        settled: result.then(
          () => settled,
          () => settled,
        ),
        cancel() {
          // The independently owned result and settlement remain observable.
        },
      };
    },
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      intents.push(context.operationId);
      if (options.begin) {
        await options.begin;
      }
      return { operationId: context.operationId, sourceId, generation: "generation-1" };
    },
    async acquired() {
      // This fixture owns no native resource identity.
    },
    async settle(receipt) {
      settlements.push(receipt.operationId);
      if (options.settle) {
        await options.settle;
      }
    },
  };
  const query = defineQuery({
    contract,
    policy: referencePolicy,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: options.authorizationSource ? [source.id] : [],
    authorizationMaxBusinessCalls: options.authorizationSource ? 1 : 0,
    async authorize(_request, context) {
      if (options.authorizationSource) {
        await context.call(source.id, { kind: "authorization" }, z.null());
      }
      expire("authorization", context);
      expire("handoff", context);
      return null;
    },
    pageSize: () => 1,
    root: {
      source: source.id,
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        return await context.call(source.id, { kind: "root" }, page);
      },
    },
    groups: {},
  });
  const engine = new GenericQueryEngine({
    encoder: ndjsonEncoder(),
    registry: new QueryRegistry([query]),
    clock,
    sources: [source],
    authority,
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve(context) {
        identityCalls++;
        clock.value += options.identityElapsedMs ?? 0;
        expire("identity", context);
        return {
          tenantId: "tenant-a",
          principalId: "actor-a",
          authScopeVersion: "v1",
          context: null,
        };
      },
    },
    telemetry: {
      phase(record) {
        phases.push(record);
      },
      emit() {
        // Assertions observe ownership through the actual engine and ports.
      },
    },
    limits: {
      ...referenceEngineLimits,
      preparations: 1,
      executions: 1,
      executionQueue: options.executionQueue ?? 0,
      memoryBytes: options.memoryBytes ?? referenceEngineLimits.memoryBytes,
    },
  });
  const execute = (input: Partial<ExecutionInput> = {}) =>
    engine.execute({
      requestId: "deadline-request",
      async readRequest(context) {
        expire("request", context);
        return envelope;
      },
      ...input,
    });
  return {
    engine,
    clock,
    starts,
    intents,
    settlements,
    phases,
    execute,
    identityCalls: () => identityCalls,
  };
}

async function consume(handle: ExecutionHandle) {
  for await (const row of handle.events) {
    assert.ok(row.bytes.byteLength > 0);
  }
}

function expectFailure(handle: ExecutionHandle, code: string, publicCode?: string) {
  return assert.rejects(consume(handle), (error: unknown) => {
    assert.ok(error instanceof TaskFailure || error instanceof AdmissionError);
    assert.equal(error.code, code);
    if (publicCode) {
      const problem = publicProblem(error, "deadline-request");
      assert.equal(problem.status, 504);
      assert.equal(problem.code, publicCode);
    }
    return true;
  });
}

async function assertReleased(run: ReturnType<typeof harness>, handle: ExecutionHandle) {
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.preparations.active, 0);
  assert.equal(run.engine.executions.active, 0);
  assert.equal(run.engine.memory.used, 0);
  assert.equal(run.engine.sources.snapshot()[0]?.active, 0);
}

for (const stage of ["request", "identity", "authorization", "handoff"] as const) {
  void test(`expired ${stage} preparation returns PREPARATION_TIMEOUT before its timer callback`, async () => {
    const run = harness({ expireAt: stage });
    const handle = run.execute();
    await expectFailure(handle, "PREPARATION_TIMEOUT", "PREPARATION_TIMEOUT");
    assert.equal((await handle.finished).initialAccepted, false);
    assert.deepEqual(run.starts, []);
    assert.deepEqual(run.intents, []);
    assert.equal(run.engine.executions.active, 0);
    await assertReleased(run, handle);
  });
}

void test("late preparation intent acknowledgement starts no business work and retains ownership through settlement", async () => {
  const begin = deferred<undefined>();
  const settle = deferred<undefined>();
  const run = harness({ authorizationSource: true, begin: begin.promise, settle: settle.promise });
  const handle = run.execute();
  const failure = expectFailure(handle, "PREPARATION_TIMEOUT", "PREPARATION_TIMEOUT");
  let cleanupFinished = false;
  void handle.cleanupDone.then(() => {
    cleanupFinished = true;
  });
  await flush();
  assert.equal(run.intents.length, 1);
  assert.deepEqual(run.starts, []);
  run.clock.value = referenceEngineLimits.preparationTimeoutMs + 1;
  begin.resolve(undefined);
  await flush();
  assert.equal(run.settlements.length, 1);
  assert.deepEqual(run.starts, []);
  assert.equal(run.engine.preparations.active, 1);
  assert.equal(run.engine.executions.active, 0);
  assert.equal(run.engine.sources.snapshot()[0]?.active, 1);
  assert.equal(cleanupFinished, false);
  settle.resolve(undefined);
  await failure;
  assert.equal((await handle.finished).initialAccepted, false);
  await assertReleased(run, handle);
});

void test("preparation timeout keeps the original reader owned until its late result settles", async () => {
  const reader = deferred<unknown>();
  const run = harness();
  const handle = run.execute({ readRequest: async () => await reader.promise });
  const failure = expectFailure(handle, "PREPARATION_TIMEOUT", "PREPARATION_TIMEOUT");
  await flush();
  run.clock.advance(referenceEngineLimits.preparationTimeoutMs);
  await failure;
  handle.transportClosed();
  await flush();
  assert.equal(run.engine.preparations.active, 1);
  assert.equal(run.engine.owned, 1);
  assert.equal(run.identityCalls(), 0);
  assert.deepEqual(run.starts, []);
  reader.resolve(envelope);
  await assertReleased(run, handle);
  assert.equal(run.identityCalls(), 0);
});

void test("an existing preparation cancellation keeps its reason after the monotonic deadline", async () => {
  const controller = new AbortController();
  const run = harness();
  const handle = run.execute({
    signal: controller.signal,
    async readRequest(context) {
      run.clock.value = referenceEngineLimits.preparationTimeoutMs + 1;
      controller.abort();
      context.throwIfExpired();
      return envelope;
    },
  });
  await expectFailure(handle, "CANCELLED");
  assert.deepEqual(run.starts, []);
  await assertReleased(run, handle);
});

void test("preparation memory overload keeps its original rejection", async () => {
  const run = harness({ memoryBytes: 1 });
  const handle = run.execute();
  await assert.rejects(consume(handle), (error: unknown) => {
    assert.ok(error instanceof AdmissionError);
    assert.equal(error.code, "OVERLOADED");
    assert.equal(publicProblem(error, "deadline-request").status, 503);
    return true;
  });
  assert.equal(run.identityCalls(), 0);
  assert.deepEqual(run.starts, []);
  await assertReleased(run, handle);
});

void test("a root deadline before the total deadline is ROOT_TIMEOUT inside and outside", async () => {
  const root = deferred<unknown>();
  const run = harness({ root: root.promise });
  const handle = run.execute();
  // §9.4: the root deadline (700 ms) is earlier than the total deadline, so the outcome is the
  // root's own timeout; the source still saw the DEADLINE_EXCEEDED abort it classifies.
  const failure = expectFailure(handle, "ROOT_TIMEOUT", "ROOT_TIMEOUT");
  await flush();
  assert.deepEqual(run.starts, ["root"]);
  run.clock.value = 701;
  root.resolve({ items: [{ id: "item-1" }], pageInfo: { endCursor: null, hasNextPage: false } });
  await failure;
  await assertReleased(run, handle);
});

for (const [cancel, reason] of [
  ["client_disconnected", "client_closed"],
  ["consumer_closed", "client_closed"],
  ["write_failed", "write_failed"],
  ["internal_error", "internal_error"],
] as const) {
  void test(`a ${cancel} cancellation reaches telemetry as ${reason} and stays CANCELLED`, async () => {
    const root = deferred<unknown>();
    const run = harness({ root: root.promise });
    const handle = run.execute();
    const failure = expectFailure(handle, "CANCELLED");
    await flush();
    assert.deepEqual(run.starts, ["root"]);
    handle.cancel(cancel);
    await failure;
    root.resolve({ items: [], pageInfo: { endCursor: null, hasNextPage: false } });
    await assertReleased(run, handle);
    const loader = run.phases.find((record) => record.phase === "loader" && record.kind === "root");
    assert.equal(loader?.outcome, "cancelled");
    assert.equal(loader.reason, reason);
  });
}

void test("envelope and identity timing separates monotonic preparation work without extra calls", async () => {
  const run = harness({ identityElapsedMs: 23 });
  const handle = run.execute({
    async readRequest() {
      run.clock.value += 17;
      return envelope;
    },
  });

  await consume(handle);
  await assertReleased(run, handle);

  assert.equal(run.identityCalls(), 1);
  assert.deepEqual(run.starts, ["root"]);
  assert.equal(run.phases.find((record) => record.phase === "preparation_envelope")?.elapsedMs, 17);
  assert.equal(run.phases.find((record) => record.phase === "preparation_identity")?.elapsedMs, 23);
  assert.equal(run.phases.find((record) => record.phase === "preparation")?.elapsedMs, 40);
});

for (const stage of ["request", "identity"] as const) {
  void test(`expired ${stage} records only its bounded failed preparation phase before cleanup`, async () => {
    const run = harness({ expireAt: stage });
    const handle = run.execute();

    await expectFailure(handle, "PREPARATION_TIMEOUT");
    await assertReleased(run, handle);

    const phase = stage === "request" ? "preparation_envelope" : "preparation_identity";
    const record = run.phases.find((value) => value.phase === phase);
    assert.ok(record);
    assert.equal(record.kind, "request");
    assert.equal(record.outcome, "failed");
    assert.equal(record.reason, "deadline");
    assert.equal(record.elapsedMs, referenceEngineLimits.preparationTimeoutMs + 1);
    assert.deepEqual(run.starts, []);
    assert.deepEqual(run.intents, []);
  });
}

async function saturatedExecution() {
  const root = deferred<unknown>();
  const run = harness({ root: root.promise, executionQueue: 1 });
  const holder = run.execute({ requestId: "holder-request" });
  const holderDone = consume(holder);
  await flush();
  assert.deepEqual(run.starts, ["root"]);
  assert.equal(run.engine.executions.active, 1);
  const release = async (waiting: ExecutionHandle) => {
    root.resolve({ items: [{ id: "item-1" }], pageInfo: { endCursor: null, hasNextPage: false } });
    await holderDone;
    holder.transportClosed();
    waiting.transportClosed();
    assert.equal((await holder.cleanupDone).disposition, "released");
    assert.equal((await waiting.cleanupDone).disposition, "released");
    assert.equal(run.engine.owned, 0);
    assert.equal(run.engine.preparations.active, 0);
    assert.equal(run.engine.executions.active, 0);
    assert.equal(run.engine.memory.used, 0);
  };
  return { run, release };
}

void test("an execution-admission wait beyond the admission timeout returns 503 OVERLOADED", async () => {
  const { run, release } = await saturatedExecution();
  const waiting = run.execute();
  const failure = assert.rejects(consume(waiting), (error: unknown) => {
    assert.ok(error instanceof AdmissionError);
    assert.equal(error.code, "OVERLOADED");
    const problem = publicProblem(error, "deadline-request");
    assert.equal(problem.status, 503);
    assert.equal(problem.code, "OVERLOADED");
    return true;
  });
  await flush();
  assert.equal(run.engine.executions.queued, 1);
  run.clock.advance(referencePolicy.admissionTimeoutMs);
  await failure;
  assert.equal((await waiting.finished).initialAccepted, false);
  assert.deepEqual(run.starts, ["root"]);
  const admission = run.phases.find(
    (record) => record.phase === "execution_admission" && record.outcome !== "success",
  );
  assert.ok(admission);
  assert.equal(admission.outcome, "rejected");
  assert.equal(admission.reason, "overloaded");
  await release(waiting);
});

void test("a preparation deadline reached during the execution-admission wait returns 504 PREPARATION_TIMEOUT", async () => {
  const { run, release } = await saturatedExecution();
  const preparationUsedMs = referenceEngineLimits.preparationTimeoutMs - 10;
  assert.ok(
    preparationUsedMs + referencePolicy.admissionTimeoutMs >
      referenceEngineLimits.preparationTimeoutMs,
  );
  const waiting = run.execute({
    async readRequest() {
      run.clock.value += preparationUsedMs;
      return envelope;
    },
  });
  const failure = expectFailure(waiting, "PREPARATION_TIMEOUT", "PREPARATION_TIMEOUT");
  await flush();
  assert.equal(run.engine.executions.queued, 1);
  run.clock.advance(11);
  await failure;
  assert.equal((await waiting.finished).initialAccepted, false);
  assert.deepEqual(run.starts, ["root"]);
  await release(waiting);
});

void test("a request deeper than eight levels or above the node limit is INVALID_REQUEST before identity", async () => {
  // The envelope is depth 0 and its input depth 1, so eight wrappers put the innermost value at nine.
  let deep: unknown = null;
  for (let wrapper = 0; wrapper < 8; wrapper++) {
    deep = [deep];
  }
  const wide = Array.from({ length: 50 }, () =>
    Array.from({ length: 2 }, () => Array.from({ length: 50 }, () => 0)),
  );
  for (const input of [deep, wide]) {
    const run = harness();
    const handle = run.execute({
      async readRequest() {
        return { ...envelope, input };
      },
    });
    await assert.rejects(consume(handle), (error: unknown) => {
      const problem = publicProblem(error, "deadline-request");
      assert.equal(problem.status, 400);
      assert.equal(problem.code, "INVALID_REQUEST");
      return true;
    });
    assert.equal(run.identityCalls(), 0);
    assert.deepEqual(run.starts, []);
    await assertReleased(run, handle);
  }
});
