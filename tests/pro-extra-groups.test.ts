import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { FairAdmission } from "../src/execution/application/admission.ts";
import {
  GenericQueryEngine,
  referenceEngineLimits,
} from "../src/execution/application/generic-engine.ts";
import { GroupScheduler } from "../src/execution/application/group-scheduler.ts";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import type { SourceAdapter } from "../src/execution/application/generic-contracts.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import type { ExecutionPolicy } from "../src/execution/domain/query-model.ts";
import type { QueryMode } from "../src/execution/domain/query-modes.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import type { ProgressiveEvent } from "../src/protocol/progressive.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const names = ["a", "b", "c", "d"] as const;
type Name = (typeof names)[number];
const value = z.strictObject({ text: z.string() });

async function settle() {
  for (let turn = 0; turn < 12; turn++) {
    await flush();
  }
}
/** Deterministic numbers between 0 and 1. */
function random(seed: number) {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

interface SourceState {
  readonly source: SourceAdapter;
  /** The groups whose calls have started, in order. */
  readonly calls: string[];
  finish(name: string): Promise<void>;
  /** From now on every call fails, or works again. */
  fail(broken: boolean): void;
}
function sourceOf(id: string, changes: Partial<SourceAdapter> = {}): SourceState {
  const calls: string[] = [];
  const work = new Map<string, (() => void)[]>();
  let broken = false;
  return {
    calls,
    fail(next) {
      broken = next;
    },
    async finish(name) {
      for (const end of work.get(name) ?? []) {
        end();
      }
      await settle();
    },
    source: {
      id,
      kind: "http",
      capacityScope: "local_io",
      capacity: 8,
      rootReserve: 2,
      maxQueuedTasks: 32,
      maxBatchSize: 50,
      maxDurationMs: 1500,
      start(input) {
        const name = String(input);
        calls.push(name);
        const done = deferred<undefined>();
        const end = () => {
          done.resolve(undefined);
        };
        work.set(name, [...(work.get(name) ?? []), end]);
        return {
          result: done.promise.then(() => {
            if (broken) {
              throw new SourceFailure("server", "UPSTREAM_ERROR");
            }
            return null;
          }),
          settled: done.promise.then(() => ({
            state: "settled" as const,
            unknownRemoteOutcomes: 0,
          })),
          cancel: end,
        };
      },
      ...changes,
    },
  };
}

interface Options {
  readonly mode?: QueryMode;
  readonly policy?: Partial<ExecutionPolicy>;
  readonly sources?: readonly SourceState[];
  readonly sourceOf?: Partial<Record<Name, string>>;
  readonly rows?: number;
  /** Characters of every row, to make the first event large. */
  readonly padding?: number;
  /** Lets a loader wait before it calls its source. */
  readonly beforeCall?: (name: Name) => Promise<unknown> | undefined;
}
function harness(options: Options = {}) {
  const { mode = "page", policy, rows = 2, sources = [sourceOf("data")] } = options;
  const clock = new ManualClock();
  const contract = defineContract({
    id: "groups.v1",
    mode,
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string(), text: z.string() }),
    groups: { a: value, b: value, c: value, d: value },
    ...(rows > 18 ? { limits: { maxPageSize: rows } } : {}),
  });
  const started: Name[] = [];
  const group = (name: Name) => {
    const source = options.sourceOf?.[name] ?? "data";
    return {
      source,
      timeoutMs: 700,
      async load(
        { ids }: { readonly ids: readonly string[] },
        context: {
          call<T>(source: string, input: unknown, schema: { parse(value: unknown): T }): Promise<T>;
        },
      ) {
        started.push(name);
        await options.beforeCall?.(name);
        await context.call(source, name, z.null());
        return ids.map((id) => ({
          id,
          result: { status: "ready" as const, value: { text: name } },
        }));
      },
    };
  };
  const query = defineQuery({
    contract,
    enrichment: true,
    ...(policy ? { policy } : {}),
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorize: async () => null,
    ...(mode === "enrich"
      ? {}
      : {
          root: {
            source: "data",
            load: async () => ({
              items: Array.from({ length: rows }, (_, row) => ({
                id: `row-${row}`,
                text: "x".repeat(options.padding ?? 0),
              })),
              pageInfo: { endCursor: null, hasNextPage: false },
            }),
          },
        }),
    groups: { a: group("a"), b: group("b"), c: group("c"), d: group("d") },
  });
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    clock,
    encoder: ndjsonEncoder(),
    sources: sources.map(({ source }) => source),
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId: "tenant", principalId: null, authScopeVersion: "1", context: null };
      },
    },
    authority: {
      healthy: () => true,
      async begin(context, sourceId) {
        return { operationId: context.operationId, sourceId, generation: "component" };
      },
      async acquired() {
        /* The sources of this suite own nothing remote. */
      },
      async settle() {
        /* The sources of this suite own nothing remote. */
      },
    },
    telemetry: {
      emit() {
        /* The events carry the outcome. */
      },
    },
    limits: referenceEngineLimits,
  });
  const input = (body: Readonly<Record<string, unknown>>) => ({
    requestId: "request",
    readRequest: () =>
      Promise.resolve({
        protocolVersion: 1,
        query: contract.id,
        input: {},
        defer: names,
        ...body,
      }),
  });
  async function stream(reading: Promise<unknown> = Promise.resolve()) {
    const handle = engine.execute(input({}));
    const events: ProgressiveEvent[] = [];
    const closed = (async () => {
      await reading;
      for await (const { event } of handle.events) {
        events.push(event);
      }
      handle.transportClosed();
    })();
    await settle();
    return { events, closed, handle };
  }
  return { clock, engine, input, started, stream, sources };
}
const completion = (events: readonly ProgressiveEvent[]) => {
  const last = events.at(-1);
  assert.ok(last?.type === "complete");
  return last;
};
async function finishAll({ sources }: { readonly sources: readonly SourceState[] }) {
  for (let round = 0; round < 2; round++) {
    for (const name of names) {
      for (const source of sources) {
        await source.finish(name);
      }
    }
  }
}

void test("a page starts all four groups while their source is free", async () => {
  for (const mode of ["page", "search"] as const) {
    const page = harness({ mode });
    const { events, closed } = await page.stream();
    assert.deepEqual(page.started, names, mode);
    await finishAll(page);
    await closed;
    assert.equal(completion(events).status, "full");
  }
});

void test("a small source gets no more groups at once than before", async () => {
  // The profile `scarce`: two places, no queue, and a group is refused when both are taken.
  const scarce = {
    capacity: 2,
    rootReserve: 0,
    maxQueuedTasks: 0,
    optionalAdmission: "reject_if_busy",
  } as const;
  for (const beforeCall of [undefined, () => flush()]) {
    const page = harness({
      sources: [sourceOf("data", scarce)],
      ...(beforeCall ? { beforeCall } : {}),
    });
    const { events, closed } = await page.stream();
    assert.deepEqual(page.started, ["a", "b"]);
    await page.sources[0]?.finish("b");
    assert.deepEqual(page.started, ["a", "b", "c"]);
    await page.sources[0]?.finish("a");
    assert.deepEqual(page.started, names);
    await finishAll(page);
    await closed;
    assert.equal(completion(events).status, "full");
  }
});

void test("an extra group counts the places that running groups have not taken yet", async () => {
  const gate = deferred<undefined>();
  // Three places for groups: the two that always run have not called, so one is left.
  const page = harness({
    sources: [sourceOf("data", { capacity: 4, rootReserve: 1 })],
    beforeCall: () => gate.promise,
  });
  const { events, closed } = await page.stream();
  assert.deepEqual(page.started, ["a", "b", "c"]);
  assert.deepEqual(page.sources[0]?.calls, []);
  gate.resolve(undefined);
  await settle();
  assert.deepEqual(page.sources[0]?.calls, ["a", "b", "c"]);
  await finishAll(page);
  await closed;
  assert.equal(completion(events).status, "full");
});

void test("only the source of the next group decides, and no group overtakes it", async () => {
  const busy = sourceOf("busy", { capacity: 1, rootReserve: 0 });
  const free = sourceOf("data");
  const page = harness({ sources: [free, busy], sourceOf: { b: "busy", c: "busy" } });
  const { events, closed } = await page.stream();
  // `d` could run, but `c` comes first and its source has no place.
  assert.deepEqual(page.started, ["a", "b"]);
  await busy.finish("b");
  assert.deepEqual(page.started, names);
  await finishAll(page);
  await closed;
  assert.equal(completion(events).status, "full");
});

void test("a host that sets the number of groups gets exactly that number", async () => {
  const cases: readonly (readonly [Partial<ExecutionPolicy>, number])[] = [
    [{ maxConcurrentGroups: 1 }, 1],
    [{ maxConcurrentGroups: 2 }, 2],
    [{ maxConcurrentGroups: 4 }, 4],
    [{ maxConcurrentGroups: 1, extraGroups: 2 }, 3],
    [{ extraGroups: 0 }, 2],
    [{ extraGroups: 1 }, 3],
    [{ requiredDeadlineMs: 700 }, 4],
  ];
  for (const [policy, expected] of cases) {
    const page = harness({ policy });
    const { closed } = await page.stream();
    assert.equal(page.started.length, expected, JSON.stringify(policy));
    await finishAll(page);
    await closed;
  }
  assert.throws(() => harness({ policy: { maxConcurrentGroups: 3, extraGroups: 2 } }), /four/u);
  assert.throws(() => harness({ policy: { extraGroups: 3 } }), /four/u);
  assert.throws(() => harness({ policy: { extraGroups: -1 } }), /extraGroups/u);
});

void test("an extra group starts when the client has made room in the buffer", async () => {
  const reading = deferred<undefined>();
  // Three of the largest patches fit, but only two beside the page that nobody has read yet.
  const page = harness({ rows: 30, padding: 900 });
  const { events, closed } = await page.stream(reading.promise);
  assert.deepEqual(page.started, ["a", "b"]);
  reading.resolve(undefined);
  await settle();
  assert.deepEqual(page.started, ["a", "b", "c"]);
  await finishAll(page);
  await closed;
  assert.equal(completion(events).status, "full");
});

void test("a source that fills up while the client is slow is not asked for more", async () => {
  const reading = deferred<undefined>();
  const page = harness({
    rows: 30,
    padding: 900,
    sources: [sourceOf("data", { capacity: 4, rootReserve: 0 })],
  });
  const slow = await page.stream(reading.promise);
  // The second request takes the places that the first one saw.
  const quick = await page.stream();
  assert.deepEqual(page.started, ["a", "b", "a", "b"]);
  reading.resolve(undefined);
  await settle();
  assert.deepEqual(page.started, ["a", "b", "a", "b"]);
  await finishAll(page);
  await Promise.all([slow.closed, quick.closed]);
  assert.deepEqual(
    [slow, quick].map(({ events }) => completion(events).status),
    ["full", "full"],
  );
});

void test("an extra group stays inside the share of its tenant", async () => {
  // Half of the source: four places, of which three may serve groups.
  const page = harness({ sources: [sourceOf("data", { tenantCapacity: 4 })] });
  const { events, closed } = await page.stream();
  assert.deepEqual(page.started, ["a", "b", "c"]);
  await page.sources[0]?.finish("a");
  assert.deepEqual(page.started, names);
  await finishAll(page);
  await closed;
  assert.equal(completion(events).status, "full");
});

void test("a cancelled request starts no further group", async () => {
  const page = harness({ sources: [sourceOf("data", { capacity: 2, rootReserve: 0 })] });
  const { closed, handle } = await page.stream();
  assert.deepEqual(page.started, ["a", "b"]);
  const refused = assert.rejects(closed, /CANCELLED/u);
  handle.cancel("client_disconnected");
  await refused;
  handle.transportClosed();
  await finishAll(page);
  assert.deepEqual(page.started, ["a", "b"]);
  assert.equal((await handle.cleanupDone).disposition, "released");
});

void test("a source has no room for extra groups until its breaker is closed", async () => {
  const data = sourceOf("data", {
    breaker: { samples: 2, failureRatio: 0.5, cooldownMs: 1000 },
  });
  const page = harness({ sources: [data] });
  const room = () => page.engine.sources.optionalRoom("data", "tenant");
  assert.equal(room(), 6);

  data.fail(true);
  const broken = await page.stream();
  await finishAll(page);
  await broken.closed;
  assert.equal(room(), 0);
  page.clock.advance(1000);
  // The pause is over, but one call has to succeed first.
  assert.equal(room(), 0);

  data.fail(false);
  const probing = await page.stream();
  await finishAll(page);
  await probing.closed;
  assert.equal(room(), 6);
});

void test("an enrichment follows the same rule", async () => {
  const free = harness({ mode: "enrich" });
  const answer = free.engine.enrich(free.input({ ids: ["x", "y"] }));
  await settle();
  assert.deepEqual(free.started, names);
  await finishAll(free);
  assert.equal((await answer.result).status, "full");

  const small = harness({
    mode: "enrich",
    sources: [sourceOf("data", { capacity: 2, rootReserve: 0 })],
  });
  const second = small.engine.enrich(small.input({ ids: ["x", "y"] }));
  await settle();
  assert.deepEqual(small.started, ["a", "b"]);
  await finishAll(small);
  assert.equal((await second.result).status, "full");
});

interface Simulated {
  readonly order: readonly string[];
  readonly starts: ReadonlyMap<string, number>;
}
/** Runs groups of given lengths against a room that changes at every step. */
async function simulate(
  lengths: Readonly<Record<string, number>>,
  policy: { readonly maxConcurrentGroups: number; readonly extraGroups?: number },
  room: () => boolean,
): Promise<Simulated> {
  const clock = new ManualClock();
  const starts = new Map<string, number>();
  let running = 0;
  const scheduler = new GroupScheduler({
    order: Object.keys(lengths),
    policy,
    hasRoom: room,
    stopped: () => false,
    async run(name, called) {
      starts.set(name, clock.now());
      running++;
      assert.ok(running <= policy.maxConcurrentGroups + (policy.extraGroups ?? 0));
      called();
      await new Promise<void>((resolve) => clock.schedule(resolve, lengths[name] ?? 0));
      running--;
    },
  });
  let finished = false;
  const done = scheduler.start().then(() => {
    finished = true;
  });
  await flush();
  while (!finished) {
    clock.advance(1);
    await flush();
    scheduler.check();
  }
  await done;
  return { order: [...starts.keys()], starts };
}

void test("no group starts later than it would without the extra ones", async () => {
  const next = random(17);
  let earlier = 0;
  for (let round = 0; round < 150; round++) {
    const lengths = Object.fromEntries(names.map((name) => [name, 1 + Math.floor(next() * 12)]));
    const always = 1 + Math.floor(next() * 2);
    const extraGroups = 1 + Math.floor(next() * (4 - always));
    const before = await simulate(lengths, { maxConcurrentGroups: always }, () => true);
    const after = await simulate(
      lengths,
      { maxConcurrentGroups: always, extraGroups },
      () => next() < 0.3,
    );
    assert.deepEqual(after.order, names);
    for (const name of names) {
      const [then, now] = [before.starts.get(name) ?? -1, after.starts.get(name) ?? Infinity];
      assert.ok(now <= then, `${name} started at ${now} instead of ${then}`);
      earlier += now < then ? 1 : 0;
    }
  }
  assert.ok(earlier > 100, `only ${earlier} groups started earlier`);
});

void test("a failure or a stop starts nothing more, and no groups end the wait at once", async () => {
  const started: string[] = [];
  const gate = deferred<undefined>();
  const scheduler = new GroupScheduler({
    order: names,
    policy: { maxConcurrentGroups: 2 },
    hasRoom: () => true,
    stopped: () => false,
    async run(name) {
      started.push(name);
      if (name === "a") {
        throw new Error("INVALID_GROUPS");
      }
      await gate.promise;
    },
  });
  await assert.rejects(scheduler.start(), /INVALID_GROUPS/u);
  gate.resolve(undefined);
  await settle();
  scheduler.check();
  assert.deepEqual(started, ["a", "b"]);

  const ended: string[] = [];
  await new GroupScheduler({
    order: names,
    policy: { maxConcurrentGroups: 1 },
    hasRoom: () => true,
    stopped: () => ended.length === 2,
    async run(name) {
      ended.push(name);
    },
  }).start();
  assert.deepEqual(ended, ["a", "b"]);

  await new GroupScheduler({
    order: [],
    policy: { maxConcurrentGroups: 2, extraGroups: 2 },
    hasRoom: () => true,
    stopped: () => false,
    run: () => Promise.reject(new Error("There is no group to run")),
  }).start();
});

void test("the room of a source is what it grants at once", async () => {
  const next = random(5);
  const seen = new Set<number>();
  for (let round = 0; round < 400; round++) {
    const clock = new ManualClock();
    const capacity = 1 + Math.floor(next() * 8);
    const gate = new FairAdmission(
      capacity,
      4,
      Math.floor(next() * capacity),
      clock,
      next() < 0.5 ? "root_priority" : "deadline_with_reserve",
      1 + Math.floor(next() * capacity),
      next() < 0.5 ? capacity : 1 + Math.floor(next() * capacity),
    );
    const ask = (tenant: string, kind: number, waitForCapacity: boolean) =>
      gate.acquire({
        tenant,
        root: kind === 1,
        preparation: kind === 2,
        deadline: 1000,
        signal: new AbortController().signal,
        waitForCapacity,
      });
    for (let task = 0; task < Math.floor(next() * 12); task++) {
      // What finds neither a place nor room in the queue is refused, as in the engine.
      ask(`t${Math.floor(next() * 3)}`, Math.floor(next() * 3), next() < 0.7).catch(
        () => undefined,
      );
    }
    await flush();
    const room = gate.optionalRoom("t0");
    seen.add(room);
    for (let granted = 0; granted < room; granted++) {
      assert.equal(gate.optionalRoom("t0"), room - granted);
      await ask("t0", 0, false);
    }
    await assert.rejects(ask("t0", 0, false), /OVERLOADED/u);
    gate.drain();
    assert.equal(gate.optionalRoom("t0"), 0);
  }
  assert.ok(seen.size > 4, `only the rooms ${[...seen].join()}`);
});
