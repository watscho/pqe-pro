import assert from "node:assert/strict";
import test from "node:test";
import type {
  CallContext,
  SourceAdapter,
  SourceReservation,
} from "../src/execution/application/generic-contracts.ts";
import { optionalSourcePolicy } from "../src/reference/application/optional-policy.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";

void test("trusted optional containment preserves required/cleanup eligibility and every bound private adapter method", async () => {
  let enabled = true;
  class Adapter implements SourceAdapter {
    readonly id = "guarded";
    readonly kind = "http";
    readonly capacity = 2;
    readonly rootReserve = 1;
    readonly maxQueuedTasks = 4;
    readonly maxBatchSize = 18;
    readonly maxDurationMs = 900;
    readonly capacityScope = "local_io";
    #marker = "private-adapter-instance";
    #releases = 0;
    get releases() {
      return this.#releases;
    }
    healthy() {
      return this.#marker.length > 0;
    }
    intentIdentity() {
      return { marker: this.#marker };
    }
    start(): never {
      throw new Error(this.#marker);
    }
    reserve(context: CallContext): Promise<SourceReservation> {
      assert.equal(context.requestId, "policy-contract");
      assert.equal(this.#marker, "private-adapter-instance");
      let released = false;

      return Promise.resolve(
        Object.freeze({
          start: this.start.bind(this),
          release: () => {
            if (released) {
              return;
            }

            released = true;
            this.#releases++;
          },
        }),
      );
    }
  }
  const adapter = new Adapter();
  const policy = optionalSourcePolicy(adapter, () => enabled);
  assert.equal(Object.isFrozen(policy), true);
  assert.equal(policy.featureEnabled?.("group"), true);
  enabled = false;
  assert.equal(policy.featureEnabled?.("group"), false);
  for (const kind of ["identity", "authorization", "root", "startup", "cancel", "probe"] as const) {
    assert.equal(policy.featureEnabled?.(kind), true);
  }
  assert.equal(policy.healthy?.(), true);
  assert.equal(policy.capacity, 2);
  assert.equal(policy.rootReserve, 1);
  assert.equal(policy.maxQueuedTasks, 4);
  assert.equal(policy.maxDurationMs, 900);
  const context = {
    ...callContext({
      requestId: "policy-contract",
      operationId: "policy-contract:root",
      tenantId: "tenant-1",
      kind: "root",
      signal: new AbortController().signal,
      clock: systemClock,
      deadlineAtMs: systemClock.now() + 900,
    }),
    async acquired() {
      /* This pure adapter test owns no external acquisition. */
    },
  };
  assert.deepEqual(policy.intentIdentity?.(context), { marker: "private-adapter-instance" });
  assert.throws(() => policy.start({}, context), /private-adapter-instance/u);
  const reservation = await policy.reserve?.(context);
  assert.ok(reservation);
  assert.throws(() => reservation.start({}, context), /private-adapter-instance/u);
  reservation.release();
  reservation.release();
  assert.equal(adapter.releases, 1);
});

void test("host optional policy preserves an adapter's independent feature refusal", () => {
  const adapter: SourceAdapter = {
    id: "disabled",
    kind: "http",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxBatchSize: 1,
    maxDurationMs: 1,
    capacityScope: "local_io",
    featureEnabled: () => false,
    start() {
      throw new Error("NO_DISPATCH_EXPECTED");
    },
  };
  const policy = optionalSourcePolicy(adapter, () => true);
  assert.equal(policy.featureEnabled?.("root"), false);
  assert.equal(policy.featureEnabled?.("group"), false);
  assert.equal(typeof policy.reserve, "undefined");
  assert.equal(Object.hasOwn(policy, "reserve"), false);
});
