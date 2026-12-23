import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { defineContract } from "../src/protocol/contract.ts";
import { ProgressiveReducer, summarize } from "../src/protocol/progressive.ts";
import { parseNdjson } from "../src/protocol/byte-parser.ts";
import { serializePublicSnapshot, validatePublicSnapshot } from "../src/protocol/snapshot.ts";
import { validateEnrichment } from "../src/protocol/enrichment.ts";
import { fetchTransport } from "../src/browser/fetch-transport.ts";
import { twoRequestTransport } from "../src/browser/comparison-transport.ts";
import { parseCell, snapshot } from "../src/execution/domain/query-model.ts";
import { parseBoundedJson } from "../src/shared/application/bounded-json.ts";
import {
  publicEnvelopeStructure,
  publicValueStructure,
  valueStructureWithin,
} from "../src/execution/domain/json-structure.ts";
import type { BrowserTransport } from "../src/browser/store.ts";

const valueSchema = z.strictObject({ data: z.json() });
const contract = defineContract({
  id: "structure.list.v1",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string(), data: z.json() }),
  groups: { a: valueSchema, b: valueSchema, c: valueSchema, d: valueSchema },
});
const names = Object.keys(contract.groups);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\n");

function publication(size: number, groups: readonly string[], data: unknown) {
  const requestId = "public-structure";
  const meta = { protocolVersion: 1, requestId };
  const items = Array.from({ length: size }, (_, index) => ({ id: `item:${index}`, data }));
  const initial = {
    ...meta,
    type: "initial",
    seq: 0,
    query: contract.id,
    page: { items, pageInfo: { endCursor: null, hasNextPage: false } },
    pendingGroups: groups,
  };
  const patches = groups.map((group, index) => ({
    ...meta,
    type: "patch",
    seq: index + 1,
    group,
    items: items.map(({ id }) => ({ id, result: { status: "ready" as const, value: { data } } })),
  }));
  const completion = {
    ...meta,
    type: "complete",
    seq: groups.length + 1,
    status: "full",
    reason: "finished",
    pendingResolution: [],
    summary: summarize(
      size,
      groups.length,
      patches.flatMap((patch) => patch.items.map((row) => row.result)),
    ),
    elapsedMs: 1,
  };
  return { phase: "complete", initial, patches, completion };
}

function response(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-pqe-request-id": "public-structure",
      "x-pqe-protocol-version": "1",
    },
  });
}

async function consume(
  transport: BrowserTransport<Record<string, never>>,
  groups: readonly string[],
) {
  const opened = await transport.open(
    { query: contract.id, input: {}, defer: groups },
    new AbortController().signal,
  );
  const reducer = new ProgressiveReducer(contract, groups, opened.requestId);
  try {
    for await (const raw of parseNdjson(opened.chunks, {
      maxEventBytes: contract.limits.maxEventBytes,
      maxResponseBytes: contract.limits.maxResponseBytes,
      maxEvents: groups.length + 2,
    })) {
      reducer.accept(raw);
    }
    reducer.end();
    return reducer.snapshot;
  } finally {
    await opened.close();
  }
}

void test("public values at depth, key and array boundaries have identical C/B/D/SSR acceptance for zero to four groups", async () => {
  let nested: unknown = 0;
  for (let depth = 0; depth < 5; depth++) {
    nested = [nested];
  }
  const dense = Object.fromEntries(Array.from({ length: 62 }, (_, index) => [`k${index}`, 0]));
  const array = Array.from({ length: 200 }, () => ({}));
  for (const data of [nested, dense, array]) {
    for (const count of [1, 50]) {
      for (let groupCount = 0; groupCount <= 4; groupCount++) {
        const groups = names.slice(0, groupCount);
        const snapshot = publication(count, groups, data);
        const expected = validatePublicSnapshot(contract, groups, snapshot);
        const events = [snapshot.initial, ...snapshot.patches, snapshot.completion];
        const progressive: BrowserTransport<Record<string, never>> = {
          async open() {
            return {
              requestId: snapshot.initial.requestId,
              chunks: (async function* () {
                for (const event of events) {
                  const bytes = encode(event);
                  yield bytes.subarray(0, 7);
                  yield bytes.subarray(7);
                }
              })(),
              async close() {
                /* The finite in-memory iterator owns no external resources. */
              },
            };
          },
        };
        assert.deepEqual(await consume(progressive, groups), expected);
        const aggregate = fetchTransport(contract, {
          endpoint: "/json",
          format: "json",
          fetch: async () => response(snapshot),
        });
        assert.deepEqual(await consume(aggregate, groups), expected);
        let boundaries = 0;
        const separate = twoRequestTransport(contract, {
          rootEndpoint: "/root",
          enrichmentEndpoint: "/enrichment",
          fetch: async () => {
            boundaries++;
            if (boundaries === 1) {
              return response(publication(count, [], data));
            }
            return response({
              protocolVersion: 1,
              requestId: snapshot.initial.requestId,
              query: contract.id,
              status: "full",
              groups: snapshot.patches.map(({ group, items }) => ({ group, items })),
              summary: snapshot.completion.summary,
              elapsedMs: 7,
            });
          },
        });
        const actual = await consume(separate, groups);
        // Control D reports the server time of its two answers (root 1 ms, enrichment 7 ms).
        assert.equal(actual.completion?.elapsedMs, groupCount ? 8 : 1);
        assert.deepEqual(actual.initial, expected.initial);
        assert.deepEqual(actual.patches, expected.patches);
        assert.deepEqual(actual.completion?.summary, expected.completion?.summary);
        assert.equal(boundaries, groupCount ? 2 : 1);
        const serialized = serializePublicSnapshot(contract, groups, expected);
        const decoded = parseBoundedJson(
          serialized,
          publicEnvelopeStructure(50, groupCount, "snapshot"),
        );
        assert.deepEqual(validatePublicSnapshot(contract, groups, decoded), expected);
      }
    }
  }
});

void test("oversized logical structures reject atomically even when their encoded bytes fit", () => {
  let tooDeep: unknown = 0;
  for (let depth = 0; depth < 6; depth++) {
    tooDeep = [tooDeep];
  }
  const invalid = [
    { data: tooDeep, code: "DTO_DEPTH_LIMIT" },
    { data: Array.from({ length: 201 }, () => 0), code: "DTO_ARRAY_LIMIT" },
    {
      data: Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`k${index}`, 0])),
      code: "DTO_KEY_LIMIT",
    },
    {
      data: [Array.from({ length: 127 }, () => 0), Array.from({ length: 127 }, () => 0)],
      code: "DTO_NODE_LIMIT",
    },
  ];
  for (const { data, code } of invalid) {
    assert.ok(encode({ data }).byteLength < contract.limits.maxGroupValueBytes);
    assert.throws(
      () => parseCell(valueSchema, { status: "ready", value: { data } }, 768),
      new RegExp(code, "u"),
    );
    const reducer = new ProgressiveReducer(contract, ["a"], "public-structure");
    reducer.accept(publication(1, ["a"], 0).initial);
    const before = reducer.snapshot;
    const bad = publication(1, ["a"], data);
    assert.throws(() => reducer.accept(bad.patches[0]));
    assert.equal(reducer.snapshot, before);
    assert.throws(() => validatePublicSnapshot(contract, ["a"], bad));
    assert.throws(() =>
      validateEnrichment(
        contract,
        {
          protocolVersion: 1,
          requestId: "public-structure",
          query: contract.id,
          status: "full",
          groups: bad.patches.map(({ group, items }) => ({ group, items })),
          summary: bad.completion.summary,
          elapsedMs: 1,
        },
        ["a"],
        ["item:0"],
        "public-structure",
      ),
    );
  }
});

void test("raw duplicate keys and BOM remain invalid in aggregate and enrichment formats", async () => {
  for (const prefix of ["\uFEFF", ""]) {
    const json = prefix ? `${prefix}{}` : '{"phase":"complete","phase":"complete"}';
    const transport = fetchTransport(contract, {
      endpoint: "/json",
      format: "json",
      fetch: async () =>
        new Response(json, {
          headers: {
            "content-type": "application/json",
            "x-pqe-request-id": "public-structure",
            "x-pqe-protocol-version": "1",
          },
        }),
    });
    await assert.rejects(consume(transport, ["a"]), /INVALID_JSON/u);
    let boundaries = 0;
    const separate = twoRequestTransport(contract, {
      rootEndpoint: "/root",
      enrichmentEndpoint: "/enrichment",
      fetch: async () => {
        if (++boundaries === 1) {
          return response(publication(1, [], 0));
        }
        return new Response(json, {
          headers: {
            "content-type": "application/json",
            "x-pqe-request-id": "public-structure",
            "x-pqe-protocol-version": "1",
          },
        });
      },
    });
    await assert.rejects(consume(separate, ["a"]), /INVALID_JSON/u);
  }
  const structure = publicEnvelopeStructure(50, 4, "snapshot");
  assert.throws(() => parseBoundedJson("[0,0]", { ...structure, maxNodes: 2 }), /INVALID_JSON/u);
  assert.throws(
    () => parseBoundedJson("{}", { ...structure, maxNodes: Number.POSITIVE_INFINITY }),
    /INVALID_JSON_LIMITS/u,
  );
});

void test("schema transformations cannot hide oversized raw data or create oversized public structures", () => {
  let parses = 0;
  assert.throws(
    () =>
      snapshot(
        {
          parse() {
            parses++;
            return null;
          },
        },
        { data: "x".repeat(2048) },
        1024,
      ),
    /DTO_BYTE_LIMIT/u,
  );
  assert.equal(parses, 0);
  const expand = z.number().transform(() => Array.from({ length: 201 }, () => 0));
  assert.throws(() => parseCell(expand, { status: "ready", value: 0 }, 768), /DTO_ARRAY_LIMIT/u);
  const shrink = z.json().transform(() => 0);
  assert.throws(
    () => parseCell(shrink, { status: "ready", value: Array.from({ length: 201 }, () => 0) }, 768),
    /DTO_ARRAY_LIMIT/u,
  );
});

void test("public cell key and node ceilings include every nested property and scalar exactly once", () => {
  const atKeys = {
    data: Object.fromEntries(Array.from({ length: 63 }, (_, index) => [`k${index}`, 0])),
  };
  const atNodes = {
    data: [Array.from({ length: 127 }, () => 0), Array.from({ length: 125 }, () => 0)],
  };
  for (const value of [atKeys, atNodes]) {
    const result = parseCell(valueSchema, { status: "ready", value }, 768);
    assert.equal(result.status, "ready");
    if (result.status === "ready") {
      assert.deepEqual(result.value, value);
      assert.equal(Object.isFrozen(result.value), true);
    }
  }
});

function countStructure(value: unknown): { nodes: number; keys: number } {
  const count = { nodes: 1, keys: 0 };
  if (typeof value !== "object" || value === null) {
    return count;
  }
  const children: unknown[] = Object.values(value);
  count.keys = Array.isArray(value) ? 0 : children.length;
  for (const child of children) {
    const nested = countStructure(child);
    count.nodes += nested.nodes;
    count.keys += nested.keys;
  }
  return count;
}

void test("a byte limit bounds the nodes and keys of every compact JSON value", () => {
  // A fixed seed keeps a failure reproducible.
  let state = 0x2f6e2b1;
  const next = (bound: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % bound;
  };
  const scalars = [0, 1, "", "a", null, true];
  const generate = (depth: number): unknown => {
    const kind = next(3);
    if (depth === 0 || kind === 0) {
      return scalars[next(scalars.length)];
    }
    const values = Array.from({ length: next(8) }, () => generate(depth - 1));
    // The empty key is the shortest one JSON allows.
    return kind === 1
      ? values
      : Object.fromEntries(values.map((value, i) => [i ? String.fromCharCode(96 + i) : "", value]));
  };
  const densest = [
    0,
    [],
    {},
    { "": 0 },
    { "": { "": { "": { "": 0 } } } },
    Array(200).fill(0),
    [Array(200).fill(0), Array(54).fill(0)],
    Array(64).fill({ "": 0 }),
  ];
  for (const value of [...densest, ...Array.from({ length: 20_000 }, () => generate(5))]) {
    const { nodes, keys } = countStructure(value);
    const bound = valueStructureWithin(Buffer.byteLength(JSON.stringify(value)));
    assert.ok(nodes <= bound.maxNodes || nodes > publicValueStructure.maxNodes);
    assert.ok(keys <= bound.maxKeys || keys > publicValueStructure.maxKeys);
  }
  assert.deepEqual(valueStructureWithin(768), { maxNodes: 256, maxKeys: 64 });
  assert.deepEqual(valueStructureWithin(128), { maxNodes: 65, maxKeys: 26 });
  assert.deepEqual(valueStructureWithin(1), { maxNodes: 1, maxKeys: 1 });
});
