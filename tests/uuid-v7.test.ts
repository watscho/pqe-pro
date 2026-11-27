import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { encodeUuidV7, uuidV7 } from "../src/shared/infrastructure/uuid-v7.ts";
import { controlCommandSchema } from "../src/execution/domain/control-contracts.ts";

void test("UUIDv7 matches RFC 9562 Appendix A.6 without mutating borrowed entropy", () => {
  const entropy = Buffer.from("0000000000000cc318c4dc0c0c07398f", "hex");
  const original = Buffer.from(entropy);

  const value = encodeUuidV7(1645557742000, entropy);

  assert.equal(value, "017f22e2-79b0-7cc3-98c4-dc0c0c07398f");
  assert.deepEqual(entropy, original);
  assert.equal(z.uuid().parse(value), value);
});

void test("UUIDv7 preserves the exact 48-bit timestamp boundaries and required version/variant", () => {
  assert.equal(encodeUuidV7(0, new Uint8Array(16)), "00000000-0000-7000-8000-000000000000");
  assert.equal(
    encodeUuidV7(0xffffffffffff, new Uint8Array(16).fill(255)),
    "ffffffff-ffff-7fff-bfff-ffffffffffff",
  );
});

void test("UUIDv7 millisecond locality dominates every random-bit value", () => {
  const earlier = encodeUuidV7(1645557742000, new Uint8Array(16).fill(255));
  const later = encodeUuidV7(1645557742001, new Uint8Array(16));

  assert.ok(earlier < later);
  assert.equal(earlier.slice(0, 8), later.slice(0, 8));
});

for (const timestamp of [-1, 0.5, NaN, Infinity, 0x1000000000000, "1", null]) {
  void test(`UUIDv7 rejects noncanonical timestamp ${String(timestamp)}`, () => {
    assert.throws(
      () => Reflect.apply(encodeUuidV7, undefined, [timestamp, new Uint8Array(16)]),
      /INVALID_UUID_V7_TIMESTAMP/u,
    );
  });
}

for (const [name, entropy] of [
  ["short", new Uint8Array(15)],
  ["oversized", new Uint8Array(17)],
  ["other integer view", new Uint16Array(8)],
  ["coercible array", Array.from({ length: 16 }, () => 0)],
  ["null", null],
] as const) {
  void test(`UUIDv7 rejects ${name} entropy without coercion`, () => {
    assert.throws(
      () => Reflect.apply(encodeUuidV7, undefined, [1645557742000, entropy]),
      /INVALID_UUID_V7_ENTROPY/u,
    );
  });
}

void test("generated UUIDv7 identifiers are distinct valid UUIDs with the required variant", () => {
  const values = Array.from({ length: 32 }, () => uuidV7());

  assert.equal(new Set(values).size, values.length);
  for (const value of values) {
    assert.match(value, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
    assert.equal(z.uuid().parse(value), value);
  }
});

void test("control command envelopes accept both historical UUIDv4 and new UUIDv7 keys", () => {
  for (const commandId of ["11111111-1111-4111-8111-111111111111", uuidV7()]) {
    const command = {
      kind: "begin",
      commandId,
      body: {
        generation: "22222222-2222-4222-8222-222222222222",
        operationId: "work-ticket:non-uuid",
        sourceId: "data",
      },
    };

    assert.deepEqual(controlCommandSchema.parse(command), command);
  }
});
