// A bounded in-process workload for the generic engine. No network or database I/O.
import assert from "node:assert/strict";
import { setImmediate, setTimeout } from "node:timers/promises";
import { z } from "zod";
import {
  defineContract,
  defineQuery,
  executeSsr,
  GenericQueryEngine,
  QueryRegistry,
  referenceLimits,
  referencePolicy,
} from "../src/exports/server.ts";
import { ndjsonEncoder, systemClock } from "../src/exports/node.ts";

const mode = z.enum(["stream", "ssr"]).parse(process.argv[2]);
// "dense": small declared values that the loader extracts from much larger source rows.
const dense = z.enum(["maximal", "dense"]).default("maximal").parse(process.argv[3]) === "dense";
const pageSize = 50;
const defer = ["one", "two", "three", "four"];
const fields = {
  a: z.array(z.number()).length(200),
  b: z.array(z.number()).length(50),
  padding: z.string(),
};
const row = z.strictObject(fields);
const extracted = z.strictObject({ text: z.string() });
const value = dense ? extracted : row;
const base = value.extend({ id: z.string() });
const limits = dense
  ? { ...referenceLimits, maxBaseItemBytes: 256, maxGroupValueBytes: 128 }
  : referenceLimits;
const contract = defineContract({
  limits,
  id: "memory.profile.v1",
  input: z.null(),
  base,
  groups: Object.fromEntries(defer.map((name) => [name, value])),
});

// Rows with many small nodes. Fifty dense ones nearly fill the 64 KiB source response limit.
function payload(bytes, id) {
  const row = {
    ...(id === undefined ? {} : { id }),
    a: Array(200).fill(1),
    b: Array(50).fill(2),
    padding: "",
  };
  row.padding = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(row)));
  return row;
}

/** What the loader publishes of one source row: all of it, or text that fits the declared limit. */
function publish({ id, ...fields }, bytes) {
  const result = dense ? { text: fields.padding.padEnd(bytes, "x").slice(0, bytes) } : fields;
  return id === undefined ? result : { id, ...result };
}

const group = {
  source: "local",
  maxBatchSize: pageSize,
  maxBusinessCalls: 1,
  timeoutMs: 900,
  async load({ ids }, context) {
    const values = await context.call("local", { kind: "group" }, z.array(row));
    return ids.map((id, index) => ({
      id,
      result: { status: "ready", value: publish(values[index], 100) },
    }));
  },
};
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
  pageSize: () => pageSize,
  root: {
    source: "local",
    maxBusinessCalls: 1,
    timeoutMs: 700,
    async load(_input, context) {
      const schema = z.array(row.extend({ id: z.string() }));
      const rows = await context.call("local", { kind: "root" }, schema);
      return {
        items: rows.map((item) => publish(item, 200)),
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  },
  groups: Object.fromEntries(defer.map((name) => [name, group])),
});

function memory() {
  const { heapUsed, rss, external } = process.memoryUsage();
  return { heapUsed, rss, external };
}
let sampled = memory();
function sample() {
  const current = memory();
  for (const key of Object.keys(current)) {
    sampled[key] = Math.max(sampled[key], current[key]);
  }
}

const encoder = ndjsonEncoder();
const engine = new GenericQueryEngine({
  registry: new QueryRegistry([query]),
  clock: systemClock,
  encoder: {
    encode(event) {
      const bytes = encoder.encode(event);
      sample();
      return bytes;
    },
  },
  identity: {
    sources: [],
    maxBusinessCalls: 0,
    async resolve() {
      sample();
      return { tenantId: "profile", principalId: null, authScopeVersion: "1", context: null };
    },
  },
  telemetry: { emit() {} },
  authority: {
    healthy: () => true,
    async begin({ operationId }, sourceId) {
      return { operationId, sourceId, generation: "profile" };
    },
    async acquired() {},
    async settle() {},
  },
  sources: [
    {
      id: "local",
      kind: "http",
      capacityScope: "local_io",
      // Dense mode holds the source responses of every admitted request at the same time.
      capacity: dense ? 64 : 6,
      rootReserve: 2,
      maxQueuedTasks: dense ? 64 : 16,
      maxBatchSize: pageSize,
      maxDurationMs: referencePolicy.maxDurationMs,
      start({ kind }) {
        const rows = Array.from({ length: pageSize }, (_, i) =>
          kind === "root"
            ? payload(dense ? 1200 : limits.maxBaseItemBytes, String(i))
            : payload(dense ? 1200 : limits.maxGroupValueBytes),
        );
        sample();
        // Array creation is synchronous. Only the local hold of dense mode remains outstanding.
        const held = dense ? setTimeout(40).then(sample) : Promise.resolve();
        return {
          result: held.then(() => rows),
          settled: held.then(() => ({ state: "settled", unknownRemoteOutcomes: 0 })),
          cancel() {},
        };
      },
    },
  ],
});

function checkCompletion(completion) {
  assert.equal(completion?.status, "full");
  assert.equal(completion.summary.entities, pageSize);
  assert.equal(completion.summary.ready, pageSize * defer.length);
}

async function run(requestId) {
  const input = {
    requestId,
    async readRequest() {
      return { protocolVersion: 1, query: contract.id, input: null, defer };
    },
  };
  if (mode === "ssr") {
    const snapshot = await executeSsr(engine, contract, defer, input);
    sample();
    checkCompletion(snapshot.completion);
    return;
  }
  const handle = engine.execute(input);
  let completion;
  try {
    for await (const { event } of handle.events) {
      if (event.type === "complete") {
        completion = event;
      }
    }
  } finally {
    handle.transportClosed();
    assert.equal((await handle.cleanupDone).disposition, "released");
  }
  checkCompletion(completion);
  assert.equal((await handle.finished).status, "full");
}

async function quiescent() {
  await setImmediate();
  assert.equal(engine.owned, 0);
  assert.equal(engine.memory.used, 0);
  assert.equal(engine.preparations.active, 0);
  assert.equal(engine.executions.active, 0);
  assert.equal(engine.quarantined, 0);
  assert.equal(engine.sources.snapshot()[0].active, 0);
  globalThis.gc();
  return memory();
}

const plan = engine.memoryPlan({
  query: contract.id,
  pageSize,
  defer,
  deliveryMode: mode === "ssr" ? "aggregate" : "stream",
});
assert.ok(plan.maxExecutions > 0);
await run("warmup");
const baseline = await quiescent();
sampled = { ...baseline };
const results = await Promise.allSettled(
  Array.from({ length: plan.maxExecutions }, (_, i) => run(`measured-${i}`)),
);
const afterGc = await quiescent();
const logical = engine.memory.snapshot();
const failures = results.filter((r) => r.status === "rejected");
console.log(
  JSON.stringify({
    node: process.version,
    mode,
    values: dense ? "dense" : "maximal",
    pageSize,
    groups: defer.length,
    requests: results.length,
    failed: failures.length,
    plan,
    logical,
    processBytes: { baseline, sampled, afterGc },
  }),
);
if (failures.length) {
  throw new AggregateError(
    failures.map((r) => r.reason),
    "MEMORY_PROFILE_INCOMPLETE",
  );
}
assert.equal(logical.peakBytes, plan.executionBytes * plan.maxExecutions);
// Samples can miss a peak, so this can refute the reservation but never prove it.
assert.ok(sampled.heapUsed - baseline.heapUsed <= logical.peakBytes, "HEAP_ABOVE_RESERVATION");
