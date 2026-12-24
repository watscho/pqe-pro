import assert from "node:assert/strict";
import test from "node:test";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { ROOT_CONTEXT, SpanStatusCode, trace, type Context, type Span } from "@opentelemetry/api";
import { z } from "zod";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import {
  GenericQueryEngine,
  type EngineOptions,
} from "../src/execution/application/generic-engine.ts";
import type {
  OperationAuthority,
  SourceAdapter,
  TelemetryPhase,
} from "../src/execution/application/generic-contracts.ts";
import { referencePolicy } from "../src/execution/domain/query-model.ts";
import { phaseRecordSchema } from "../src/telemetry/phase.ts";
import { openTelemetryTracing } from "../src/exports/telemetry.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { writeBounded } from "../src/execution/presentation/node/node-exchange.ts";
import { deferred, ManualClock, flush } from "./helpers.ts";

function fixture(throwObserver = false, localUnknown = false, tracing?: EngineOptions["tracing"]) {
  const clock = new ManualClock();
  const group = deferred<unknown>();
  const physical = deferred<{ state: "settled"; unknownRemoteOutcomes: number }>();
  const calls: string[] = [];
  const grants: string[] = [];
  const phases: TelemetryPhase[] = [];
  const contract = defineContract({
    id: "instrumentation.v1",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { details: z.strictObject({ title: z.string() }) },
  });
  const query = defineQuery({
    contract,
    policy: referencePolicy,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize() {
      return null;
    },
    pageSize: () => 1,
    root: {
      source: "data",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        return await context.call(
          "data",
          "root",
          z.strictObject({
            items: z.array(z.strictObject({ id: z.string() })),
            pageInfo: z.strictObject({ hasNextPage: z.literal(false), endCursor: z.null() }),
          }),
        );
      },
    },
    groups: {
      details: {
        source: "data",
        timeoutMs: 500,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load(_args, context) {
          return await context.call(
            "data",
            "group",
            z.array(
              z.strictObject({
                id: z.string(),
                result: z.strictObject({
                  status: z.literal("ready"),
                  value: z.strictObject({ title: z.string() }),
                }),
              }),
            ),
          );
        },
      },
    },
  });
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      grants.push(context.kind);
      return { operationId: context.operationId, sourceId, generation: "generation" };
    },
    async acquired() {
      /* No external resource in the pure test. */
    },
    async settle() {
      /* The original settlement promise owns capacity. */
    },
  };
  const adapter: SourceAdapter = {
    id: "data",
    kind: localUnknown ? "http" : "postgres",
    capacityScope: localUnknown ? "local_io" : "local_and_remote",
    capacity: 2,
    rootReserve: 1,
    maxQueuedTasks: 2,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start(input) {
      calls.push(input === "root" ? "root" : "group");
      return {
        result:
          input === "root"
            ? Promise.resolve({
                items: [{ id: "item-1" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              })
            : group.promise,
        settled:
          input === "root"
            ? Promise.resolve({ state: "settled", unknownRemoteOutcomes: 0 })
            : physical.promise,
        cancel() {
          /* Original promises remain under explicit test control. */
        },
      };
    },
  };
  const engine = new GenericQueryEngine({
    ...(tracing && { tracing }),
    registry: new QueryRegistry([query]),
    sources: [adapter],
    clock,
    authority,
    encoder: ndjsonEncoder(),
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId: "tenant", principalId: null, authScopeVersion: "v1", context: null };
      },
    },
    telemetry: {
      emit() {
        /* Only phase ordering is inspected. */
      },
      phase(event) {
        phases.push(event);
        if (throwObserver) {
          throw new Error("observer failed");
        }
      },
    },
  });
  const handle = engine.execute({
    requestId: "request-1",
    async readRequest() {
      return { protocolVersion: 1, query: contract.id, input: {}, defer: ["details"] };
    },
  });
  return { engine, handle, group, physical, clock, calls, grants, phases };
}

function traceRecorder(throwAt?: "start" | "parent" | "attributes" | "end") {
  const ambient = trace.wrapSpanContext({
    traceId: "a".repeat(32),
    spanId: "a".repeat(16),
    traceFlags: 1,
  });
  const active = trace.setSpan(ROOT_CONTEXT, ambient);
  const spans: {
    name: string;
    span: Span;
    parent: Span | undefined;
    attributes: Record<string, string>;
    status: SpanStatusCode | undefined;
    ends: number;
  }[] = [];
  const tracing = openTelemetryTracing({
    tracer: {
      startSpan(
        name: string,
        options: { attributes: Readonly<Record<string, string>> },
        parent: Context,
      ) {
        if (throwAt === "start") {
          throw new Error("host failure");
        }
        const span = trace.wrapSpanContext(ambient.spanContext());
        const record = {
          name,
          span,
          parent: trace.getSpan(parent),
          attributes: { ...options.attributes },
          status: undefined as SpanStatusCode | undefined,
          ends: 0,
        };
        span.setAttribute = (key, value) => {
          if (throwAt === "attributes") {
            throw new Error("host failure");
          }
          assert.equal(typeof value, "string");
          record.attributes[key] = String(value);
          return span;
        };
        span.setStatus = ({ code }) => {
          record.status = code;
          return span;
        };
        span.end = () => {
          record.ends++;
          if (throwAt === "end") {
            throw new Error("host failure");
          }
        };
        spans.push(record);
        return span;
      },
    },
    context: { active: () => active },
    trace: {
      setSpan(context: Context, span: Span) {
        if (throwAt === "parent") {
          throw new Error("host failure");
        }
        return trace.setSpan(context, span);
      },
    },
  });
  return { tracing, spans, ambient };
}

await test("OpenTelemetry traces link an execution and source calls and export only bounded attributes", async () => {
  const recorder = traceRecorder();
  const { handle, group, physical, engine } = fixture(false, false, recorder.tracing);
  const events = handle.events[Symbol.asyncIterator]();
  assert.equal((await events.next()).value?.event.type, "initial");
  await flush();
  const [request, root, optional] = recorder.spans;
  assert.ok(request && root && optional);
  assert.equal(recorder.spans.length, 3);
  assert.equal(request.name, "pqe.execution");
  assert.equal(request.parent, recorder.ambient);
  assert.equal(root.parent, request.span);
  assert.equal(optional.parent, request.span);
  assert.equal(root.ends, 1);
  assert.equal(optional.ends, 0);
  assert.equal(request.ends, 0);

  group.resolve([{ id: "item-1", result: { status: "ready", value: { title: "Ready" } } }]);
  await flush();
  assert.equal(optional.ends, 0);
  assert.equal(engine.sources.snapshot()[0]?.active, 1);
  physical.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
  while (!(await events.next()).done) {
    // Drain the publication before acknowledging the transport.
  }
  assert.equal((await handle.finished).status, "full");
  assert.equal(request.ends, 0);
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.deepEqual(
    recorder.spans.map(({ ends }) => ends),
    [1, 1, 1],
  );
  assert.deepEqual(request.attributes, {
    "pqe.execution.mode": "stream",
    "pqe.query.id": "instrumentation.v1",
    "pqe.execution.outcome": "full",
    "pqe.cleanup.disposition": "released",
  });
  for (const [source, kind] of [
    [root, "root"],
    [optional, "group"],
  ] as const) {
    assert.equal(source.name, "pqe.source.call");
    assert.deepEqual(source.attributes, {
      "pqe.source.id": "data",
      "pqe.task.kind": kind,
      "pqe.source.outcome": "success",
      "pqe.source.reason": "none",
    });
  }
});

await test("cancellation ends source tracing before physical settlement and reports quarantine separately", async () => {
  const recorder = traceRecorder();
  const { handle, group, physical, engine, clock } = fixture(false, false, recorder.tracing);
  const events = handle.events[Symbol.asyncIterator]();
  assert.equal((await events.next()).value?.event.type, "initial");
  await flush();
  handle.cancel("client_disconnected");
  assert.equal((await handle.finished).status, "cancelled");
  handle.transportClosed();
  const [request, , optional] = recorder.spans;
  assert.ok(request && optional);
  assert.equal(optional.ends, 1);
  assert.equal(optional.attributes["pqe.source.outcome"], "cancelled");
  assert.equal(engine.sources.snapshot()[0]?.active, 1);
  clock.advance(1001);
  assert.equal((await handle.cleanupDone).disposition, "quarantined");
  assert.equal(request.ends, 1);
  assert.equal(request.attributes["pqe.cleanup.disposition"], "quarantined");
  assert.equal(request.status, SpanStatusCode.ERROR);
  group.resolve([]);
  physical.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
  await flush();
  assert.equal(engine.owned, 0);
  assert.equal(optional.ends, 1);
  assert.equal(request.ends, 1);
});

await test("preinitial failure closes an execution span without exporting the unregistered query name", async () => {
  const recorder = traceRecorder();
  const { engine, handle } = fixture(false, false, recorder.tracing);
  const invalid = engine.execute({
    requestId: "another-request",
    deliveryMode: "aggregate",
    async readRequest() {
      return { protocolVersion: 1, query: "untrusted-query-name", input: {} };
    },
  });
  handle.transportClosed();
  await assert.rejects(invalid.events[Symbol.asyncIterator]().next(), { code: "QUERY_NOT_FOUND" });
  assert.equal((await invalid.finished).status, "preinitial_failed");
  invalid.transportClosed();
  await Promise.all([invalid.cleanupDone, handle.cleanupDone]);
  assert.equal(recorder.spans.length, 2);
  const invalidSpan = recorder.spans[1];
  assert.equal(invalidSpan?.parent, recorder.ambient);
  assert.equal(invalidSpan?.ends, 1);
  assert.equal(invalidSpan?.status, SpanStatusCode.ERROR);
  assert.deepEqual(invalidSpan?.attributes, {
    "pqe.execution.mode": "aggregate",
    "pqe.query.id": "unregistered",
    "pqe.execution.outcome": "preinitial_failed",
    "pqe.cleanup.disposition": "released",
  });
});

for (const stage of ["start", "parent", "attributes", "end"] as const) {
  await test(`OpenTelemetry ${stage} failure leaves query results and capacity ownership intact`, async () => {
    const recorder = traceRecorder(stage);
    const { handle, group, physical, engine } = fixture(false, false, recorder.tracing);
    const events = handle.events[Symbol.asyncIterator]();
    assert.equal((await events.next()).value?.event.type, "initial");
    group.resolve([{ id: "item-1", result: { status: "ready", value: { title: "Ready" } } }]);
    physical.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
    assert.equal((await events.next()).value?.event.type, "patch");
    assert.equal((await events.next()).value?.event.type, "complete");
    await events.next();
    assert.equal((await handle.finished).status, "full");
    handle.transportClosed();
    assert.equal((await handle.cleanupDone).disposition, "released");
    assert.equal(engine.owned, 0);
    assert.equal(recorder.spans.length, stage === "start" ? 0 : stage === "parent" ? 1 : 3);
    assert.ok(recorder.spans.every(({ ends }) => ends === 1));
  });
}

await test("phase observations preserve initial-first and original physical ownership even when every observer throws", async () => {
  const value = fixture(true);
  const iterator = value.handle.events[Symbol.asyncIterator]();
  const initial = await iterator.next();
  assert.equal(initial.value?.event.type, "initial");
  await flush();
  assert.deepEqual(value.calls, ["root", "group"]);
  assert.deepEqual(value.grants, ["root", "group"]);
  assert.equal(value.engine.sources.snapshot()[0]?.active, 1);
  const firstGroup = value.phases.findIndex(
    (event) => event.phase === "source_dispatch" && event.kind === "group",
  );
  const enqueue = value.phases.findIndex((event) => event.phase === "initial_enqueue");
  assert.ok(enqueue >= 0 && firstGroup > enqueue);
  value.group.resolve([{ id: "item-1", result: { status: "ready", value: { title: "Ready" } } }]);
  await flush();
  assert.equal(value.engine.sources.snapshot()[0]?.active, 1);
  value.physical.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
  assert.equal((await iterator.next()).value?.event.type, "patch");
  assert.equal((await iterator.next()).value?.event.type, "complete");
  await iterator.next();
  value.handle.transportClosed();
  assert.equal((await value.handle.cleanupDone).disposition, "released");
  assert.equal(value.engine.memory.used, 0);
  assert.equal(value.engine.owned, 0);
  assert.equal(value.phases.filter((event) => event.phase === "source_dispatch").length, 2);
  for (const phase of value.phases) {
    assert.ok(phaseRecordSchema.safeParse(phase).success);
  }
  assert.ok(
    value.phases.some(
      (event) => event.phase === "cell_outcome" && event.outcome === "ready" && event.amount === 1,
    ),
  );
  assert.ok(
    value.phases.some((event) => event.phase === "cleanup" && event.outcome === "released"),
  );
  assert.ok(
    value.phases
      .filter((event) => event.phase === "publication")
      .every((event) => event.amount > 0),
  );
});

await test("local-only unknown outcome increments once from original settlement without manufacturing physical debt", async () => {
  const value = fixture(false, true);
  const consume = (async () => {
    for await (const event of value.handle.events) {
      assert.ok(event.bytes.byteLength > 0);
      /* Consume every validated event. */
    }
  })();
  await flush();
  value.group.resolve([{ id: "item-1", result: { status: "ready", value: { title: "Ready" } } }]);
  value.physical.resolve({ state: "settled", unknownRemoteOutcomes: 1 });
  await consume;
  value.handle.transportClosed();
  await value.handle.cleanupDone;
  const source = value.engine.sources.snapshot()[0];
  assert.equal(source?.unknownRemoteOutcomes, 1);
  assert.equal(source.debt, 0);
  assert.equal(source.active, 0);
  assert.equal(value.phases.filter((event) => event.phase === "remote_unknown").length, 1);
});

await test("cleanup phase records quarantine and later release without changing missing-ack admission ownership", async () => {
  const value = fixture();
  const consume = (async () => {
    for await (const event of value.handle.events) {
      assert.ok(event.bytes.byteLength > 0);
      /* Deliberately leave transport acknowledgement pending. */
    }
  })();
  await flush();
  value.group.resolve([{ id: "item-1", result: { status: "ready", value: { title: "Ready" } } }]);
  value.physical.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
  await consume;
  await value.handle.finished;
  await flush();
  value.clock.advance(1001);
  await flush();
  assert.equal((await value.handle.cleanupDone).disposition, "quarantined");
  assert.equal(value.engine.quarantined, 1);
  assert.ok(
    value.phases.some((event) => event.phase === "cleanup" && event.reason === "transport_missing"),
  );
  value.handle.transportClosed();
  await flush();
  assert.equal(value.engine.owned, 0);
  assert.ok(
    value.phases.some((event) => event.phase === "late_cleanup" && event.outcome === "released"),
  );
});

await test("writer acceptance and observed buffered bytes cannot turn an observer throw into a failed write", async () => {
  const socket = new Socket();
  const message = new IncomingMessage(socket);
  const response = new ServerResponse(message);
  let observed = 0;
  let buffered = 0;
  try {
    const written = writeBounded(response, new Uint8Array(131072), 100, (record) => {
      observed += record.bytes;
      buffered = record.bufferedBytes;
      throw new Error("observer");
    });
    response.emit("drain");
    await written;
    assert.equal(observed, 131072);
    assert.ok(buffered >= 131072);
  } finally {
    response.destroy();
    socket.destroy();
  }
});
