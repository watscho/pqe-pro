import assert from "node:assert/strict";
import test from "node:test";
import { CleanupAuthority, type CleanupControllerState } from "./pro/cleanup-authority.ts";
import { deferred, flush } from "./helpers.ts";

function fixture() {
  const state = { generation: "original", stopped: false, replacementUsed: false };
  const current = { original: true, replacement: true };
  const calls: string[] = [];
  const ports = {
    state: (): CleanupControllerState => state,
    isCurrent(generation: string): Promise<boolean> {
      calls.push(`check:${generation}`);
      return Promise.resolve(generation === "original" ? current.original : current.replacement);
    },
    fence(generation: string): Promise<void> {
      assert.equal(generation, state.generation);
      calls.push(`fence:${generation}`);
      state.stopped = true;
      return Promise.resolve();
    },
    takeover(generation: string): Promise<void> {
      assert.equal(generation, state.generation);
      assert.equal(state.stopped, true);
      calls.push(`takeover:${generation}`);
      state.generation = "replacement";
      state.stopped = false;
      state.replacementUsed = true;
      return Promise.resolve();
    },
  };

  return { state, current, calls, ports, authority: new CleanupAuthority(ports) };
}

void test("cleanup keeps the current ready authority and checks again at the next boundary", async () => {
  const owner = fixture();
  await owner.authority.ensureOwner();
  await owner.authority.ensureOwner();
  assert.deepEqual(owner.calls, ["check:original", "check:original"]);
  assert.equal(owner.state.replacementUsed, false);
  await owner.authority.close();
});

void test("cleanup coalesces callers and waits for positive original fencing before election", async () => {
  const owner = fixture();
  const fenced = deferred<undefined>();
  owner.current.original = false;
  owner.ports.fence = async (generation) => {
    owner.calls.push(`fence:${generation}`);
    await fenced.promise;
    owner.state.stopped = true;
  };
  const first = owner.authority.ensureOwner();
  const second = owner.authority.ensureOwner();
  assert.equal(first, second);
  await flush();
  assert.deepEqual(owner.calls, ["check:original", "fence:original"]);
  assert.equal(owner.state.generation, "original");

  fenced.resolve(undefined);
  await Promise.all([first, second]);
  assert.deepEqual(owner.calls, [
    "check:original",
    "fence:original",
    "takeover:original",
    "check:replacement",
  ]);
  await owner.authority.close();
});

void test("cleanup may elect after an already confirmed original stop without fencing again", async () => {
  const owner = fixture();
  owner.state.stopped = true;
  await owner.authority.ensureOwner();
  assert.deepEqual(owner.calls, ["takeover:original", "check:replacement"]);
  await owner.authority.close();
});

void test("cleanup refuses an unready replacement without allocating another role", async () => {
  const owner = fixture();
  owner.state.generation = "replacement";
  owner.state.replacementUsed = true;
  owner.current.replacement = false;
  await assert.rejects(owner.authority.ensureOwner(), /REPLACEMENT_EXHAUSTED/u);
  assert.deepEqual(owner.calls, ["check:replacement"]);
});

void test("cleanup retains ownership when original fencing fails and never repeats the handoff", async () => {
  const owner = fixture();
  owner.current.original = false;
  const failure = new Error("FENCE_UNCONFIRMED");
  owner.ports.fence = () => Promise.reject(failure);
  await assert.rejects(owner.authority.ensureOwner(), (error: unknown) => error === failure);
  await assert.rejects(owner.authority.ensureOwner(), /AUTHORITY_UNAVAILABLE/u);
  assert.deepEqual(owner.calls, ["check:original"]);
  assert.equal(owner.state.replacementUsed, false);
});

void test("cleanup rejects a fence port that resolves without confirming the original stop", async () => {
  const owner = fixture();
  owner.current.original = false;
  owner.ports.fence = () => Promise.resolve();
  await assert.rejects(owner.authority.ensureOwner(), /AUTHORITY_CHANGED/u);
  assert.equal(owner.state.replacementUsed, false);
});

void test("cleanup does not elect after an uncertain authority observation", async () => {
  const owner = fixture();
  const failure = new Error("OBSERVATION_UNCONFIRMED");
  owner.ports.isCurrent = () => Promise.reject(failure);
  await assert.rejects(owner.authority.ensureOwner(), (error: unknown) => error === failure);
  assert.deepEqual(owner.calls, []);
  assert.equal(owner.state.stopped, false);
});

void test("cleanup detects mutation of an aliased actor snapshot during an observation", async () => {
  const owner = fixture();
  const observed = deferred<boolean>();
  owner.ports.isCurrent = () => observed.promise;
  const pending = owner.authority.ensureOwner();
  await flush();
  owner.state.stopped = true;
  observed.resolve(true);
  await assert.rejects(pending, /AUTHORITY_CHANGED/u);
  assert.equal(owner.state.replacementUsed, false);
});

void test("cleanup never fences a different actor that appeared during an observation", async () => {
  const owner = fixture();
  const observed = deferred<boolean>();
  owner.ports.isCurrent = () => observed.promise;
  const pending = owner.authority.ensureOwner();
  await flush();
  owner.state.generation = "foreign";
  observed.resolve(false);
  await assert.rejects(pending, /AUTHORITY_CHANGED/u);
  assert.deepEqual(owner.calls, []);
});

void test("cleanup rejects an election port that returns the original generation", async () => {
  const owner = fixture();
  owner.current.original = false;
  owner.ports.takeover = () => Promise.resolve();
  await assert.rejects(owner.authority.ensureOwner(), /AUTHORITY_UNCONFIRMED/u);
  assert.equal(owner.state.generation, "original");
});

void test("cleanup rejects a fresh generation that has not established current authority", async () => {
  const owner = fixture();
  owner.current.original = false;
  owner.current.replacement = false;
  await assert.rejects(owner.authority.ensureOwner(), /AUTHORITY_UNCONFIRMED/u);
  assert.deepEqual(owner.calls, [
    "check:original",
    "fence:original",
    "takeover:original",
    "check:replacement",
  ]);
});

void test("cleanup does not retry an election whose result is uncertain", async () => {
  const owner = fixture();
  owner.current.original = false;
  const failure = new Error("ELECTION_UNCONFIRMED");
  owner.ports.takeover = () => Promise.reject(failure);
  await assert.rejects(owner.authority.ensureOwner(), (error: unknown) => error === failure);
  await assert.rejects(owner.authority.ensureOwner(), /AUTHORITY_UNAVAILABLE/u);
  assert.equal(owner.state.stopped, true);
});

void test("cleanup close joins an accepted authority observation and rejects later work", async () => {
  const owner = fixture();
  const observed = deferred<boolean>();
  owner.ports.isCurrent = () => observed.promise;
  const pending = owner.authority.ensureOwner();
  await flush();
  let closed = false;
  const close = owner.authority.close().then(() => {
    closed = true;
  });
  await flush();
  assert.equal(closed, false);
  await assert.rejects(owner.authority.ensureOwner(), /AUTHORITY_UNAVAILABLE/u);

  observed.resolve(true);
  await Promise.all([pending, close]);
  assert.equal(closed, true);
  assert.equal(owner.state.stopped, false);
});

void test("cleanup repairs authority lost between boundaries while preserving the one-role limit", async () => {
  const owner = fixture();
  await owner.authority.ensureOwner();
  owner.current.original = false;
  await owner.authority.ensureOwner();
  owner.current.replacement = false;
  await assert.rejects(owner.authority.ensureOwner(), /REPLACEMENT_EXHAUSTED/u);
  assert.equal(owner.calls.filter((call) => call.startsWith("takeover:")).length, 1);
});
