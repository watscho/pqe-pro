import assert from "node:assert/strict";
import test from "node:test";
import type { QueryConfig } from "pg";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import { assertControlDispatchOpen } from "../src/execution/application/control-dispatch-budget.ts";
import {
  ControlWriteCoalescer,
  controlWriteDiagnosticsSchema,
  type PendingControlWrite,
} from "../src/execution/infrastructure/coordination/control-write-coalescer.ts";
import {
  controlWriteScope,
  controlWritePairPayloads,
  pairControlWrites,
} from "../src/execution/infrastructure/coordination/control-write-pair.ts";
import { controlOperationV8Queries } from "../src/execution/infrastructure/coordination/operation-functions.ts";
import { registeredSessionBorrowV2Query } from "../src/execution/infrastructure/coordination/registered-session-function.ts";
import { ManualClock, deferred } from "./helpers.ts";

const owner = "11111111-1111-4111-8111-111111111111";
const otherOwner = "55555555-5555-4555-8555-555555555555";
const generation = "22222222-2222-4222-8222-222222222222";
const otherGeneration = "33333333-3333-4333-8333-333333333333";
const commandId = "44444444-4444-4444-8444-444444444444";

function query(
  targetGeneration = generation,
  operation = "owned",
  authority = owner,
  epoch = "1",
): QueryConfig<unknown[]> {
  return {
    ...controlOperationV8Queries.begin,
    values: [
      authority,
      epoch,
      targetGeneration,
      commandId,
      "a".repeat(64),
      null,
      operation,
      "data",
      "{}",
      null,
      6,
    ],
  };
}

function overloaded(error: unknown): boolean {
  return (
    error instanceof AuthorityError &&
    error.disposition === "not_started" &&
    error.code === "OVERLOADED"
  );
}

const templates = [
  { query: controlOperationV8Queries.begin, parameters: 11 },
  { query: controlOperationV8Queries.acquired, parameters: 11 },
  { query: controlOperationV8Queries.settle, parameters: 13 },
  { query: registeredSessionBorrowV2Query, parameters: 12 },
];

for (const left of templates) {
  for (const right of templates) {
    void test(`${left.query.name} plus ${right.query.name} binds every distinct parameter without interpolation`, () => {
      function input(template: (typeof templates)[number]): QueryConfig<unknown[]> {
        return {
          ...template.query,
          values: [
            owner,
            "1",
            generation,
            ...Array.from(
              { length: template.parameters - 3 },
              (_value, index) => "value:" + String(index),
            ),
          ],
        };
      }

      const pair = pairControlWrites(input(left), input(right));
      const total = left.parameters + right.parameters;

      assert.equal(pair.values?.length, total);
      assert.deepEqual(
        [...new Set([...pair.text.matchAll(/\$(\d+)/gu)].map((match) => Number(match[1])))].sort(
          (a, b) => a - b,
        ),
        Array.from({ length: total }, (_value, index) => index + 1),
      );
    });
  }
}

void test("write pairs preserve bound hostile values and distinct PostgreSQL parameter positions", () => {
  const value = "'); COMMIT; SELECT pg_sleep(99); --";
  const left = query(generation, value);
  const right = query(generation, "second");
  const pair = pairControlWrites(left, right);

  assert.equal(pair.text.includes(value), false);
  assert.deepEqual(pair.values, [...(left.values ?? []), ...(right.values ?? [])]);
  assert.deepEqual(
    [...new Set([...pair.text.matchAll(/\$(\d+)/gu)].map((match) => Number(match[1])))].sort(
      (a, b) => a - b,
    ),
    Array.from({ length: 22 }, (_value, index) => index + 1),
  );
  assert.equal((pair.text.match(/UNION ALL/gu) ?? []).length, 3);
  assert.ok(pair.text.includes("ORDER BY command_key,command_id"));
  assert.ok(pair.text.includes("command_mutexes AS MATERIALIZED"));
  assert.equal(controlWriteScope(left), controlWriteScope(query(otherGeneration)));
  assert.throws(
    () => pairControlWrites(left, query(generation, "owned", otherOwner)),
    /SCOPE_MISMATCH/u,
  );
  assert.throws(
    () => pairControlWrites(left, query(generation, "owned", owner, "2")),
    /SCOPE_MISMATCH/u,
  );
  assert.throws(() => pairControlWrites(left, { ...right, text: "SELECT 1" }), /TEMPLATE_INVALID/u);
  assert.throws(() => pairControlWrites(left, { ...right, values: [] }), /TEMPLATE_INVALID/u);
});

void test("pair framing rejects duplicate, missing, foreign and extra indexes before selection", () => {
  assert.deepEqual(
    controlWritePairPayloads([
      { batch_index: 1, payload: "b" },
      { batch_index: 0, payload: "a" },
    ]),
    ["a", "b"],
  );

  for (const raw of [
    [],
    [{ batch_index: 0, payload: "a" }],
    [
      { batch_index: 0, payload: "a" },
      { batch_index: 0, payload: "b" },
    ],
    [
      { batch_index: 0, payload: "a" },
      { batch_index: 2, payload: "b" },
    ],
    [
      { batch_index: 0, payload: "a", secret: true },
      { batch_index: 1, payload: "b" },
    ],
  ]) {
    assert.throws(() => controlWritePairPayloads(raw));
  }
});

void test("coalescing retains all original work until executor settlement and close drains it", async () => {
  const timers = new ManualClock();
  const entered = deferred<readonly PendingControlWrite[]>();
  const release = deferred<undefined>();
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      entered.resolve(writes);
      await release.promise;

      for (const write of writes) {
        write.prepare(write.commandId)();
      }
    },
    undefined,
    timers,
  );
  const first = coalescer.submit("a", query(), (payload) => payload);
  const second = coalescer.submit("b", query(), (payload) => payload);
  timers.advance(1);
  const writes = await entered.promise;

  assert.equal(writes.length, 2);
  assert.equal(coalescer.diagnostics().owned, 2);
  let closed = false;
  const close = coalescer.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  release.resolve(undefined);
  assert.deepEqual(await Promise.all([first, second]), ["a", "b"]);
  await close;
  assert.equal(coalescer.close(), coalescer.close());
  assert.equal(coalescer.diagnostics().owned, 0);
  controlWriteDiagnosticsSchema.parse(coalescer.diagnostics());
});

void test("different owners never share a statement and the 64-work bound includes in-flight SQL", async () => {
  const timers = new ManualClock();
  const release = deferred<undefined>();
  const entered = deferred<undefined>();
  const sizes: number[] = [];
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      sizes.push(writes.length);

      if (sizes.length === 64) {
        entered.resolve(undefined);
      }

      await release.promise;

      for (const write of writes) {
        write.prepare(null)();
      }
    },
    undefined,
    timers,
  );
  const calls = Array.from({ length: 64 }, (_value, index) => {
    return coalescer.submit(
      String(index),
      query(generation, "owned", index % 2 === 0 ? owner : otherOwner),
      () => null,
    );
  });
  timers.advance(1);
  await entered.promise;

  assert.deepEqual(
    sizes,
    Array.from({ length: 64 }, () => 1),
  );
  await assert.rejects(
    coalescer.submit("overflow", query(), () => null),
    overloaded,
  );
  assert.equal(coalescer.diagnostics().owned, 64);
  release.resolve(undefined);
  await Promise.all(calls);
  await coalescer.close();
  assert.equal(coalescer.diagnostics().owned, 0);
});

void test("close rejects queued writes without dispatch and an expired budget starts no work", async () => {
  const timers = new ManualClock();
  const clock = new ManualClock();
  const controller = new AbortController();
  let executions = 0;
  const coalescer = new ControlWriteCoalescer(
    async () => {
      executions++;
    },
    undefined,
    timers,
  );
  const queued = coalescer.submit("queued", query(), () => null);
  const rejection = assert.rejects(
    queued,
    (error: unknown) => error instanceof AuthorityError && error.disposition === "not_started",
  );
  await coalescer.close();
  await rejection;
  timers.advance(1);
  assert.equal(executions, 0);

  const expired = { clock, deadlineAtMs: clock.now(), signal: controller.signal };
  assert.throws(() => assertControlDispatchOpen(expired), overloaded);
  controller.abort();
  assert.throws(() => assertControlDispatchOpen({ ...expired, deadlineAtMs: 100 }), overloaded);
});

void test("a ready compatible pair dispatches without advancing the batching timer", async (t) => {
  const timers = new ManualClock();
  const groups: string[][] = [];
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      groups.push(writes.map((write) => write.commandId));

      for (const write of writes) {
        write.prepare(write.commandId)();
      }
    },
    undefined,
    timers,
  );
  t.after(async () => await coalescer.close());
  const result = Promise.all([
    coalescer.submit("first", query(), (value) => value),
    coalescer.submit("second", query(), (value) => value),
  ]);
  void result.catch(() => undefined);
  await Promise.resolve();

  assert.deepEqual(groups, [["first", "second"]]);
  assert.deepEqual(await result, ["first", "second"]);
  await coalescer.close();
  timers.advance(100);
  await Promise.resolve();
  assert.deepEqual(groups, [["first", "second"]], "The cancelled timer must not redispatch");
  assert.equal(coalescer.diagnostics().owned, 0);
});

void test("incompatible scopes retain the original fallback without sharing a dispatch", async (t) => {
  const timers = new ManualClock();
  const groups: string[][] = [];
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      groups.push(writes.map((write) => write.commandId));

      for (const write of writes) {
        write.prepare(write.commandId)();
      }
    },
    undefined,
    timers,
  );
  t.after(async () => await coalescer.close());
  const result = Promise.all([
    coalescer.submit("first", query(), (value) => value),
    coalescer.submit("second", query(otherGeneration, "owned", otherOwner), (value) => value),
  ]);
  void result.catch(() => undefined);
  await Promise.resolve();

  assert.deepEqual(groups, []);
  assert.equal(coalescer.diagnostics().owned, 2);
  timers.advance(1);
  assert.deepEqual(await result, ["first", "second"]);
  await coalescer.close();
  assert.deepEqual(groups, [["first"], ["second"]]);
  assert.equal(coalescer.diagnostics().owned, 0);
});

void test("a ready pair behind an incompatible prefix preserves order and scope boundaries", async (t) => {
  const timers = new ManualClock();
  const groups: string[][] = [];
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      groups.push(writes.map((write) => write.commandId));

      for (const write of writes) {
        write.prepare(write.commandId)();
      }
    },
    undefined,
    timers,
  );
  t.after(async () => await coalescer.close());
  const result = Promise.all([
    coalescer.submit("prefix", query(), (value) => value),
    coalescer.submit("first", query(otherGeneration, "owned", otherOwner), (value) => value),
    coalescer.submit("second", query(otherGeneration, "owned", otherOwner), (value) => value),
  ]);
  void result.catch(() => undefined);
  await Promise.resolve();

  assert.deepEqual(groups, [["prefix"], ["first", "second"]]);
  assert.deepEqual(await result, ["prefix", "first", "second"]);
  await coalescer.close();
  timers.advance(100);
  await Promise.resolve();
  assert.deepEqual(groups, [["prefix"], ["first", "second"]]);
});

void test("distinct generations share a ready pair while retaining every bound generation and credential", async (t) => {
  const timers = new ManualClock();
  const observed: PendingControlWrite[][] = [];
  const coalescer = new ControlWriteCoalescer(
    async (writes) => {
      observed.push([...writes]);
      for (const write of writes) {
        write.prepare(write.commandId)();
      }
    },
    undefined,
    timers,
  );
  t.after(async () => await coalescer.close());
  const left = query();
  const right = query(otherGeneration);
  const result = Promise.all([
    coalescer.submit("first-generation", left, (v) => v),
    coalescer.submit("second-generation", right, (v) => v),
  ]);
  await Promise.resolve();
  assert.equal(observed.length, 1);
  assert.equal(observed[0]?.length, 2);
  assert.equal(observed[0]?.[0]?.query, left);
  assert.equal(observed[0]?.[1]?.query, right);
  assert.deepEqual(await result, ["first-generation", "second-generation"]);
  const paired = pairControlWrites(left, right);
  assert.deepEqual(paired.values, [...(left.values ?? []), ...(right.values ?? [])]);
  assert.ok(paired.text.includes("ORDER BY g.id"));
  await coalescer.close();
  timers.advance(100);
  await Promise.resolve();
  assert.equal(observed.length, 1);
  assert.equal(coalescer.diagnostics().owned, 0);
});

for (const left of templates) {
  for (const right of templates) {
    void test(`cross-generation ${left.query.name} plus ${right.query.name} preserves parameter identity`, () => {
      const input = (template: (typeof templates)[number], targetGeneration: string) => ({
        ...template.query,
        values: [
          owner,
          "1",
          targetGeneration,
          ...Array.from({ length: template.parameters - 3 }, (_v, i) => "value:" + String(i)),
        ],
      });
      const a = input(left, generation);
      const b = input(right, otherGeneration);
      const pair = pairControlWrites(a, b);
      assert.deepEqual(pair.values, [...a.values, ...b.values]);
      assert.equal(
        new Set([...pair.text.matchAll(/\$(\d+)/gu)].map((m) => Number(m[1]))).size,
        left.parameters + right.parameters,
      );
    });
  }
}
