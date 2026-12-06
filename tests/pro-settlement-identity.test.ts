import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import https, { Agent } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { Pool, Query } from "pg";
import { z } from "zod";
import type { Clock } from "../src/execution/application/ports.ts";
import type {
  SourceAdapter,
  SourceContext,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import {
  controlCommandSchema,
  settlementSchema,
  type ControlCommand,
} from "../src/execution/domain/control-contracts.ts";
import { AuthorityClient } from "../src/execution/infrastructure/coordination/client.ts";
import { commandHash } from "../src/execution/infrastructure/coordination/command-hash.ts";
import { PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import { postgresStartupSession } from "./postgres-startup-fixture.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const backendStart = "2026-10-27 00:00:00+00";
const identity = Object.freeze({
  serverId,
  database: "owned_test",
  role: "owned_reader",
  pid: 202,
  backendStart,
  generation,
});
const binding = {
  generation,
  runtimeId: "settlement-identity-runtime",
  containerId: "a".repeat(64),
  artifactHash: "b".repeat(64),
  bootId: "33333333-3333-4333-8333-333333333333",
};
const ca = "Test CA; HTTPS requests are intercepted before transport construction";

class TestRequest extends EventEmitter {
  #closed = false;
  readonly headers = new Map<string, string>();
  #dispatch: (body: unknown, request: TestRequest) => void;
  constructor(dispatch: (body: unknown, request: TestRequest) => void) {
    super();
    this.#dispatch = dispatch;
    const socket = new TLSSocket(new Socket());
    socket.authorized = true;
    this.once("close", () => socket.destroy());
    queueMicrotask(() => {
      this.emit("socket", socket);
      socket.emit("secureConnect");
    });
  }
  setHeader(name: string, value: string): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }
  end(body: unknown): void {
    assert.ok(Buffer.isBuffer(body));
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    queueMicrotask(() => this.#dispatch(parsed, this));
  }
  respond(body: unknown): void {
    assert.equal(this.#closed, false);
    const response = Object.assign(new PassThrough(), {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      complete: true,
    });
    response.once("end", () => this.destroy());
    this.emit("response", response);
    response.end(Buffer.from(JSON.stringify(body)));
  }
  destroy(): this {
    if (!this.#closed) {
      this.#closed = true;
      queueMicrotask(() => this.emit("close"));
    }
    return this;
  }
}

async function authorityFixture(t: TestContext, rejectAcquired = false) {
  const timers = new Set<() => void>();
  // Time stands still unless a test advances it; due timers then run in order.
  let now = 0;
  const due = new Map<() => void, number>();
  const clock: Clock = {
    now: () => now,
    schedule(callback, delayMs) {
      timers.add(callback);
      due.set(callback, now + Math.max(0, delayMs));
      return () => {
        timers.delete(callback);
        due.delete(callback);
      };
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [callback, at] of [...due].sort((a, b) => a[1] - b[1])) {
      if (at <= now) {
        timers.delete(callback);
        due.delete(callback);
        callback();
      }
    }
  };
  const commands: ControlCommand[] = [];
  const paths: string[] = [];
  const requests = new Set<TestRequest>();
  const agents = new Set<Agent>();
  const replacement = t.mock.method(https, "request", (url: unknown, raw: unknown) => {
    assert.ok(url instanceof URL);
    const options = z
      .object({
        ca: z.literal(ca),
        servername: z.literal("localhost"),
        rejectUnauthorized: z.literal(true),
        minVersion: z.literal("TLSv1.2"),
        agent: z.instanceof(Agent),
      })
      .parse(raw);
    agents.add(options.agent);
    const request = new TestRequest((body, owned) => {
      paths.push(url.pathname);
      assert.equal(
        url.pathname,
        "/v1/control",
        "A definite rejection must not trigger lookup or replay",
      );
      const command = controlCommandSchema.parse(body);
      commands.push(command);
      const reply = (value: unknown) =>
        owned.respond({ commandId: command.commandId, ok: true, value });
      if (command.kind === "boot") {
        reply({ ...binding, allocations: [{ serverId, units: 13 }] });
      } else if (command.kind === "begin") {
        const { generation, operationId, sourceId } = command.body;
        reply({ generation, operationId, sourceId });
      } else if (
        command.kind === "acquired" &&
        rejectAcquired &&
        command.body.receipt.sourceId === "data"
      ) {
        owned.respond({
          commandId: command.commandId,
          ok: false,
          disposition: "not_started",
          code: "OVERLOADED",
        });
      } else {
        reply({ committed: true });
      }
    });
    requests.add(request);
    request.once("close", () => requests.delete(request));
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => {
    replacement.mock.restore();
    syncBuiltinESMExports();
    for (const request of requests) {
      request.destroy();
    }
    for (const agent of agents) {
      agent.destroy();
    }
  });
  const authority = new AuthorityClient({
    endpoint: "https://127.0.0.1:1",
    servername: "localhost",
    ca,
    credential: "c".repeat(64),
    binding,
    clock,
  });
  await authority.verify();
  const context = callContext({
    requestId: "identity-report",
    operationId: "identity-report:labels:1",
    tenantId: "tenant-1",
    kind: "group",
    deadlineAtMs: 200,
    signal: new AbortController().signal,
    clock,
  });
  return { authority, context, commands, paths, timers, clock, advance };
}

for (const state of ["settled", "debt"] as const) {
  void test(`AuthorityClient preserves known resource identity in a ${state} report after acquired rejection`, async (t) => {
    const value = await authorityFixture(t, true);
    const receipt = await value.authority.begin(value.context, "data");
    await assert.rejects(
      value.authority.acquired(receipt, identity),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "OVERLOADED",
    );
    await value.authority.settle(receipt, {
      state,
      unknownRemoteOutcomes: 0,
      resourceIdentity: identity,
    });
    const command = value.commands.at(-1);
    assert.ok(command?.kind === "settle");
    assert.deepEqual(command.body, {
      receipt,
      report: { state, unknownRemoteOutcomes: 0, resourceIdentity: identity },
    });
    assert.deepEqual(
      value.commands.map((command) => command.kind),
      ["boot", "begin", "acquired", "settle"],
    );
    assert.equal(value.paths.length, 4);
    assert.equal(value.timers.size, 0);
    value.authority.close();
  });

  void test(`AuthorityClient leaves the identity-free ${state} report body and command hash unchanged`, async (t) => {
    const value = await authorityFixture(t);
    const receipt = await value.authority.begin(value.context, "local-source");
    const legacyBody = { receipt, report: { state, unknownRemoteOutcomes: 0 } };
    await value.authority.settle(receipt, legacyBody.report);
    const command = value.commands.at(-1);
    assert.ok(command?.kind === "settle");
    assert.deepEqual(command.body, legacyBody);
    assert.equal(Object.hasOwn(command.body.report, "resourceIdentity"), false);
    assert.equal(commandHash("settle", command.body), commandHash("settle", legacyBody));
    assert.deepEqual(
      value.commands.map((command) => command.kind),
      ["boot", "begin", "settle"],
    );
    assert.equal(value.timers.size, 0);
    value.authority.close();
  });
}

void test("settlement report remains strict and preserves bounded opaque server resource identity", () => {
  const report = { state: "debt", unknownRemoteOutcomes: 0, resourceIdentity: identity };
  assert.deepEqual(settlementSchema.parse(report), report);
  assert.deepEqual(settlementSchema.extend({}).parse(report), report);
  for (const extra of [{ credential: "must-not-enter-report" }, { businessContext: {} }]) {
    assert.equal(settlementSchema.safeParse({ ...report, ...extra }).success, false);
  }
  for (const invalid of [
    { ["k".repeat(65)]: "value" },
    { value: "x".repeat(257) },
    { pid: 1.5 },
    { nested: {} },
  ]) {
    assert.equal(
      settlementSchema.safeParse({ ...report, resourceIdentity: invalid }).success,
      false,
    );
  }
});

async function postgresFixture(t: TestContext, absent: boolean) {
  const value = await authorityFixture(t, true);
  const sockets: TLSSocket[] = [];
  const releases: { readonly pid: number; readonly destroy: boolean }[] = [];
  const probed: { readonly pid: number; readonly backendStart: string }[] = [];
  const response = (rows: readonly Record<string, unknown>[]) => ({
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  });
  const client = (pid: number) => {
    const socket = new TLSSocket(new Socket());
    socket.authorized = true;
    sockets.push(socket);
    const result = Object.assign(new BoundedPostgresClient(), {
      processID: pid,
      secretKey: 17,
      release(destroy?: boolean | Error) {
        releases.push({ pid, destroy: destroy === true });
      },
    });
    Reflect.set(result.connection, "stream", socket);
    return result;
  };
  const business = client(identity.pid);
  const probe = client(303);
  const metadata = (pid: number) => ({
    pid,
    backendStart,
    database: identity.database,
    role: identity.role,
    version: 170000,
    serverVersion: "17.unit",
    readonly: "on",
    marker: serverId,
    rolsuper: false,
    rolbypassrls: false,
    rolcreatedb: false,
    rolcreaterole: false,
  });
  t.mock.method(business, "query", (input: unknown) => {
    assert.equal(input instanceof Query, false, "Business SQL cannot follow acquired rejection");
    const query =
      typeof input === "string"
        ? { text: input, values: undefined }
        : z.object({ text: z.string(), values: z.array(z.unknown()).optional() }).parse(input);
    if (query.text.includes("pg_backend_pid")) {
      assert.equal(
        typeof input,
        "string",
        "The retained registered session needs only startup metadata",
      );
      return Promise.resolve(response([metadata(identity.pid)]));
    }
    if (query.text.includes("AS qualified")) {
      assert.deepEqual(query.values, [["work.items"]]);
      return Promise.resolve(response([{ qualified: true }]));
    }

    assert.equal(
      query.text,
      "ROLLBACK",
      "Rejected acquired ACK permits cleanup only, never transaction or business dispatch",
    );
    return Promise.resolve(response([]));
  });
  t.mock.method(probe, "query", (input: unknown) => {
    if (typeof input === "string") {
      assert.ok(input.includes('AS "backendStart"'));
      return Promise.resolve(response([metadata(303)]));
    }
    const text = z.object({ text: z.string() }).parse(input).text;
    if (text.includes("AS qualified")) {
      return Promise.resolve(response([{ qualified: true }]));
    }

    const query = z
      .object({ values: z.tuple([z.literal(identity.pid), z.literal(backendStart)]) })
      .parse(input);
    assert.ok(text.includes("NOT EXISTS(SELECT 1 FROM pg_stat_activity"));
    assert.deepEqual(query.values, [identity.pid, backendStart]);
    probed.push({ pid: query.values[0], backendStart: query.values[1] });
    return Promise.resolve(response([{ marker: serverId, absent }]));
  });
  const warm = Array.from({ length: 5 }, (_, index) =>
    postgresStartupSession(t, {
      pid: 110 + index,
      backendStart,
      database: identity.database,
      role: identity.role,
      serverId,
      major: 17,
      serverVersion: "17.unit",
      rlsRelations: ["work.items"],
    }),
  );
  const connections = [business, ...warm.map((session) => session.client)];
  let businessCheckouts = 0;
  let probeCheckouts = 0;
  t.mock.method(Pool.prototype, "connect", function (this: Pool) {
    if (z.string().parse(this.options.application_name).startsWith("pqe.probe.")) {
      probeCheckouts++;
      return Promise.resolve(probe);
    }

    businessCheckouts++;
    const next = connections.shift();
    assert.ok(next, "Only predetermined, unconnected unit clients may be acquired");
    return Promise.resolve(next);
  });
  const physical = new PhysicalOperations(value.authority, value.clock, generation);
  const source = new PostgresSource(
    {
      id: "data",
      serverId,
      host: "127.0.0.1",
      port: 1,
      database: identity.database,
      user: identity.role,
      password: "test-only-business-password",
      servername: "localhost",
      ca: "unit-certificate".repeat(8),
      expectedMajor: 17,
      rlsRelations: ["work.items"],
      generation,
      capacity: 6,
      rootReserve: 2,
      maxQueuedTasks: 32,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    },
    [
      {
        id: "work.labels",
        text: "SELECT id FROM work.items",
        parameters: z.tuple([]),
        row: z.strictObject({ id: z.string() }),
        maxRows: 18,
        maxBytes: 4096,
      },
    ],
    physical,
  );
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    const debt = source.snapshot().debt;
    await source.close();
    assert.equal(
      source.snapshot().debt,
      debt,
      "Closing owned transports cannot clear durable debt",
    );
  });
  await source.verify();
  assert.deepEqual(releases, [{ pid: 303, destroy: false }]);
  assert.deepEqual(source.snapshot().pool, { total: 6, idle: 6, queued: 0 });
  const receipt = await value.authority.begin(value.context, source.id);
  let acquired: Readonly<Record<string, string | number>> | undefined;
  const context: SourceContext = {
    ...value.context,
    async acquired(resource) {
      acquired = resource;
      await value.authority.acquired(receipt, resource);
    },
  };
  const operation = source.start({ variant: "work.labels", parameters: [] }, context);
  const rejected = assert.rejects(
    operation.result,
    (error: unknown) => error instanceof TaskFailure && error.code === "UPSTREAM_ERROR",
  );
  // The absence proof rechecks every 25 ms until its 500 ms deadline; advance time to let it.
  let finished = false;
  void operation.settled.then(() => {
    finished = true;
  });
  for (let step = 0; step < 40 && !finished; step++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    value.advance(25);
  }
  await rejected;
  const report = await operation.settled;
  await value.authority.settle(receipt, report);
  return {
    ...value,
    source,
    report,
    receipt,
    acquired,
    probed,
    releases,
    businessCheckouts,
    probeCheckouts,
  };
}

for (const absent of [true, false]) {
  void test(`PostgreSQL ${absent ? "settlement" : "debt"} retains the full acquired identity after a rejected receipt acknowledgement`, async (t) => {
    const value = await postgresFixture(t, absent);
    assert.deepEqual(value.acquired, identity);
    assert.deepEqual(value.report, {
      state: absent ? "settled" : "debt",
      unknownRemoteOutcomes: 0,
      resourceIdentity: identity,
    });
    assert.equal(value.report.resourceIdentity, value.acquired);
    assert.equal(Object.isFrozen(value.report.resourceIdentity), true);
    const final = value.commands.at(-1);
    assert.ok(final?.kind === "settle");
    assert.deepEqual(final.body, { receipt: value.receipt, report: value.report });
    assert.equal(JSON.stringify(final.body).includes("test-only-business-password"), false);
    assert.equal(value.source.snapshot().businessStatements, 0);
    assert.equal(value.source.snapshot().debt, absent ? 0 : 1);
    // An absent backend is proven by the first query; a present one is asked again every 25 ms
    // while another interval fits in the 500 ms deadline.
    assert.deepEqual(
      value.probed,
      Array.from({ length: absent ? 1 : 20 }, () => ({ pid: identity.pid, backendStart })),
    );
    assert.equal(
      value.businessCheckouts,
      6,
      "The business loan reuses a qualified startup checkout",
    );
    assert.equal(
      value.probeCheckouts,
      2,
      "Startup and exact absence use the separately selected probe pool",
    );
    assert.deepEqual(
      value.releases.filter((release) => release.pid === identity.pid),
      [{ pid: identity.pid, destroy: true }],
    );
    assert.equal(value.timers.size, 0);
    assert.equal(
      value.commands.filter(
        (command) => command.kind === "acquired" && command.body.receipt.sourceId === "data",
      ).length,
      1,
    );
    assert.equal(
      value.commands.filter(
        (command) => command.kind === "settle" && command.body.receipt.sourceId === "data",
      ).length,
      1,
    );
    value.authority.close();
  });
}

async function facadeFixture(
  t: TestContext,
  report: SourceSettlement,
  options: { acquire?: boolean; mutate?: boolean; rejectSettlement?: boolean } = {},
) {
  const acquire = options.acquire ?? true;
  const value = await authorityFixture(t, acquire);
  const observations: SourceObservation[] = [];
  const resource: Record<string, string | number> = { ...identity };
  const adapter: SourceAdapter = {
    id: "data",
    kind: "postgres",
    capacityScope: "local_and_remote",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 1,
    maxBatchSize: 1,
    maxDurationMs: 1000,
    start(_input, context) {
      const result = Promise.resolve().then(async () => {
        if (acquire) {
          const registration = context.acquired(resource);
          if (options.mutate) {
            resource.pid = 404;
            resource.role = "mutated-after-acquisition";
          }
          await registration;
        }
        return { ok: true };
      });
      const settlement = () => {
        if (options.rejectSettlement) {
          throw new Error("INVALID_ADAPTER_SETTLEMENT");
        }
        return report;
      };
      return {
        result,
        settled: result.then(settlement, settlement),
        cancel() {
          /* The unit adapter owns no native work. */
        },
      };
    },
  };
  const sources = new SourceFacades([adapter], value.clock, value.authority);
  const context = sources.context(
    value.context,
    { tenantId: "tenant-1", principalId: "principal-1", authScopeVersion: "v1", context: null },
    null,
    ["data"],
    1,
    (observation) => observations.push(observation),
  );
  const result = context.call("data", {}, z.strictObject({ ok: z.literal(true) }));
  if (acquire) {
    await assert.rejects(
      result,
      (error: unknown) => error instanceof AuthorityError && error.code === "OVERLOADED",
    );
  } else {
    assert.deepEqual(await result, { ok: true });
  }
  const observation = observations[0];
  assert.ok(observation);
  const observed = await observation.settlement;
  sources.close(context);
  return { ...value, sources, observed };
}

for (const state of ["settled", "debt"] as const) {
  void test(`SourceFacades preserves first known identity when a valid ${state} adapter report omits it`, async (t) => {
    const value = await facadeFixture(t, { state, unknownRemoteOutcomes: 0 }, { mutate: true });
    const acquired = value.commands.find((command) => command.kind === "acquired");
    assert.ok(acquired?.kind === "acquired");
    assert.deepEqual(acquired.body.identity, identity);
    assert.deepEqual(value.observed, {
      state,
      unknownRemoteOutcomes: 0,
      resourceIdentity: identity,
    });
    assert.equal(Object.isFrozen(value.observed.resourceIdentity), true);
    const settled = value.commands.at(-1);
    assert.ok(settled?.kind === "settle");
    assert.deepEqual(settled.body.report, value.observed);
    assert.deepEqual(
      value.commands.map((command) => command.kind),
      ["boot", "begin", "acquired", "settle"],
    );
    assert.equal(value.sources.snapshot()[0]?.active, state === "settled" ? 0 : 1);
    assert.equal(value.sources.snapshot()[0]?.debt, state === "settled" ? 0 : 1);
    assert.equal(value.timers.size, 0);
    value.authority.close();
  });
}

void test("SourceFacades does not invent identity for an operation that never registered an acquisition", async (t) => {
  const value = await facadeFixture(
    t,
    { state: "settled", unknownRemoteOutcomes: 0 },
    { acquire: false },
  );
  assert.deepEqual(value.observed, { state: "settled", unknownRemoteOutcomes: 0 });
  const command = value.commands.at(-1);
  assert.ok(command?.kind === "settle");
  assert.equal(Object.hasOwn(command.body.report, "resourceIdentity"), false);
  assert.deepEqual(
    value.commands.map((command) => command.kind),
    ["boot", "begin", "settle"],
  );
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("SourceFacades preserves explicitly supplied identity for authoritative conflict validation", async (t) => {
  const explicitIdentity = { ...identity, pid: 404 };
  const value = await facadeFixture(t, {
    state: "debt",
    unknownRemoteOutcomes: 0,
    resourceIdentity: explicitIdentity,
  });
  assert.deepEqual(value.observed.resourceIdentity, explicitIdentity);
  const command = value.commands.at(-1);
  assert.ok(command?.kind === "settle");
  assert.deepEqual(command.body.report.resourceIdentity, explicitIdentity);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});

void test("SourceFacades keeps a rejected adapter settlement as debt without repairing its identity", async (t) => {
  const value = await facadeFixture(
    t,
    { state: "settled", unknownRemoteOutcomes: 0 },
    { rejectSettlement: true },
  );
  assert.deepEqual(value.observed, { state: "debt", unknownRemoteOutcomes: 0 });
  const command = value.commands.at(-1);
  assert.ok(command?.kind === "settle");
  assert.equal(Object.hasOwn(command.body.report, "resourceIdentity"), false);
  assert.equal(value.sources.snapshot()[0]?.active, 1);
  assert.equal(value.sources.snapshot()[0]?.debt, 1);
  assert.equal(value.timers.size, 0);
  value.authority.close();
});
