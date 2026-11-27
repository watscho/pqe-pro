import assert from "node:assert/strict";
import test from "node:test";
import { checkNativeReadBoundary } from "./pro/native-read-boundary.ts";
import { deferred, flush } from "./helpers.ts";

void test("each active native read boundary freshly observes its exact file custody", async () => {
  const controller = new AbortController();
  let checks = 0;
  const input = {
    signal: controller.signal,
    purpose: "preparation" as const,
    async checkCustody() {
      checks++;
    },
  };
  await checkNativeReadBoundary(input);
  await checkNativeReadBoundary(input);
  assert.equal(checks, 2);
});

void test("an already cancelled native preparation grants neither custody work nor the next read", async () => {
  const controller = new AbortController();
  const cancelled = new Error("NATIVE_TEST_CANCELLED");
  controller.abort(cancelled);
  let checks = 0;
  let reads = 0;
  const next = checkNativeReadBoundary({
    signal: controller.signal,
    purpose: "preparation",
    async checkCustody() {
      checks++;
    },
  }).then(() => {
    reads++;
  });
  await assert.rejects(next, (error: unknown) => error === cancelled);
  assert.equal(checks, 0);
  assert.equal(reads, 0);
});

void test("cancellation during the original custody promise prevents the next native read", async () => {
  const controller = new AbortController();
  const cancelled = new Error("NATIVE_TEST_CANCELLED");
  const custody = deferred<undefined>();
  let checks = 0;
  let reads = 0;
  const next = checkNativeReadBoundary({
    signal: controller.signal,
    purpose: "preparation",
    async checkCustody() {
      checks++;
      await custody.promise;
    },
  }).then(() => {
    reads++;
  });
  const rejected = assert.rejects(next, (error: unknown) => error === cancelled);
  await flush();
  controller.abort(cancelled);
  assert.equal(checks, 1);
  assert.equal(reads, 0);
  custody.resolve(undefined);
  await rejected;
  assert.equal(reads, 0);
});

void test("cancelled native cleanup still performs fresh custody checks before its read-only audit", async () => {
  const controller = new AbortController();
  controller.abort(new Error("NATIVE_TEST_CANCELLED"));
  let checks = 0;
  await checkNativeReadBoundary({
    signal: controller.signal,
    purpose: "cleanup",
    async checkCustody() {
      checks++;
    },
  });
  assert.equal(checks, 1);
});

for (const purpose of ["preparation", "cleanup"] as const) {
  void test(`native ${purpose} cannot publish a successful boundary after custody loss`, async () => {
    const controller = new AbortController();
    const failed = new Error("FILE_CUSTODY_CHANGED");
    await assert.rejects(
      checkNativeReadBoundary({
        signal: controller.signal,
        purpose,
        async checkCustody() {
          throw failed;
        },
      }),
      (error: unknown) => error === failed,
    );
  });
}

void test("later native preparation boundaries cannot reuse an earlier active observation", async () => {
  const controller = new AbortController();
  const cancelled = new Error("NATIVE_TEST_CANCELLED");
  let checks = 0;
  const input = {
    signal: controller.signal,
    purpose: "preparation" as const,
    async checkCustody() {
      checks++;
    },
  };
  await checkNativeReadBoundary(input);
  controller.abort(cancelled);
  await assert.rejects(checkNativeReadBoundary(input), (error: unknown) => error === cancelled);
  assert.equal(checks, 1);
});
