import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  GenericQueryEngine,
  referenceEngineLimits,
} from "../src/execution/application/generic-engine.ts";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import { executeSsr } from "../src/execution/application/ssr.ts";
import {
  assertPlain,
  freezePlain,
  parseCell,
  plainBytes,
  snapshot,
  type Schema,
} from "../src/execution/domain/query-model.ts";
import {
  internalDtoStructure,
  publicValueStructure,
  type JsonStructureLimits,
} from "../src/execution/domain/json-structure.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { ProgressiveReducer } from "../src/protocol/progressive.ts";
import { ManualClock } from "./helpers.ts";

/** Counts how often a schema reads a value. */
function counting<T>(schema: Schema<T>) {
  const counted = {
    reads: 0,
    parse(value: unknown) {
      counted.reads++;
      return schema.parse(value);
    },
  };
  return counted;
}
function outcome(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error.message;
  }
}
interface Size {
  readonly depth: number;
  readonly nodes: number;
  readonly keys: number;
  readonly array: number;
}
/** The size of a value, counted without the code under test. */
function sizeOf(value: unknown): Size {
  if (value === null || typeof value !== "object") {
    return { depth: 0, nodes: 1, keys: 0, array: 0 };
  }
  const children = Object.values(value).map(sizeOf);
  const sum = (pick: (size: Size) => number) =>
    children.reduce((total, child) => total + pick(child), 0);
  return {
    depth: children.length ? 1 + Math.max(...children.map(({ depth }) => depth)) : 0,
    nodes: 1 + sum(({ nodes }) => nodes),
    keys: (Array.isArray(value) ? 0 : children.length) + sum(({ keys }) => keys),
    array: Math.max(Array.isArray(value) ? value.length : 0, ...children.map(({ array }) => array)),
  };
}

void test("a checked value passes and fails the same limits as an equal new one", () => {
  const values = [
    {},
    [],
    { a: 1 },
    [[[]]],
    { a: { b: { c: { d: [1, 2, 3] } } }, e: "ქალაქი 😀 \uD800" },
    [{ a: null }, { a: true }, { a: -0 }, { a: [{ b: [0.5] }] }],
    { list: Array.from({ length: 40 }, (_, index) => ({ index, name: `row ${index}` })) },
  ];
  const surroundings: ((value: unknown) => unknown)[] = [
    (value) => value,
    (value) => ({ first: value, second: value }),
    (value) => [0, [value, { value }], value],
  ];
  let refused = 0;
  for (const value of values) {
    const checked = snapshot(z.json(), value, 65536);
    for (const around of surroundings) {
      const known = around(checked);
      const fresh = around(structuredClone(checked));
      const { depth, nodes, keys, array } = sizeOf(fresh);
      const exact = { maxDepth: depth, maxNodes: nodes, maxKeys: keys, maxArrayItems: array };
      const limits: JsonStructureLimits[] = [
        exact,
        { ...exact, maxDepth: depth - 1 },
        { ...exact, maxNodes: nodes - 1 },
        { ...exact, maxKeys: keys - 1 },
        { ...exact, maxArrayItems: array - 1 },
        { maxDepth: depth - 1, maxNodes: nodes - 1, maxKeys: keys - 1, maxArrayItems: array - 1 },
        { ...exact, maxNodes: Math.ceil(nodes / 2), maxKeys: Math.ceil(keys / 2) },
      ];
      for (const limit of limits) {
        const expected = outcome(() => plainBytes(fresh, limit));
        assert.equal(
          outcome(() => plainBytes(known, limit)),
          expected,
        );
        refused += typeof expected === "string" ? 1 : 0;
      }
      assert.equal(plainBytes(known), Buffer.byteLength(JSON.stringify(fresh)));
      freezePlain(known);
      assert.deepEqual(known, fresh);
      assert.equal(plainBytes({ known }), plainBytes({ known: fresh }));
    }
  }
  assert.ok(refused > 80);
});

void test("a value that its schema returned unchanged is not read again by that schema", () => {
  const schema = counting(z.strictObject({ name: z.string().trim() }));
  const first = snapshot(schema, { name: " Ada " }, 64);
  assert.deepEqual(first, { name: "Ada" });
  assert.equal(schema.reads, 2);
  assert.equal(snapshot(schema, first, 64, publicValueStructure), first);
  assert.equal(schema.reads, 2);

  // Another schema, an equal copy and a part of the value are read as before.
  const other = counting(z.strictObject({ name: z.string().max(2) }));
  assert.throws(() => snapshot(other, first, 64), z.ZodError);
  assert.equal(other.reads, 1);
  assert.notEqual(snapshot(schema, { ...first }, 64), first);
  assert.equal(schema.reads, 4);

  const cell = parseCell(schema, { status: "ready", value: first }, 64);
  assert.equal(parseCell(schema, cell, 64), cell);
  assert.equal(schema.reads, 4);
});

void test("a checked value still has to fit the limits of whoever asks", () => {
  const schema = z.strictObject({ list: z.array(z.number()) });
  const value = snapshot(schema, { list: [1, 2, 3] }, 64);
  const bytes = plainBytes(value);
  assert.equal(snapshot(schema, value, bytes), value);
  assert.throws(() => snapshot(schema, value, bytes - 1), /DTO_BYTE_LIMIT/u);
  assert.throws(
    () => snapshot(schema, value, 64, { ...internalDtoStructure, maxArrayItems: 2 }),
    /DTO_ARRAY_LIMIT/u,
  );
  const cell = parseCell(schema, { status: "ready", value }, bytes);
  assert.throws(() => parseCell(schema, cell, bytes - 1), /DTO_BYTE_LIMIT/u);
  assert.throws(() => parseCell(z.strictObject({}), cell, bytes), z.ZodError);
});

void test("a schema that makes a value longer meets the byte limit after either reading", () => {
  const longer = counting(z.string().transform((text) => `${text}!`));
  assert.equal(snapshot(longer, "a", 5), "a!!");
  assert.throws(() => snapshot(longer, "a", 4), /DTO_BYTE_LIMIT/u);
  assert.equal(longer.reads, 4);
  assert.throws(() => snapshot(longer, "a", 3), /DTO_BYTE_LIMIT/u);
  assert.equal(longer.reads, 5);
});

void test("a value that its schema changes each time is read in full each time", () => {
  const next = z
    .number()
    .max(3)
    .transform((value) => value + 1);
  const cell = parseCell(next, { status: "ready", value: 1 }, 64);
  assert.deepEqual(cell, { status: "ready", value: 3 });
  assert.throws(() => parseCell(next, cell, 64), z.ZodError);

  const wrapped = counting(z.json().transform((value) => ({ value })));
  const twice = snapshot(wrapped, 0, 64);
  assert.deepEqual(twice, { value: { value: 0 } });
  assert.deepEqual(snapshot(wrapped, twice, 64), { value: { value: twice } });
  assert.equal(wrapped.reads, 4);
});

void test("the mark of a checked value can be neither seen, copied nor forged", () => {
  const schema = z.strictObject({ name: z.string() });
  const value = snapshot(schema, { name: "Ada" }, 64);
  const cell = parseCell(schema, { status: "ready", value }, 64);
  for (const checked of [value, cell]) {
    assert.deepEqual(Reflect.ownKeys(checked), Object.keys(checked));
    assert.equal(Object.getPrototypeOf(checked), Object.prototype);
    assert.deepEqual(JSON.parse(JSON.stringify(checked)), structuredClone(checked));
    assert.equal(Object.isFrozen(checked), true);
  }
  const bad = Object.freeze({ name: 1 });
  assert.throws(() => snapshot(schema, { ...value, ...bad }, 64), z.ZodError);
  assert.throws(() => parseCell(schema, { ...cell, value: bad }, 64), z.ZodError);
  assert.throws(() => snapshot(schema, Object.create(value), 64), /INVALID_DTO_PROTOTYPE/u);
  assert.throws(
    () => snapshot(schema, Object.defineProperty({}, "name", { get: () => "Ada" }), 64),
    /INVALID_DTO_PROPERTY/u,
  );
});

void test("values that were frozen before their check work without a mark", () => {
  const constant = Object.freeze({ list: Object.freeze([1, 2]) });
  const schema = counting({ parse: () => constant });
  assert.equal(snapshot(schema, null, 64), constant);
  assert.equal(snapshot(schema, constant, 64), constant);
  assert.equal(schema.reads, 4);
  freezePlain(constant);
  assert.doesNotThrow(() => assertPlain({ constant }));

  // Its frozen outside says nothing about its inside.
  for (const around of [(value: object) => value, (value: object) => [value]]) {
    const open = { inner: { changed: 0 } };
    freezePlain(around(Object.freeze({ open })));
    assert.equal(Object.isFrozen(open), true);
    assert.equal(Object.isFrozen(open.inner), true);
  }
});

const rows = 3;
function harness() {
  const schemas = {
    base: counting(z.strictObject({ id: z.string(), name: z.string() })),
    price: counting(z.strictObject({ amount: z.string(), currency: z.string() })),
    stock: counting(z.number().int()),
  };
  const contract = defineContract({
    id: "checked.v1",
    mode: "page",
    input: z.strictObject({}),
    base: schemas.base,
    groups: { price: schemas.price, stock: schemas.stock },
  });
  const seen: unknown[] = [];
  const query = defineQuery({
    contract,
    enrichment: true,
    identityContext: z.strictObject({ region: z.string() }),
    authorizationOutput: z.strictObject({ level: z.number() }),
    authorize: async () => ({ level: 1 }),
    root: {
      source: "data",
      load: async () => ({
        items: Array.from({ length: rows }, (_, row) => ({ id: `row-${row}`, name: `Row ${row}` })),
        pageInfo: { endCursor: null, hasNextPage: false },
      }),
    },
    groups: {
      price: {
        source: "data",
        load: async (args, context) => {
          seen.push(args.mode === "query" ? args.items[0] : null, context.authorized);
          return args.ids.map((id) => ({
            id,
            result: { status: "ready", value: { amount: "12.50", currency: "EUR" } },
          }));
        },
      },
      stock: {
        source: "data",
        load: async (args, context) => {
          seen.push(args.mode === "query" ? args.items[0] : null, context.authorized);
          return args.ids.map((id, index) => ({
            id,
            result: index
              ? { status: "ready", value: index }
              : { status: "unavailable", reason: "not_found" },
          }));
        },
      },
    },
  });
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    clock: new ManualClock(),
    encoder: ndjsonEncoder(),
    sources: [
      {
        id: "data",
        kind: "http",
        capacityScope: "local_io",
        capacity: 8,
        rootReserve: 2,
        maxQueuedTasks: 32,
        maxBatchSize: 50,
        maxDurationMs: 1500,
        start() {
          throw new Error("THE_LOADERS_OF_THIS_SUITE_CALL_NOTHING");
        },
      },
    ],
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      resolve: async () => ({
        tenantId: "tenant",
        principalId: null,
        authScopeVersion: "1",
        context: { region: "eu" },
      }),
    },
    authority: {
      healthy: () => true,
      begin: async (context, sourceId) => ({
        operationId: context.operationId,
        sourceId,
        generation: "component",
      }),
      acquired: () => Promise.resolve(),
      settle: () => Promise.resolve(),
    },
    telemetry: {
      emit() {
        /* The answer carries the outcome. */
      },
    },
    limits: referenceEngineLimits,
  });
  const names = ["price", "stock"] as const;
  const input = (body: Readonly<Record<string, unknown>> = {}) => ({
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
  return { schemas, contract, engine, names, input, seen };
}
/** One check reads a value twice: as it came, and as the JSON text a client will read. */
const once = 2;

void test("an answer reads each row and each value once on its way through the server", async () => {
  const stream = harness();
  const handle = stream.engine.execute(stream.input());
  const lines: string[] = [];
  for await (const { bytes } of handle.events) {
    lines.push(new TextDecoder().decode(bytes));
  }
  handle.transportClosed();
  assert.equal(stream.schemas.base.reads, rows * once);
  assert.equal(stream.schemas.price.reads, rows * once);
  assert.equal(stream.schemas.stock.reads, (rows - 1) * once);
  // Both loaders get the same frozen row and rights.
  assert.equal(stream.seen[0], stream.seen[2]);
  assert.equal(stream.seen[1], stream.seen[3]);
  assert.equal(Object.isFrozen(stream.seen[0]), true);

  // A client knows nothing of these checks and makes its own.
  const reducer = new ProgressiveReducer(stream.contract, stream.names, "request");
  for (const line of lines) {
    reducer.accept(JSON.parse(line));
  }
  reducer.end();
  assert.equal(stream.schemas.base.reads, 2 * rows * once);
  assert.equal(stream.schemas.price.reads, 2 * rows * once);
  assert.equal(stream.schemas.stock.reads, 2 * (rows - 1) * once);
  const prices = reducer.group("price", stream.schemas.price);
  assert.equal(prices[0]?.result, reducer.group("price", stream.schemas.price)[0]?.result);
  assert.equal(stream.schemas.price.reads, 2 * rows * once);
});

void test("server rendering and enrichment read each value once as well", async () => {
  const page = harness();
  await executeSsr(page.engine, page.contract, page.names, page.input());
  assert.equal(page.schemas.base.reads, rows * once);
  assert.equal(page.schemas.price.reads, rows * once);

  const cells = harness();
  const handle = cells.engine.enrich(cells.input({ ids: ["row-0", "row-1"] }));
  const response = await handle.result;
  handle.transportClosed();
  assert.equal(response.status, "full");
  assert.equal(cells.schemas.price.reads, 2 * once);
  assert.equal(cells.schemas.stock.reads, once);
});
