import assert from "node:assert/strict";
import test from "node:test";
import { FairAdmission, AdmissionError } from "../src/execution/application/admission.ts";
import type { Clock } from "../src/execution/application/ports.ts";
import {
  controlTaskBudgetHeader,
  encodeControlTaskBudget,
  parseControlTaskBudget,
} from "../src/execution/infrastructure/http/control-budget.ts";
import { relayBudgetHeaders } from "./pro/control-fault-relay.ts";

class PausedClock implements Clock {
  value = 0;
  timers = new Set<() => void>();
  onCancel: (() => void) | undefined;
  now(): number {
    return this.value;
  }
  schedule(callback: () => void): () => void {
    this.timers.add(callback);
    return () => {
      this.timers.delete(callback);
      this.onCancel?.();
    };
  }
}

void test("the control relay forwards only the budget left at upstream dispatch", () => {
  const clock = new PausedClock();
  clock.value = 100;
  const dispatch = relayBudgetHeaders("50", clock);
  clock.value = 117.5;
  assert.deepEqual(dispatch(), { [controlTaskBudgetHeader]: "32" });
  clock.value = 151;
  assert.deepEqual(dispatch(), { [controlTaskBudgetHeader]: "0" });
  assert.deepEqual(relayBudgetHeaders(undefined, clock)(), {});
  assert.throws(() => relayBudgetHeaders("050", clock));
});

for (const priority of [undefined, "root_priority", "deadline_with_reserve"] as const) {
  void test(`admission ${priority ?? "default"} orders intent against a bookkeeping burst`, async () => {
    const clock = new PausedClock();
    const gate = new FairAdmission(2, 8, 1, clock, priority);
    const request = {
      tenant: "control",
      root: true,
      deadline: 100,
      signal: new AbortController().signal,
    };
    const firstHolder = await gate.acquire(request);
    const secondHolder = await gate.acquire(request);
    const order: string[] = [];
    const queued = [
      { name: "cleanup-1", root: true, orderingDeadline: 500 },
      { name: "cleanup-2", root: true, orderingDeadline: 500 },
      { name: "cleanup-3", root: true, orderingDeadline: 500 },
      { name: "intent", root: false, orderingDeadline: 200 },
    ].map(({ name, root, orderingDeadline }) =>
      gate.acquire({ ...request, root, orderingDeadline }).then((lease) => {
        order.push(name);
        assert.equal(gate.active, 2);
        lease.release();
      }),
    );

    try {
      firstHolder.release();
      await Promise.all(queued);
      assert.deepEqual(
        order,
        priority === "deadline_with_reserve"
          ? ["intent", "cleanup-1", "cleanup-2", "cleanup-3"]
          : ["cleanup-1", "cleanup-2", "cleanup-3", "intent"],
      );
    } finally {
      gate.drain();
      firstHolder.release();
      secondHolder.release();
      await Promise.allSettled(queued);
    }

    assert.equal(gate.active, 0);
    assert.equal(gate.queued, 0);
    assert.equal(clock.timers.size, 0);
  });
}

void test("deadline control ordering preserves the reserved bookkeeping slot", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(2, 4, 1, clock, "deadline_with_reserve");
  const request = {
    tenant: "control",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  let intentGranted = false;
  const intent = gate.acquire({ ...request, orderingDeadline: 1 }).then((lease) => {
    intentGranted = true;
    return lease;
  });
  const cleanup = await gate.acquire({ ...request, root: true, orderingDeadline: 500 });

  assert.equal(gate.active, 2);
  assert.equal(intentGranted, false);
  cleanup.release();
  assert.equal(gate.active, 1);
  assert.equal(intentGranted, false);
  holder.release();
  const intentLease = await intent;
  intentLease.release();

  assert.equal(gate.active, 0);
  assert.equal(gate.queued, 0);
  assert.equal(clock.timers.size, 0);
});

void test("deadline control ordering keeps tenant round robin across ownership classes", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 8, 0, clock, "deadline_with_reserve");
  const request = {
    tenant: "holder",
    root: true,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const order: string[] = [];
  const queued = [
    { tenant: "a", root: true, orderingDeadline: 900 },
    { tenant: "b", root: true, orderingDeadline: 100 },
    { tenant: "a", root: false, orderingDeadline: 200 },
    { tenant: "b", root: false, orderingDeadline: 600 },
  ].map((entry) =>
    gate.acquire({ ...request, ...entry }).then((lease) => {
      order.push(entry.tenant + String(entry.orderingDeadline));
      lease.release();
    }),
  );

  holder.release();
  await Promise.all(queued);

  assert.deepEqual(order, ["a200", "b100", "a900", "b600"]);
  assert.equal(gate.active, 0);
  assert.equal(clock.timers.size, 0);
});

void test("an earlier bookkeeping deadline wins the shared control slot", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 4, 0, clock, "deadline_with_reserve");
  const request = {
    tenant: "control",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const order: string[] = [];
  const intent = gate.acquire({ ...request, orderingDeadline: 200 }).then((lease) => {
    order.push("intent");
    lease.release();
  });
  const cleanup = gate.acquire({ ...request, root: true, orderingDeadline: 50 }).then((lease) => {
    order.push("cleanup");
    lease.release();
  });

  holder.release();
  await Promise.all([intent, cleanup]);

  assert.deepEqual(order, ["cleanup", "intent"]);
  assert.equal(gate.active, 0);
  assert.equal(clock.timers.size, 0);
});

void test("deadline control ordering refuses late grants with delayed timer callbacks", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 2, 0, clock, "deadline_with_reserve");
  const request = {
    tenant: "control",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const pending = gate.acquire({ ...request, deadline: 10, orderingDeadline: 900 });
  const rejected = assert.rejects(
    pending,
    (error: unknown) => error instanceof AdmissionError && error.code === "DEADLINE_EXCEEDED",
  );
  clock.onCancel = () => {
    clock.value = 11;
  };

  holder.release();
  await rejected;

  assert.equal(gate.active, 0);
  assert.equal(gate.queued, 0);
  assert.equal(clock.timers.size, 0);
});

void test("deadline control ordering releases a cancelled queued intent", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 2, 0, clock, "deadline_with_reserve");
  const request = {
    tenant: "control",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const cancellation = new AbortController();
  const pending = gate.acquire({ ...request, signal: cancellation.signal, orderingDeadline: 1 });
  const rejected = assert.rejects(
    pending,
    (error: unknown) => error instanceof AdmissionError && error.code === "CANCELLED",
  );

  cancellation.abort();
  await rejected;
  holder.release();

  assert.equal(gate.active, 0);
  assert.equal(gate.queued, 0);
  assert.equal(clock.timers.size, 0);
});

void test("admission rejects an unknown priority policy at the runtime boundary", () => {
  for (const value of ["unknown", null, true, {}]) {
    assert.throws(
      () => Reflect.construct(FairAdmission, [2, 16, 1, new PausedClock(), value]),
      /INVALID_ADMISSION_PRIORITY/u,
    );
  }
});

void test("control budget is a canonical relative integer without wall-clock coercion", () => {
  assert.equal(encodeControlTaskBudget(200, 60.25), "139");
  assert.equal(encodeControlTaskBudget(200, 201), "0");
  assert.equal(parseControlTaskBudget(undefined), undefined);
  assert.equal(parseControlTaskBudget("0"), 0);
  assert.equal(parseControlTaskBudget("900"), 900);
  assert.equal(parseControlTaskBudget(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
});

for (const [name, input] of [
  ["number", 100],
  ["duplicate array", ["100", "200"]],
  ["negative", "-1"],
  ["decimal", "1.0"],
  ["exponent", "1e3"],
  ["empty", ""],
  ["leading zero", "01"],
  ["sign", "+1"],
  ["whitespace", " 1"],
  ["trailing newline", "1\n"],
  ["trailing carriage return", "1\r"],
  ["joined duplicates", "100,200"],
  ["unsafe integer", "9007199254740992"],
  ["oversized", "1".repeat(17)],
] as const) {
  void test(`control budget rejects ${name}`, () => {
    assert.throws(() => parseControlTaskBudget(input));
  });
}

void test("control budget encoding rejects invalid clocks and unsafe differences", () => {
  assert.throws(() => encodeControlTaskBudget(Infinity, 0));
  assert.throws(() => encodeControlTaskBudget(200, NaN));
  assert.throws(() => encodeControlTaskBudget(Number.MAX_SAFE_INTEGER + 1, 0));
});

void test("remote task urgency orders one tenant without extending its hard admission expiry", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 4, 0, clock);
  const request = {
    tenant: "tenant",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const order: string[] = [];
  const group = gate.acquire({ ...request, orderingDeadline: 900 }).then((lease) => {
    order.push("group");
    return lease;
  });
  const root = gate.acquire({ ...request, orderingDeadline: 200 }).then((lease) => {
    order.push("root");
    return lease;
  });
  holder.release();
  const rootLease = await root;
  assert.deepEqual(order, ["root"]);
  rootLease.release();
  const groupLease = await group;
  groupLease.release();
  assert.deepEqual(order, ["root", "group"]);
  assert.equal(gate.active, 0);
  assert.equal(gate.queued, 0);
  assert.equal(clock.timers.size, 0);
});

void test("task urgency preserves cross-tenant round robin and the bookkeeping reserve", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(2, 8, 1, clock);
  const request = {
    tenant: "holder",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const order: string[] = [];
  const queued = (
    [
      ["a", 100],
      ["b", 900],
      ["a", 50],
      ["b", 800],
    ] as const
  ).map(([tenant, orderingDeadline]) => {
    return gate.acquire({ ...request, tenant, orderingDeadline }).then((lease) => {
      order.push(tenant + String(orderingDeadline));
      return lease;
    });
  });
  const bookkeeping = await gate.acquire({
    ...request,
    tenant: "owner",
    root: true,
    orderingDeadline: 500,
  });
  assert.equal(gate.active, 2);
  assert.deepEqual(order, []);
  bookkeeping.release();
  holder.release();
  const aFirst = await queued[2];
  assert.ok(aFirst);
  aFirst.release();
  const bFirst = await queued[3];
  assert.ok(bFirst);
  bFirst.release();
  const aSecond = await queued[0];
  assert.ok(aSecond);
  aSecond.release();
  const bSecond = await queued[1];
  assert.ok(bSecond);
  bSecond.release();
  assert.deepEqual(order, ["a50", "b800", "a100", "b900"]);
  assert.equal(clock.timers.size, 0);
});

void test("queued ordering cannot grant an expired task when timers are delayed", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 2, 0, clock);
  const request = {
    tenant: "tenant",
    root: false,
    deadline: 100,
    signal: new AbortController().signal,
  };
  const holder = await gate.acquire(request);
  const pending = gate.acquire({ ...request, deadline: 10, orderingDeadline: 900 });
  const rejected = assert.rejects(
    pending,
    (error: unknown) => error instanceof AdmissionError && error.code === "DEADLINE_EXCEEDED",
  );
  clock.onCancel = () => {
    clock.value = 11;
  };
  holder.release();
  await rejected;
  assert.equal(gate.active, 0);
  assert.equal(gate.queued, 0);
  assert.equal(clock.timers.size, 0);
});

void test("invalid ordering deadlines do not create queued work", async () => {
  const clock = new PausedClock();
  const gate = new FairAdmission(1, 2, 0, clock);
  for (const orderingDeadline of [NaN, Infinity, -Infinity]) {
    await assert.rejects(
      gate.acquire({
        tenant: "tenant",
        root: false,
        deadline: 100,
        orderingDeadline,
        signal: new AbortController().signal,
      }),
      /INVALID_ADMISSION_REQUEST/u,
    );
  }
  assert.equal(gate.active, 0);
  assert.equal(clock.timers.size, 0);
});
