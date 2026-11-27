import test from "node:test";
import assert from "node:assert/strict";
import { profile, schedule, slope } from "./soak/contracts.ts";

void test("soak schedule balances B C D and cancellation intent across complete cohorts", () => {
  const counts = { B: { all: 0, cancel: 0 }, C: { all: 0, cancel: 0 }, D: { all: 0, cancel: 0 } };
  for (let index = 0; index < 9000; index++) {
    const plan = schedule(index);
    counts[plan.variant].all++;
    counts[plan.variant].cancel += Number(plan.plannedCancel);
  }
  assert.deepEqual(counts, {
    B: { all: 3000, cancel: 900 },
    C: { all: 3000, cancel: 900 },
    D: { all: 3000, cancel: 900 },
  });
});
void test("retained heap regression identifies a known leak beyond the declared gate", () => {
  const points = [
    { minute: 0, heapMiB: 20 },
    { minute: 5, heapMiB: 23 },
    { minute: 10, heapMiB: 26 },
    { minute: 15, heapMiB: 29 },
    { minute: 30, heapMiB: 38 },
  ];
  assert.ok(Math.abs(slope(points) - 0.6) < 1e-12);
  assert.ok(slope(points) > profile.maximumHeapSlopeMiBPerMinute);
});
void test("retained heap regression handles a plateau and decline without timestamp origin bias", () => {
  assert.equal(
    slope([
      { minute: 5, heapMiB: 40 },
      { minute: 10, heapMiB: 40 },
      { minute: 15, heapMiB: 40 },
    ]),
    0,
  );
  assert.equal(
    slope([
      { minute: 100, heapMiB: 40 },
      { minute: 110, heapMiB: 35 },
    ]),
    -0.5,
  );
  assert.equal(slope([{ minute: 0, heapMiB: 40 }]), 0);
});
