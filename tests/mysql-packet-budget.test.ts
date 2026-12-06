import assert from "node:assert/strict";
import test from "node:test";
import { MysqlPacketBudget } from "../src/execution/infrastructure/mysql/packet-budget.ts";

function packet(payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  return Buffer.concat([header, payload]);
}

void test("MySQL passes only complete packets, including headers split across chunks", () => {
  const received: Buffer[] = [];
  const guard = new MysqlPacketBudget(20, (frame) => received.push(frame));
  const first = packet(Buffer.from("abc"));
  const second = packet(Buffer.from("123456789"));
  const input = Buffer.concat([first, second]);
  guard.push(input.subarray(0, 2));
  assert.equal(guard.hasPendingData(), true);
  guard.push(input.subarray(2, 6));
  assert.equal(received.length, 0);
  guard.push(input.subarray(6));
  assert.deepEqual(received, [first, second]);
  assert.equal(guard.hasPendingData(), false);
});

void test("MySQL rejects oversized packets from the header and counts all frames in an exchange", () => {
  const received: Buffer[] = [];
  const guard = new MysqlPacketBudget(16, (frame) => received.push(frame));
  const oversized = Buffer.from([255, 255, 255, 0]);
  assert.throws(() => guard.push(oversized), { code: "RESPONSE_LIMIT" });
  assert.equal(received.length, 0);

  const next = new MysqlPacketBudget(16, (frame) => received.push(frame));
  const small = packet(Buffer.from("abc"));
  next.push(small);
  next.reset();
  next.push(small);
  next.push(small);
  assert.throws(() => next.push(small.subarray(0, 4)), { code: "RESPONSE_LIMIT" });
  assert.deepEqual(received, [small, small, small]);
});

void test("MySQL exposes trailing bytes during handshake and stops delivery immediately when discarded", () => {
  const received: Buffer[] = [];
  const guard: MysqlPacketBudget = new MysqlPacketBudget(64, (frame) => {
    assert.equal(guard.hasPendingData(), true);
    received.push(frame);
    guard.discard();
  });
  const frame = packet(Buffer.from("abc"));
  guard.push(Buffer.concat([frame, frame]));
  guard.push(frame);
  assert.deepEqual(received, [frame]);
  assert.equal(guard.hasPendingData(), false);
});
