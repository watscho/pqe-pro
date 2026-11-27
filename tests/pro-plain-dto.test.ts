import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { assertPlain, plainBytes, snapshot } from "../src/execution/domain/query-model.ts";
import { internalDtoStructure } from "../src/execution/domain/json-structure.ts";

void test("plain DTOs preserve Unicode bytes, null prototypes, shared children and frozen values", () => {
  const child = { text: 'ქალაქი 😀 \uD800 \uDC00 "\n', value: -0 };
  const dictionary = { first: child, second: child, empty: null };
  Object.setPrototypeOf(dictionary, null);

  const values = [null, true, false, 1.25, -0, "\u2028\u2029", dictionary, Object.freeze([child])];
  for (const value of values) {
    assert.doesNotThrow(() => assertPlain(value));
    assert.equal(plainBytes(value), Buffer.byteLength(JSON.stringify(value), "utf8"));
  }
});

void test("accessor and nonenumerable descriptors reject before executing user getters", () => {
  let reads = 0;
  const accessor = Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      reads++;
      throw new Error("GETTER_MUST_NOT_RUN");
    },
  });
  const hidden = Object.defineProperty({}, "value", { value: 1, enumerable: false });
  const setter = Object.defineProperty({}, "value", {
    enumerable: true,
    set() {
      throw new Error("SETTER_MUST_NOT_RUN");
    },
  });

  for (const value of [accessor, hidden, setter]) {
    assert.throws(() => assertPlain(value), /INVALID_DTO_PROPERTY/u);
    assert.throws(() => snapshot(z.json(), value, 4096), /INVALID_DTO_PROPERTY/u);
  }
  assert.equal(reads, 0);
});

void test("forbidden own names and symbols remain invalid on both supported object prototypes", () => {
  for (const prototype of [Object.prototype, null]) {
    for (const key of ["__proto__", "prototype", "constructor"]) {
      const value = {};
      Object.setPrototypeOf(value, prototype);
      Object.defineProperty(value, key, { value: 1, enumerable: true });
      assert.throws(() => assertPlain(value), /INVALID_DTO_PROPERTY/u);
    }
  }

  const symbol = { [Symbol("hidden")]: 1 };
  assert.throws(() => assertPlain(symbol), /INVALID_DTO_PROPERTY/u);
});

void test("nonplain values and cycles reject while repeated acyclic references remain supported", () => {
  const cycle: { next?: unknown } = {};
  cycle.next = cycle;
  for (const value of [
    undefined,
    () => 1,
    1n,
    Number.NaN,
    Infinity,
    new Date(),
    new Map(),
    cycle,
  ]) {
    assert.throws(() => assertPlain(value), /INVALID_PLAIN_DTO|INVALID_DTO_PROTOTYPE/u);
  }

  const child = { value: 1 };
  assert.doesNotThrow(() => assertPlain({ first: child, second: child }));
});

void test("array holes, extra properties and accessors remain rejected", () => {
  const sparse = [1, 2];
  Reflect.deleteProperty(sparse, "0");
  const disguisedHole = [1, 2];
  Reflect.deleteProperty(disguisedHole, "0");
  Object.defineProperty(disguisedHole, "extra", { value: 3, enumerable: true });
  const accessor = [1];
  Object.defineProperty(accessor, "0", {
    enumerable: true,
    get() {
      throw new Error("ARRAY_GETTER_MUST_NOT_RUN");
    },
  });

  for (const value of [sparse, disguisedHole, accessor]) {
    assert.throws(() => assertPlain(value), /INVALID_DTO_ARRAY|INVALID_DTO_PROPERTY/u);
  }
});

void test("depth, node, global key and array limits preserve exact acceptance boundaries", () => {
  const limits = { maxDepth: 2, maxNodes: 3, maxKeys: 2, maxArrayItems: 2 };
  assert.doesNotThrow(() => assertPlain({ first: { second: 0 } }, limits));
  assert.doesNotThrow(() => assertPlain({ first: 0, second: 0 }, limits));
  assert.doesNotThrow(() => assertPlain([0, 0], limits));
  const nested = { first: { second: { third: 0 } } };
  assert.throws(() => assertPlain(nested, limits), /DTO_KEY_LIMIT/u);
  assert.throws(
    () => assertPlain(nested, { ...limits, maxKeys: 3, maxNodes: 4 }),
    /DTO_DEPTH_LIMIT/u,
  );
  assert.throws(() => assertPlain({ first: 0, second: 0, third: 0 }, limits), /DTO_KEY_LIMIT/u);
  assert.throws(() => assertPlain([0, 0, 0], limits), /DTO_ARRAY_LIMIT/u);
  assert.throws(() => assertPlain([0, 0], { ...limits, maxNodes: 2 }), /DTO_NODE_LIMIT/u);
});

void test("the independent per-object property bound rejects oversized names before traversal", () => {
  const value: Record<string, number> = {};
  for (let index = 0; index < 4097; index++) {
    value[`key${index}`] = index;
  }

  assert.throws(
    () => assertPlain(value, { ...internalDtoStructure, maxKeys: 8192 }),
    /DTO_KEY_LIMIT/u,
  );
});

void test("a property that disappears during descriptor inspection fails closed", () => {
  const value = new Proxy(
    { field: 1 },
    {
      getOwnPropertyDescriptor() {
        return undefined;
      },
    },
  );

  assert.throws(() => assertPlain(value), /INVALID_DTO_PROPERTY/u);
});

void test("snapshots remain detached, deeply frozen and byte bounded", () => {
  const schema = z.strictObject({
    rows: z.array(z.strictObject({ id: z.string(), text: z.string() })),
  });
  const input = { rows: [{ id: "WK-000001", text: "ქალაქი 😀" }] };
  const maximum = plainBytes(input);
  const result = snapshot(schema, input, maximum);

  assert.deepEqual(result, input);
  assert.notEqual(result, input);
  assert.notEqual(result.rows, input.rows);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.rows), true);
  assert.equal(Object.isFrozen(result.rows[0]), true);
  const first = input.rows[0];
  assert.ok(first);
  first.text = "changed";
  assert.equal(result.rows[0]?.text, "ქალაქი 😀");
  assert.throws(() => snapshot(schema, input, 1), /DTO_BYTE_LIMIT/u);
});

void test("both schema outputs remain checked before snapshot publication", () => {
  let reads = 0;
  const unsafe = Object.defineProperty({}, "field", {
    enumerable: true,
    get() {
      reads++;
      throw new Error("SCHEMA_GETTER_MUST_NOT_RUN");
    },
  });
  for (const unsafeParse of [1, 2]) {
    let parses = 0;
    const schema = z.unknown().transform(() => {
      parses++;
      return parses === unsafeParse ? unsafe : { field: 1 };
    });
    assert.throws(() => snapshot(schema, {}, 4096), /INVALID_DTO_PROPERTY/u);
    assert.equal(parses, unsafeParse);
  }
  assert.equal(reads, 0);
});

void test("a deterministic plain-value corpus matches canonical JSON encoding and snapshot ownership", () => {
  let state = 123456789;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const strings = ["", "ASCII", "ქალაქი", "😀", "\uD800", "\uDC00", '"\\\n\t', "\u2028"];
  const valueAt = (depth: number): unknown => {
    const choice = next() % (depth > 0 ? 6 : 4);
    if (choice === 0) {
      return null;
    }
    if (choice === 1) {
      return (next() % 10000) / 4;
    }
    if (choice === 2) {
      return next() % 2 === 0;
    }
    if (choice === 3) {
      const text = strings[next() % strings.length];
      assert.notEqual(text, undefined);
      return text;
    }
    if (choice === 4) {
      return Array.from({ length: next() % 5 }, () => valueAt(depth - 1));
    }

    const result: Record<string, unknown> = {};
    const count = next() % 5;
    for (let index = 0; index < count; index++) {
      result[`field${index}`] = valueAt(depth - 1);
    }
    return result;
  };

  for (let index = 0; index < 256; index++) {
    const value = valueAt(4);
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    assert.equal(plainBytes(value), bytes);
    assert.deepEqual(snapshot(z.json(), value, bytes), JSON.parse(JSON.stringify(value)));
  }
});
