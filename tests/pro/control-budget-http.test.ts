import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "node:https";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Clock } from "../../src/execution/application/ports.ts";
import type { ControlEndpoint } from "../../src/execution/application/coordination-service.ts";
import type { ControlCommand } from "../../src/execution/domain/control-contracts.ts";
import { ControlServer } from "../../src/execution/presentation/node/control-server.ts";
import { boundedHttps } from "../../src/execution/infrastructure/http/bounded-https.ts";
import { HttpsMilestones } from "../../src/execution/infrastructure/http/https-milestones.ts";
import { controlTaskBudgetHeader } from "../../src/execution/infrastructure/http/control-budget.ts";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import { deferred, ManualClock } from "../helpers.ts";
import { guardProfile } from "./profiles.mjs";

async function fixture(clock: Clock, endpoint: ControlEndpoint) {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const server = new ControlServer(endpoint, clock, {
    cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
    key: await readFile(join(profile.directory, "server.key"), "utf8"),
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 4, maxTotalSockets: 4 });
  const calls: Promise<unknown>[] = [];
  await server.listen("127.0.0.1", 0);
  const address = server.server.address();
  assert.ok(address && typeof address === "object");
  const origin = `https://127.0.0.1:${address.port}`;

  return {
    server,
    call(command: ControlCommand, budget?: string, milestones?: HttpsMilestones) {
      const result = boundedHttps({
        url: new URL("/v1/control", origin),
        ca,
        token: "c".repeat(64),
        method: "POST",
        input: command,
        headers: {
          "x-pqe-command-id": command.commandId,
          ...(budget === undefined ? {} : { [controlTaskBudgetHeader]: budget }),
        },
        maxBytes: 4096,
        signal: new AbortController().signal,
        deadline: systemClock.now() + 1000,
        clock: systemClock,
        agent,
        ...(milestones ? { milestones } : {}),
      });
      calls.push(result);
      return result;
    },
    async close() {
      await Promise.allSettled(calls);
      agent.destroy();
      await server.close();
    },
  };
}

function begin(operationId: string): Extract<ControlCommand, { kind: "begin" }> {
  return {
    kind: "begin",
    commandId: randomUUID(),
    body: { generation: randomUUID(), operationId, sourceId: "data" },
  };
}

function cleanup(operationId: string): Extract<ControlCommand, { kind: "settle" }> {
  return {
    kind: "settle",
    commandId: randomUUID(),
    body: {
      receipt: { generation: randomUUID(), operationId, sourceId: "data" },
      report: { state: "settled", unknownRemoteOutcomes: 0 },
    },
  };
}

void test(
  "Control HTTPS prioritizes queued ownership before a new intent with an earlier cutoff",
  { timeout: 10000 },
  async () => {
    const clock = new ManualClock();
    const firstEntered = deferred<undefined>();
    const secondEntered = deferred<undefined>();
    const releaseFirst = deferred<undefined>();
    const releaseSecond = deferred<undefined>();
    const laterRead = deferred<undefined>();
    const intentRead = deferred<undefined>();
    const order: string[] = [];
    const endpoint: ControlEndpoint = {
      ready: true,
      async dispatch(command) {
        assert.ok(command.kind === "begin" || command.kind === "settle");
        const name =
          command.kind === "begin" ? command.body.operationId : command.body.receipt.operationId;
        order.push(name);

        if (name === "holder-1") {
          firstEntered.resolve(undefined);
          await releaseFirst.promise;
        } else if (name === "holder-2") {
          secondEntered.resolve(undefined);
          await releaseSecond.promise;
        }

        return { ok: true, value: { committed: true } };
      },
      async lookup() {
        return null;
      },
    };
    const value = await fixture(clock, endpoint);
    const later = cleanup("later-bookkeeping");
    const intent = begin("urgent-intent");
    value.server.server.on("request", (request) => {
      const id = request.headers["x-pqe-command-id"];
      request.once("end", () => {
        if (id === later.commandId) {
          laterRead.resolve(undefined);
        } else if (id === intent.commandId) {
          intentRead.resolve(undefined);
        }
      });
    });

    try {
      const first = value.call(cleanup("holder-1"), "500");
      await firstEntered.promise;
      const second = value.call(cleanup("holder-2"), "500");
      await secondEntered.promise;
      const laterResult = value.call(later, "500");
      await laterRead.promise;
      await setImmediate();
      const intentResult = value.call(intent, "20");
      await intentRead.promise;
      await setImmediate();

      assert.equal(value.server.diagnostics().queues.operations.active, 2);
      assert.equal(value.server.diagnostics().queues.operations.queued, 2);
      releaseFirst.resolve(undefined);
      await Promise.all([first, laterResult, intentResult]);
      assert.deepEqual(order, ["holder-1", "holder-2", "later-bookkeeping", "urgent-intent"]);
      releaseSecond.resolve(undefined);
      await second;
      assert.equal(value.server.diagnostics().queues.operations.active, 0);
      assert.equal(value.server.diagnostics().queues.operations.queued, 0);
    } finally {
      releaseFirst.resolve(undefined);
      releaseSecond.resolve(undefined);
      await value.close();
    }
  },
);

void test(
  "Control HTTPS settles the earlier local expiry before a later remote-urgent settlement",
  { timeout: 10000 },
  async () => {
    const clock = new ManualClock();
    const firstEntered = deferred<undefined>();
    const secondEntered = deferred<undefined>();
    const releaseFirst = deferred<undefined>();
    const releaseSecond = deferred<undefined>();
    const earlierRead = deferred<undefined>();
    const laterRead = deferred<undefined>();
    const order: string[] = [];
    const endpoint: ControlEndpoint = {
      ready: true,
      async dispatch(command) {
        assert.ok(command.kind === "settle");
        const name = command.body.receipt.operationId;
        order.push(name);

        if (name === "holder-1") {
          firstEntered.resolve(undefined);
          await releaseFirst.promise;
        } else if (name === "holder-2") {
          secondEntered.resolve(undefined);
          await releaseSecond.promise;
        } else if (name === "later") {
          clock.advance(15);
        }

        return { ok: true, value: { committed: true } };
      },
      async lookup() {
        return null;
      },
    };
    const value = await fixture(clock, endpoint);
    const earlier = cleanup("earlier");
    const later = cleanup("later");
    value.server.server.on("request", (request) => {
      request.once("end", () => {
        if (request.headers["x-pqe-command-id"] === earlier.commandId) {
          earlierRead.resolve(undefined);
        } else if (request.headers["x-pqe-command-id"] === later.commandId) {
          laterRead.resolve(undefined);
        }
      });
    });

    try {
      const first = value.call(cleanup("holder-1"), "500");
      await firstEntered.promise;
      const second = value.call(cleanup("holder-2"), "500");
      await secondEntered.promise;
      const earlierResult = value.call(earlier, "500");
      await earlierRead.promise;
      await setImmediate();
      clock.advance(90);
      const laterResult = value.call(later, "20");
      await laterRead.promise;
      await setImmediate();
      assert.equal(value.server.diagnostics().queues.operations.active, 2);
      assert.equal(value.server.diagnostics().queues.operations.queued, 2);

      releaseFirst.resolve(undefined);
      await first;
      assert.deepEqual(await earlierResult, {
        commandId: earlier.commandId,
        ok: true,
        value: { committed: true },
      });
      assert.deepEqual(await laterResult, {
        commandId: later.commandId,
        ok: true,
        value: { committed: true },
      });
      assert.deepEqual(order, ["holder-1", "holder-2", "earlier", "later"]);
      assert.equal(clock.now(), 105);
      releaseSecond.resolve(undefined);
      await second;
      assert.equal(value.server.diagnostics().queues.operations.active, 0);
      assert.equal(value.server.diagnostics().queues.operations.queued, 0);
    } finally {
      releaseFirst.resolve(undefined);
      releaseSecond.resolve(undefined);
      await value.close();
    }
  },
);

for (const metadata of [true, false]) {
  void test(
    `Control HTTPS keeps bookkeeping reserved and ${metadata ? "orders each class by hard expiry" : "keeps legacy FIFO without metadata"}`,
    { timeout: 10000 },
    async () => {
      const clock = new ManualClock();
      const firstEntered = deferred<undefined>();
      const releaseFirst = deferred<undefined>();
      const groupRead = deferred<undefined>();
      const rootRead = deferred<undefined>();
      const order: string[] = [];
      const endpoint: ControlEndpoint = {
        ready: true,
        async dispatch(command) {
          if (command.kind === "begin") {
            order.push(command.body.operationId);
            if (command.body.operationId === "holder") {
              firstEntered.resolve(undefined);
              await releaseFirst.promise;
            }
          } else {
            order.push(command.kind);
          }

          return { ok: true, value: { committed: true } };
        },
        async lookup() {
          return null;
        },
      };
      const value = await fixture(clock, endpoint);
      const holder = begin("holder");
      const group = begin("group");
      const root = begin("root");
      value.server.server.on("request", (request) => {
        const id = request.headers["x-pqe-command-id"];
        request.once("end", () => {
          if (id === group.commandId) {
            groupRead.resolve(undefined);
          }
          if (id === root.commandId) {
            rootRead.resolve(undefined);
          }
        });
      });

      try {
        const first = value.call(holder, metadata ? "900" : undefined);
        await firstEntered.promise;
        const groupResult = value.call(group, metadata ? "900" : undefined);
        await groupRead.promise;
        await setImmediate();
        const rootResult = value.call(root, metadata ? "20" : undefined);
        await rootRead.promise;
        await setImmediate();
        assert.equal(value.server.diagnostics().queues.operations.queued, 2);
        const bookkeeping: ControlCommand = {
          kind: "settle",
          commandId: randomUUID(),
          body: {
            receipt: { generation: randomUUID(), operationId: "owned", sourceId: "data" },
            report: { state: "settled", unknownRemoteOutcomes: 0 },
          },
        };
        await value.call(bookkeeping, metadata ? "500" : undefined);
        assert.deepEqual(order, ["holder", "settle"]);
        releaseFirst.resolve(undefined);
        await Promise.all([first, groupResult, rootResult]);
        assert.deepEqual(
          order,
          metadata ? ["holder", "settle", "root", "group"] : ["holder", "settle", "group", "root"],
        );
      } finally {
        releaseFirst.resolve(undefined);
        await value.close();
      }
    },
  );
}

for (const [budget, elapsed] of [
  ["0", 0],
  ["5", 6],
  [undefined, 151],
  ["9007199254740991", 151],
] as const) {
  void test(
    `Control HTTPS refuses late dispatch at ${elapsed}ms with budget ${String(budget)} even when timers have not fired`,
    { timeout: 10000 },
    async () => {
      const clock = new ManualClock();
      let dispatched = 0;
      const endpoint: ControlEndpoint = {
        ready: true,
        async dispatch() {
          dispatched++;
          return { ok: true, value: { committed: true } };
        },
        async lookup() {
          return null;
        },
      };
      const value = await fixture(clock, endpoint);
      value.server.server.on("request", (request) => {
        request.once("end", () => {
          clock.value = elapsed;
        });
      });
      const command = begin("late");
      try {
        assert.deepEqual(await value.call(command, budget), {
          commandId: command.commandId,
          ok: false,
          disposition: "not_started",
          code: "OVERLOADED",
        });
        assert.equal(dispatched, 0);
        assert.equal(value.server.diagnostics().queues.operations.active, 0);
      } finally {
        await value.close();
      }
    },
  );
}

void test(
  "Control HTTPS rejects corrupt scheduling metadata without dispatch",
  { timeout: 10000 },
  async () => {
    const clock = new ManualClock();
    let dispatched = 0;
    const endpoint: ControlEndpoint = {
      ready: true,
      async dispatch() {
        dispatched++;
        return { ok: true, value: { committed: true } };
      },
      async lookup() {
        return null;
      },
    };
    const value = await fixture(clock, endpoint);
    try {
      for (const budget of [
        "",
        "-1",
        "01",
        "1.0",
        "1e3",
        "+1",
        "NaN",
        "9007199254740992",
        "1".repeat(17),
        "10,20",
      ]) {
        const command = begin("invalid-budget");
        assert.deepEqual(await value.call(command, budget), {
          commandId: command.commandId,
          ok: false,
          disposition: "not_started",
          code: "CONTROL_REJECTED",
        });
      }
      assert.equal(dispatched, 0);
      assert.equal(value.server.diagnostics().queues.envelopes.active, 0);
    } finally {
      await value.close();
    }
  },
);

void test(
  "Control HTTPS observes fresh and reused TLS sockets plus bounded server response closure",
  { timeout: 10000 },
  async () => {
    const endpoint: ControlEndpoint = {
      ready: true,
      async dispatch() {
        return { ok: true, value: { committed: true } };
      },
      async lookup() {
        return null;
      },
    };
    const value = await fixture(systemClock, endpoint);
    const closedResponses: { finishListeners: number; closeListeners: number }[] = [];
    const nativeListeners = new WeakMap<
      object,
      {
        finish: ReadonlySet<unknown>;
        close: ReadonlySet<unknown>;
      }
    >();
    value.server.server.prependListener("request", (_request, response) => {
      nativeListeners.set(response, {
        finish: new Set(response.listeners("finish")),
        close: new Set(response.listeners("close")),
      });
    });
    value.server.server.on("request", (_request, response) => {
      response.once("close", () => {
        const baseline = nativeListeners.get(response);
        assert.ok(baseline);
        closedResponses.push({
          finishListeners: response
            .listeners("finish")
            .filter((listener) => !baseline.finish.has(listener)).length,
          closeListeners: response
            .listeners("close")
            .filter((listener) => !baseline.close.has(listener)).length,
        });
      });
    });
    try {
      const first = new HttpsMilestones(systemClock, systemClock.now());
      await value.call(begin("observed-first"), "500", first);
      const second = new HttpsMilestones(systemClock, systemClock.now());
      await value.call(begin("observed-second"), "500", second);
      await setImmediate();
      const firstSnapshot = first.snapshot();
      const secondSnapshot = second.snapshot();
      assert.ok(firstSnapshot);
      assert.ok(secondSnapshot);
      assert.equal(firstSnapshot.reusedSocket, false);
      assert.equal(secondSnapshot.reusedSocket, true);
      for (const snapshot of [firstSnapshot, secondSnapshot]) {
        assert.equal(snapshot.unavailable, false);
        assert.notEqual(snapshot.tlsReadyMs, null);
        assert.notEqual(snapshot.dispatchAttemptedMs, null);
        assert.notEqual(snapshot.requestFinishedMs, null);
        assert.notEqual(snapshot.responseHeadersMs, null);
        assert.notEqual(snapshot.decodedBodyEndedMs, null);
        assert.notEqual(snapshot.requestClosedMs, null);
      }
      assert.equal(closedResponses.length, 2);
      assert.ok(closedResponses.every((response) => response.finishListeners === 0));
      assert.ok(closedResponses.every((response) => response.closeListeners === 0));
      const diagnostic = value.server.diagnostics().maximumTiming;
      assert.ok(diagnostic?.response);
      assert.ok(diagnostic.commandId);
      assert.equal(diagnostic.response.sendState, "attempted");
      assert.equal(diagnostic.response.replyDisposition, "committed");
      assert.notEqual(diagnostic.response.handlerFinishedMs, null);
      assert.notEqual(diagnostic.response.finishMs, null);
      assert.notEqual(diagnostic.response.closeMs, null);
      assert.equal(value.server.diagnostics().queues.operations.active, 0);
    } finally {
      await value.close();
    }
  },
);

void test(
  "Control HTTPS forwards the existing monotonic cutoff and owned abort signal",
  { timeout: 10000 },
  async () => {
    const clock = new ManualClock();
    const endpoint: ControlEndpoint = {
      ready: true,
      async dispatch(_command, _credential, budget) {
        assert.ok(budget);
        assert.equal(budget.clock, clock);
        assert.equal(budget.deadlineAtMs, 25);
        assert.equal(budget.signal.aborted, false);

        return { ok: true, value: { committed: true } };
      },
      async lookup() {
        return null;
      },
    };
    const value = await fixture(clock, endpoint);

    try {
      await value.call(begin("budget-forward"), "25");
    } finally {
      await value.close();
    }
  },
);
