import assert from "node:assert/strict";
import test from "node:test";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import { closeRetiredFixtureAuthority } from "../pro/control-v6-close.ts";

const original = { owner: "11111111-1111-4111-8111-111111111111", epoch: "7" };
const successor = "22222222-2222-4222-8222-222222222222";

function fixture(error, current, token = original) {
  const calls = { close: 0, observe: 0 };
  const service = {
    token,
    ready: token !== null,
    async close() {
      calls.close += 1;
      this.ready = false;
      this.token = null;

      if (error) {
        throw error;
      }
    },
  };
  const observe = async () => {
    calls.observe += 1;

    return current;
  };

  return { service, observe, calls };
}

for (const token of [original, null]) {
  test(`normal fixture close observes no database state with token ${token?.epoch ?? "absent"}`, async () => {
    const value = fixture(undefined, undefined, token);
    const result = await closeRetiredFixtureAuthority(value.service, value.observe);

    assert.deepEqual(result, { disposition: "closed" });
    assert.deepEqual(value.calls, { close: 1, observe: 0 });
  });
}

const accepted = [
  { epoch: "7", owner: original.owner, active: false },
  { epoch: "7", owner: null, active: false },
  { epoch: "8", owner: successor, active: true },
  { epoch: "8", owner: successor, active: false },
  { epoch: "8", owner: original.owner, active: true },
  { epoch: "8", owner: null, active: false },
];

for (const [index, current] of accepted.entries()) {
  test(`definitive stale fixture close requires positive durable authority proof ${index}`, async () => {
    const value = fixture(new AuthorityError("not_started", "STALE_AUTHORITY_EPOCH"), current);
    const result = await closeRetiredFixtureAuthority(value.service, value.observe);

    assert.equal(result.disposition, "stale-verified");
    assert.deepEqual(result.current, current);
    assert.deepEqual(value.calls, { close: 1, observe: 1 });
  });
}

const rejected = [
  { epoch: "7", owner: original.owner, active: true },
  { epoch: "6", owner: original.owner, active: false },
  { epoch: "7", owner: successor, active: false },
  { epoch: "8", owner: null, active: true },
  { epoch: "08", owner: successor, active: true },
  { epoch: "8", owner: "foreign", active: false },
  { epoch: "8", owner: successor, active: false, extra: true },
  undefined,
  [],
];

for (const [index, current] of rejected.entries()) {
  test(`stale fixture close rejects unsafe or malformed durable state ${index}`, async () => {
    const value = fixture(new AuthorityError("not_started", "STALE_AUTHORITY_EPOCH"), current);

    await assert.rejects(closeRetiredFixtureAuthority(value.service, value.observe));
    assert.deepEqual(value.calls, { close: 1, observe: 1 });
  });
}

for (const error of [
  new AuthorityError("uncertain", "STALE_AUTHORITY_EPOCH"),
  new AuthorityError("not_started", "CONTROL_UNAVAILABLE"),
  new Error("UNRELATED_CLOSE_FAILURE"),
]) {
  test(`fixture close propagates ${error.disposition ?? "unrelated"} ${error.message}`, async () => {
    const value = fixture(error, accepted[0]);

    await assert.rejects(closeRetiredFixtureAuthority(value.service, value.observe), (actual) => {
      assert.equal(actual, error);

      return true;
    });
    assert.deepEqual(value.calls, { close: 1, observe: 0 });
  });
}

test("a stale close without an original token cannot be excused by observation", async () => {
  const error = new AuthorityError("not_started", "STALE_AUTHORITY_EPOCH");
  const value = fixture(error, accepted[0], null);

  await assert.rejects(closeRetiredFixtureAuthority(value.service, value.observe), (actual) => {
    assert.equal(actual, error);

    return true;
  });
  assert.deepEqual(value.calls, { close: 1, observe: 0 });
});

test("an independently failed authority observation remains a failure", async () => {
  const value = fixture(new AuthorityError("not_started", "STALE_AUTHORITY_EPOCH"));
  const error = new Error("OBSERVER_FAILURE");

  await assert.rejects(
    closeRetiredFixtureAuthority(value.service, async () => {
      throw error;
    }),
    (actual) => {
      assert.equal(actual, error);

      return true;
    },
  );
  assert.equal(value.calls.close, 1);
});
