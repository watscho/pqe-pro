import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as eventLoopCheckpoint } from "node:timers/promises";
import { observeNativeReadSet } from "../pro/native-read-set.ts";

test("an empty native read set returns no observations", async () => {
  assert.deepEqual(await observeNativeReadSet([]), []);
});

test("heterogeneous native read observations retain input order and original values", async (t) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const third = Promise.withResolvers();
  const configuration = Object.freeze({ source: "owned", capacity: 6 });
  const keys = Object.freeze(["item-1", "é🧭"]);
  const reads = Object.freeze([first.promise, second.promise, third.promise]);
  const observation = observeNativeReadSet(reads);
  t.after(() => {
    first.resolve(17);
    second.resolve(configuration);
    third.resolve(keys);
  });

  third.resolve(keys);
  second.resolve(configuration);
  first.resolve(17);

  const actual = await observation;
  assert.deepEqual(actual, [17, configuration, keys]);
  assert.equal(actual[1], configuration);
  assert.equal(actual[2], keys);
  assert.equal(reads[0], first.promise);
  assert.equal(reads[1], second.promise);
  assert.equal(reads[2], third.promise);
});

test("a failed native read retains ownership until its pending sibling settles", async () => {
  const first = Promise.withResolvers();
  const sibling = Promise.withResolvers();
  const failure = new Error("GUARD_CHANGED");
  let ownerSettled = false;
  const observed = observeNativeReadSet([first.promise, sibling.promise]).finally(() => {
    ownerSettled = true;
  });
  const rejected = assert.rejects(observed, (reason) => reason === failure);

  try {
    first.reject(failure);
    await eventLoopCheckpoint();
    assert.equal(ownerSettled, false);
  } finally {
    sibling.resolve("closed");
  }

  await rejected;
  assert.equal(ownerSettled, true);
});

test("a successful native read cannot release a still pending observation", async () => {
  const sibling = Promise.withResolvers();
  let ownerSettled = false;
  const observed = observeNativeReadSet([Promise.resolve("ready"), sibling.promise]).finally(() => {
    ownerSettled = true;
  });

  try {
    await eventLoopCheckpoint();
    assert.equal(ownerSettled, false);
  } finally {
    sibling.resolve("confirmed");
  }

  assert.deepEqual(await observed, ["ready", "confirmed"]);
  assert.equal(ownerSettled, true);
});

test("multiple failed native reads preserve the original first input failure", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const firstFailure = new Error("FIRST_GUARD_CHANGED");
  const secondFailure = new Error("SECOND_GUARD_CHANGED");
  const rejected = assert.rejects(
    observeNativeReadSet([first.promise, second.promise]),
    (reason) => reason === firstFailure,
  );

  try {
    second.reject(secondFailure);
    await eventLoopCheckpoint();
  } finally {
    first.reject(firstFailure);
  }

  await rejected;
});

test("an undefined native read rejection still fails closed", async () => {
  let rejected = false;

  try {
    await observeNativeReadSet([Promise.reject(undefined)]);
  } catch (reason) {
    rejected = true;
    assert.equal(reason, undefined);
  }

  assert.equal(rejected, true);
});
