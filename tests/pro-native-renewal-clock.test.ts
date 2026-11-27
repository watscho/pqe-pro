import assert from "node:assert/strict";
import test from "node:test";
import {
  CoordinationService,
  type SharedControlStore,
} from "../src/execution/application/coordination-service.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import type { AuthorityToken } from "../src/execution/application/distributed-ports.ts";
import { FencedPostgresPool } from "../src/execution/infrastructure/postgres/fenced-pool.ts";
import {
  NativeRenewalClock,
  nativeControlFailureSnapshot,
} from "./pro/control-v6-native-renewal.ts";

const token: AuthorityToken = { owner: "11111111-1111-4111-8111-111111111111", epoch: "1" };
function deferred() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve() {
      assert.ok(resolve);
      resolve();
    },
  };
}
function fixture(renew: () => Promise<void>) {
  let now = 0;
  let renewals = 0;
  let resignations = 0;
  const clock = new NativeRenewalClock({ now: () => now });
  const store: SharedControlStore = {
    healthy: true,
    async elect() {
      return token;
    },
    renew() {
      renewals++;
      return clock.ownRenewal(renew);
    },
    async resign() {
      resignations++;
    },
    async authenticate() {
      throw new Error("UNEXPECTED_AUTHENTICATION");
    },
    async bindBoot() {
      throw new Error("UNEXPECTED_BOOT");
    },
    async begin() {
      throw new Error("UNEXPECTED_BEGIN");
    },
    async acquired() {
      throw new Error("UNEXPECTED_ACQUIRED");
    },
    async settle() {
      throw new Error("UNEXPECTED_SETTLE");
    },
    async scopedOutcome() {
      throw new Error("UNEXPECTED_LOOKUP");
    },
  };
  const service = new CoordinationService(store, clock, 1000);
  return {
    clock,
    store,
    service,
    advance(milliseconds: number) {
      now += milliseconds;
    },
    counts: () => ({ renewals, resignations }),
  };
}

void test("native renewal callbacks stay owned until a safe real-time boundary and preserve the 1000ms interval", async () => {
  const gate = deferred();
  const value = fixture(() => gate.promise);
  assert.equal(await value.service.elect(token.owner), true);
  value.advance(999);
  assert.equal(await value.clock.runDueAtBoundary(), false);
  assert.equal(value.counts().renewals, 0);
  value.advance(1001);
  assert.equal(value.clock.now(), 2000);
  assert.equal(
    value.counts().renewals,
    0,
    "Elapsed time alone cannot dispatch during a deliberate native SQL lock",
  );
  const original = value.clock.runDueAtBoundary();
  assert.equal(value.counts().renewals, 1);
  assert.equal(value.clock.snapshot().originalRenewalPending, true);
  gate.resolve();
  assert.equal(await original, true);
  assert.equal(value.clock.snapshot().requestedIntervalMs, 1000);
  assert.equal(value.clock.snapshot().scheduledRenewals, 1);
  assert.equal(value.clock.snapshot().pendingCallback, true);
  assert.equal(
    await value.clock.runDueAtBoundary(),
    false,
    "The next service schedule is not advanced early",
  );
  await value.service.close();
  value.clock.assertIdle();
  assert.deepEqual(value.counts(), { renewals: 1, resignations: 1 });
});

void test("service close cancels the pending callback and observes the original scheduled renewal before resigning", async () => {
  const gate = deferred();
  const value = fixture(() => gate.promise);
  assert.equal(await value.service.elect(token.owner), true);
  value.advance(1000);
  const boundary = value.clock.runDueAtBoundary();
  let closed = false;
  const close = value.service.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  assert.equal(value.counts().resignations, 0);
  gate.resolve();
  await boundary;
  await close;
  value.clock.assertIdle();
  assert.equal(value.service.ready, false);
  assert.equal(value.service.token, null);
  assert.deepEqual(value.counts(), { renewals: 1, resignations: 1 });
});

void test("a confirmed renewal rejection can leave the Store healthy while the actual service drops its token", async () => {
  const reason = Object.assign(new Error("private SQL and credentials must never be projected"), {
    code: "57014",
  });
  const failure = new AuthorityError("not_started", "CONTROL_REJECTED", { cause: reason });
  const value = fixture(() => Promise.reject(failure));
  assert.equal(await value.service.elect(token.owner), true);
  value.advance(1000);
  await assert.rejects(value.clock.runDueAtBoundary(), (error: unknown) => error === failure);
  assert.equal(value.store.healthy, true);
  assert.equal(value.service.ready, false);
  assert.equal(value.service.token, null);
  const snapshot = nativeControlFailureSnapshot({
    error: failure,
    service: value.service,
    originalToken: token,
    store: undefined,
    renewal: value.clock,
  });
  assert.equal(snapshot.service.ready, false);
  assert.equal(snapshot.service.tokenPresent, false);
  assert.equal(snapshot.service.tokenMatchesOriginal, false);
  assert.equal(snapshot.renewal?.firstFailure?.causes[0]?.sqlState, "57014");
  assert.equal(JSON.stringify(snapshot).includes("private SQL"), false);
  assert.equal(JSON.stringify(snapshot).includes(token.owner), false);
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.service));
  assert.equal(Reflect.set(snapshot.service, "ready", true), false);
  assert.equal(snapshot.service.ready, false);
  const first = value.clock.snapshot().firstFailure;
  await assert.rejects(value.clock.ownRenewal(() => Promise.reject(new Error("later"))));
  assert.deepEqual(value.clock.snapshot().firstFailure, first);
  await value.service.close();
  value.clock.assertIdle();
});

void test("a never-started overloaded renewal keeps only the next ordinary maintenance tick", async () => {
  let attempts = 0;
  const failure = new AuthorityError("not_started", "OVERLOADED");
  const value = fixture(async () => {
    attempts++;

    if (attempts === 1) {
      throw failure;
    }
  });

  assert.equal(await value.service.elect(token.owner), true);
  value.advance(1000);
  await assert.rejects(value.clock.runDueAtBoundary(), (error: unknown) => error === failure);

  assert.equal(value.service.token, token);
  assert.equal(value.service.ready, true);
  assert.equal(value.counts().renewals, 1);
  assert.equal(value.clock.snapshot().pendingCallback, true);
  value.advance(999);
  assert.equal(await value.clock.runDueAtBoundary(), false);
  assert.equal(value.counts().renewals, 1, "No immediate retry or shortened interval");
  value.advance(1);
  assert.equal(await value.clock.runDueAtBoundary(), true);
  assert.equal(value.counts().renewals, 2);

  await value.service.close();
  value.clock.assertIdle();
  assert.deepEqual(value.counts(), { renewals: 2, resignations: 1 });
});

for (const failure of [
  new AuthorityError("uncertain", "OVERLOADED"),
  new AuthorityError("not_started", "CONTROL_UNAVAILABLE"),
  new AuthorityError("not_started", "STALE_AUTHORITY_EPOCH"),
  new Error("OVERLOADED"),
]) {
  void test(`renewal drops authority for ${failure.name}/${failure.message}/${failure instanceof AuthorityError ? failure.disposition : "unclassified"}`, async () => {
    const value = fixture(() => Promise.reject(failure));

    assert.equal(await value.service.elect(token.owner), true);
    value.advance(1000);
    await assert.rejects(value.clock.runDueAtBoundary(), (error: unknown) => error === failure);
    assert.equal(value.service.token, null);
    assert.equal(value.service.ready, false);
    assert.equal(value.clock.snapshot().pendingCallback, false);
    await value.service.close();
    value.clock.assertIdle();
  });
}

for (const state of ["unhealthy", "closing"] as const) {
  void test(`a known overloaded renewal cannot reschedule while ${state}`, async () => {
    const gate = deferred();
    const failure = new AuthorityError("not_started", "OVERLOADED");
    const value = fixture(async () => {
      await gate.promise;

      throw failure;
    });

    assert.equal(await value.service.elect(token.owner), true);
    value.advance(1000);
    const rejected = assert.rejects(
      value.clock.runDueAtBoundary(),
      (error: unknown) => error === failure,
    );
    let closed: Promise<void> | undefined;

    if (state === "unhealthy") {
      Object.defineProperty(value.store, "healthy", { value: false });
    } else {
      closed = value.service.close();
    }

    gate.resolve();
    await rejected;
    await closed;
    assert.equal(value.service.token, null);
    assert.equal(value.clock.snapshot().pendingCallback, false);
    await value.service.close();
    value.clock.assertIdle();
  });
}

void test("final-audit diagnostics preserve a transaction timeout after service and pool closure", async () => {
  const value = fixture(() => Promise.resolve());
  assert.equal(await value.service.elect(token.owner), true);
  await value.service.close();
  value.clock.assertIdle();

  const reason = Object.assign(new Error("private SQL and credentials"), { code: "25P04" });
  let diagnosticReads = 0;
  const snapshot = nativeControlFailureSnapshot({
    error: new Error("private final audit details", { cause: reason }),
    service: value.service,
    originalToken: token,
    renewal: value.clock,
    store: {
      diagnostics() {
        diagnosticReads++;
        return {
          ready: false,
          ledger: "not_sampled",
          firstFailure: null,
          pool: {
            total: 0,
            idle: 0,
            queued: 0,
            fenced: false,
            closed: true,
            configuredMaximumUnits: 4,
            firstFailure: null,
            timings: { recentSlow: [], maximum: null },
          },
        };
      },
    },
  });

  assert.equal(diagnosticReads, 1);
  assert.equal(snapshot.primary.causes[0]?.sqlState, "25P04");
  assert.equal(snapshot.service.ready, false);
  assert.equal(snapshot.service.tokenPresent, false);
  assert.equal(snapshot.store?.pool.closed, true);
  assert.equal(snapshot.store?.pool.total, 0);
  assert.equal(snapshot.renewal?.originalRenewalPending, false);
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.store?.pool));
  assert.equal(JSON.stringify(snapshot).includes("private"), false);
  assert.equal(JSON.stringify(snapshot).includes(token.owner), false);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 8192);
});

void test("native failure projection accepts actual bounded pool diagnostics without opening a connection", (t) => {
  const pool = new FencedPostgresPool({ host: "127.0.0.1", port: 1 });
  t.after(() => pool.close());
  const diagnostics = pool.diagnostics();
  const snapshot = nativeControlFailureSnapshot({
    error: new Error("private diagnostic details"),
    service: undefined,
    originalToken: undefined,
    renewal: undefined,
    store: {
      diagnostics() {
        return {
          ready: false,
          ledger: "not_sampled",
          firstFailure: null,
          pool: diagnostics,
        };
      },
    },
  });

  assert.deepEqual(snapshot.store?.pool.timings, diagnostics.timings);
  assert.equal(snapshot.store?.pool.total, 0);
  assert.equal(JSON.stringify(snapshot).includes("private diagnostic details"), false);
  assert.ok(Object.isFrozen(snapshot.store?.pool.timings));
});

void test("overlapping renewal ownership is rejected before starting another adapter call", async () => {
  const gate = deferred();
  const clock = new NativeRenewalClock({ now: () => 0 });
  const original = clock.ownRenewal(() => gate.promise);
  let duplicateCalls = 0;
  assert.throws(
    () =>
      clock.ownRenewal(() => {
        duplicateCalls++;
        return Promise.resolve();
      }),
    /NATIVE_RENEWAL_OVERLAP_REJECTED/u,
  );
  assert.equal(duplicateCalls, 0);
  gate.resolve();
  await original;
  clock.assertIdle();
});
