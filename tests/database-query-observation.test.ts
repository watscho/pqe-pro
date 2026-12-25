import assert from "node:assert/strict";
import test from "node:test";
import {
  DatabaseQueryObservation,
  databaseQueryObservationSchema,
  parseDatabaseQueryObservation,
} from "../src/execution/infrastructure/postgres/database-query-observation.ts";

const serverId = "11111111-1111-4111-8111-111111111111";
const firstCommand = "22222222-2222-4222-8222-222222222222";
const secondCommand = "33333333-3333-4333-8333-333333333333";

function controlledClock() {
  let monotonic = 10;
  let wall = 1000;
  let broken = false;

  return {
    clock: {
      monotonicNow() {
        if (broken) {
          throw new Error("Clock unavailable");
        }

        return monotonic;
      },
      wallNow: () => wall,
    },
    set(nextMonotonic: number, nextWall: number) {
      monotonic = nextMonotonic;
      wall = nextWall;
    },
    break() {
      broken = true;
    },
  };
}

void test("database observation separates driver-promise time from later handling", () => {
  const clock = controlledClock();
  const observation = new DatabaseQueryObservation(
    { serverId, commandId: firstCommand },
    { processID: 418 },
    clock.clock,
  );
  clock.set(85, 1075);
  observation.driverSettled();
  clock.set(100, 1090);
  const result = observation.finish();

  assert.deepEqual(result, {
    version: 1,
    serverId,
    commandId: firstCommand,
    backendPid: 418,
    queryStartedAtUnixMs: 1000,
    driverPromiseSettledAtUnixMs: 1075,
    handlingFinishedAtUnixMs: 1090,
    driverPromiseMs: 75,
    handlingMs: 15,
  });
  assert.ok(Object.isFrozen(result));
  databaseQueryObservationSchema.parse(result);
});

void test("overlapping commands and a reused backend retain their own immutable binding", () => {
  const clock = controlledClock();
  const context = { serverId, commandId: firstCommand };
  const firstClient = { processID: 418 };
  const first = new DatabaseQueryObservation(context, firstClient, clock.clock);
  clock.set(20, 1010);
  const second = new DatabaseQueryObservation(
    { serverId, commandId: secondCommand },
    { processID: 419 },
    clock.clock,
  );
  context.commandId = secondCommand;
  firstClient.processID = 999;
  clock.set(40, 1030);
  second.driverSettled();
  const secondResult = second.finish();
  clock.set(60, 1050);
  first.driverSettled();
  const firstResult = first.finish();
  const reused = new DatabaseQueryObservation(
    { serverId, commandId: secondCommand },
    { processID: 418 },
    clock.clock,
  );
  clock.set(70, 1060);
  reused.driverSettled();
  const reusedResult = reused.finish();

  assert.ok(firstResult);
  assert.ok(secondResult);
  assert.ok(reusedResult);
  assert.equal(firstResult.commandId, firstCommand);
  assert.equal(firstResult.backendPid, 418);
  assert.equal(firstResult.driverPromiseMs, 50);
  assert.equal(secondResult.commandId, secondCommand);
  assert.equal(secondResult.backendPid, 419);
  assert.equal(secondResult.driverPromiseMs, 20);
  assert.equal(reusedResult.commandId, secondCommand);
  assert.equal(reusedResult.backendPid, 418);
  assert.equal(reusedResult.driverPromiseMs, 10);
});

void test("observation finalization and driver settlement are idempotent", () => {
  const clock = controlledClock();
  const observation = new DatabaseQueryObservation(
    { serverId, commandId: firstCommand },
    { processID: 418 },
    clock.clock,
  );
  clock.set(30, 1020);
  observation.driverSettled();
  clock.set(40, 1030);
  observation.driverSettled();
  const result = observation.finish();
  clock.break();
  observation.driverSettled();

  assert.ok(result);
  assert.equal(result.driverPromiseMs, 20);
  assert.equal(result.handlingMs, 10);
  assert.equal(observation.finish(), result);
});

void test("finishing without a settled driver promise publishes no partial observation", () => {
  const observation = new DatabaseQueryObservation(
    { serverId, commandId: firstCommand },
    { processID: 418 },
    controlledClock().clock,
  );

  assert.equal(observation.finish(), undefined);
  observation.driverSettled();
  assert.equal(observation.finish(), undefined);
});

void test("invalid PID, context and unknown fields omit correlation without coercion", () => {
  for (const context of [
    null,
    "private context",
    { serverId, commandId: firstCommand, password: "private" },
    { serverId: "wrong", commandId: firstCommand },
    { serverId, commandId: firstCommand, [Symbol("private")]: true },
  ]) {
    const observation = new DatabaseQueryObservation(context, { processID: 418 });
    assert.doesNotThrow(() => observation.driverSettled());
    assert.equal(observation.finish(), undefined);
  }

  for (const pid of [undefined, "418", 0, -1, 1.5, NaN, Infinity, 2147483648]) {
    const observation = new DatabaseQueryObservation(
      { serverId, commandId: firstCommand },
      { processID: pid },
    );
    observation.driverSettled();
    assert.equal(observation.finish(), undefined);
  }
});

void test("context and client getters, proxies and unrelated connection secrets are never read", () => {
  let reads = 0;
  const client = {
    processID: 418,
    get password() {
      reads++;
      throw new Error("private");
    },
  };
  const hostileContext = {
    get serverId() {
      reads++;
      throw new Error("private");
    },
    commandId: firstCommand,
  };
  const hostileClient = {
    get processID() {
      reads++;
      throw new Error("private");
    },
  };
  const proxy = new Proxy(
    {},
    {
      ownKeys() {
        reads++;
        throw new Error("private");
      },
      getOwnPropertyDescriptor() {
        reads++;
        throw new Error("private");
      },
    },
  );

  for (const [context, connection] of [
    [{ serverId, commandId: firstCommand }, client],
    [hostileContext, client],
    [proxy, client],
    [{ serverId, commandId: firstCommand }, hostileClient],
    [{ serverId, commandId: firstCommand }, proxy],
  ]) {
    const observation = new DatabaseQueryObservation(context, connection);
    assert.doesNotThrow(() => observation.driverSettled());
    assert.doesNotThrow(() => observation.finish());
  }

  assert.equal(reads, 0);
  assert.equal(parseDatabaseQueryObservation(proxy), undefined);
  assert.equal(reads, 0);
});

void test("invalid clock readings at every phase permanently omit correlation", () => {
  for (const phase of ["start", "settle", "finish"] as const) {
    const invalidReadings: readonly (readonly [number, number])[] = [
      [NaN, 1100],
      [Infinity, 1100],
      [-1, 1100],
      [30, NaN],
      [30, Infinity],
      [30, -1],
      [30, 1.5],
    ];

    for (const [monotonic, wall] of invalidReadings) {
      const clock = controlledClock();
      if (phase === "start") {
        clock.set(monotonic, wall);
      }

      const observation = new DatabaseQueryObservation(
        { serverId, commandId: firstCommand },
        { processID: 418 },
        clock.clock,
      );
      if (phase === "settle") {
        clock.set(monotonic, wall);
      } else {
        clock.set(20, 1010);
      }
      observation.driverSettled();
      if (phase === "finish") {
        clock.set(monotonic, wall);
      }

      assert.equal(observation.finish(), undefined, `${phase}: ${monotonic}/${wall}`);
      clock.set(100, 1200);
      observation.driverSettled();
      assert.equal(observation.finish(), undefined);
    }
  }
});

void test("wall or monotonic clock reversal cannot become a valid later correlation", () => {
  for (const phase of ["settle", "finish"] as const) {
    for (const clockKind of ["monotonic", "wall"] as const) {
      const clock = controlledClock();
      const observation = new DatabaseQueryObservation(
        { serverId, commandId: firstCommand },
        { processID: 418 },
        clock.clock,
      );
      if (phase === "settle") {
        clock.set(clockKind === "monotonic" ? 5 : 20, clockKind === "wall" ? 999 : 1010);
      } else {
        clock.set(20, 1010);
      }
      observation.driverSettled();
      if (phase === "finish") {
        clock.set(clockKind === "monotonic" ? 15 : 30, clockKind === "wall" ? 1005 : 1020);
      }

      assert.equal(observation.finish(), undefined);
      clock.set(100, 1200);
      observation.driverSettled();
      assert.equal(observation.finish(), undefined);
    }
  }
});

void test("clock exceptions cannot escape observation or reopen a finalized snapshot", () => {
  for (const phase of ["start", "settle", "finish"] as const) {
    const clock = controlledClock();
    if (phase === "start") {
      clock.break();
    }

    const observation = new DatabaseQueryObservation(
      { serverId, commandId: firstCommand },
      { processID: 418 },
      clock.clock,
    );
    if (phase === "settle") {
      clock.break();
    }
    assert.doesNotThrow(() => observation.driverSettled());
    if (phase === "finish") {
      clock.break();
    }

    assert.equal(observation.finish(), undefined);
  }
});
