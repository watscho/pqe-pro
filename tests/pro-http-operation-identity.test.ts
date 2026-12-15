import assert from "node:assert/strict";
import test from "node:test";
import { HttpSource } from "../src/execution/infrastructure/http/source.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import {
  matchesPreboundHttpIntent,
  preboundHttpIntent,
  providerOperationId,
} from "../src/execution/infrastructure/http/operation-identity.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const providerId = "22222222-2222-4222-8222-222222222222";
const foreignId = "33333333-3333-4333-8333-333333333333";
const operationId = "owned-request:authorization";

void test("INVALID_HTTP_ENDPOINT_OR_RESERVE rejects unsafe origins and exhausted capacity", () => {
  const config = {
    id: "delivery",
    generation,
    endpoint: "https://127.0.0.1:1",
    ca: "c".repeat(64),
    token: "t".repeat(32),
    capacity: 2,
    rootReserve: 1,
    maxQueuedTasks: 2,
    maxDurationMs: 1000,
    maxBodyBytes: 4096,
    capacityScope: "local_io" as const,
  };
  for (const change of [
    { endpoint: "http://127.0.0.1:1" },
    { endpoint: "https://user@127.0.0.1:1" },
    { endpoint: config.endpoint + "?a=1" },
    { endpoint: config.endpoint + "#fragment" },
    { rootReserve: 2 },
    { rootReserve: 3 },
  ]) {
    assert.throws(() => new HttpSource({ ...config, ...change }, systemClock), {
      message: "INVALID_HTTP_ENDPOINT_OR_RESERVE",
    });
  }
  new HttpSource(config, systemClock).close();
});
const identity = {
  capacityScope: "local_and_remote",
  generation,
  providerId,
  operationId: "f8073574da5aceada5fe76024dab5cbc66e87592478a5ad033c045ab4020088d",
};

for (const [name, input, expected] of [
  ["ASCII", operationId, identity.operationId],
  [
    "Unicode",
    "заказ:доставка:1",
    "5a7b86251120f1088ae46e208c1dd729a1e82480ae06a4a358800092d82bce49",
  ],
  [
    "quotes",
    'quoted:"operation\\id',
    "ee7ecf6269dce1a0bfe2dd8a932a9f23644bf28cc1d799a239c6d567f66e08af",
  ],
] as const) {
  void test(`provider operation identity preserves the fixed ${name} vector`, () => {
    assert.equal(providerOperationId(generation, input), expected);
  });
}

void test("prebound HTTP identity is an immutable independent snapshot", () => {
  const input = { ...identity };
  const parsed = preboundHttpIntent(input, generation, operationId, [providerId]);
  assert.deepEqual(parsed, identity);
  assert.equal(Object.isFrozen(parsed), true);
  input.operationId = "a".repeat(64);
  assert.deepEqual(parsed, identity);
});

for (const [name, change] of [
  ["foreign generation", { generation: foreignId }],
  ["foreign provider", { providerId: foreignId }],
  ["another operation", { operationId: "a".repeat(64) }],
  ["invalid provider", { providerId: "not-a-uuid" }],
  ["unknown key", { extra: "metadata" }],
  ["mixed server identity", { serverId: providerId }],
] as const) {
  void test(`prebound HTTP identity rejects ${name} before dispatch`, () => {
    assert.throws(() =>
      preboundHttpIntent({ ...identity, ...change }, generation, operationId, [providerId]),
    );
  });
}

void test("local-only and identity-free intents retain the ordinary acquisition path", () => {
  assert.equal(preboundHttpIntent(undefined, generation, operationId, []), undefined);
  assert.equal(
    preboundHttpIntent(
      { capacityScope: "local_io", operationId: "local" },
      generation,
      operationId,
      [],
    ),
    undefined,
  );
  assert.equal(
    preboundHttpIntent({ serverId: providerId }, generation, operationId, []),
    undefined,
  );
});

void test("acquired HTTP identity must match every prebound field with no additional keys", () => {
  const expected = preboundHttpIntent(identity, generation, operationId, [providerId]);
  assert.ok(expected);
  assert.equal(matchesPreboundHttpIntent(expected, { ...identity }), true);

  for (const change of [
    { generation: foreignId },
    { providerId: foreignId },
    { operationId: "a".repeat(64) },
    { capacityScope: "local_io" },
    { extra: "metadata" },
  ]) {
    assert.equal(matchesPreboundHttpIntent(expected, { ...identity, ...change }), false);
  }
});
