import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import { Pool, Query, type PoolClient } from "pg";
import { z } from "zod";
import {
  SourceFacades,
  type SourceObservation,
} from "../src/execution/application/source-facade.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { callContext, deferred, TaskFailure } from "../src/execution/application/task-boundary.ts";
import type {
  OperationAuthority,
  OperationReceipt,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import { BoundedPostgresClient } from "../src/execution/infrastructure/postgres/bounded-client.ts";
import {
  PostgresSource,
  createPostgresAcquisitionFailure,
} from "../src/execution/infrastructure/postgres/source.ts";
import { ManualClock } from "./helpers.ts";

const generation = "11111111-1111-4111-8111-111111111111";
const serverId = "22222222-2222-4222-8222-222222222222";
const backendStart = "2026-10-28 00:00:00+00";
const comparison = process.env.PQE_SESSION_METADATA_EXPECTATION;
if (comparison !== undefined && comparison !== "original") {
  throw new Error("UNSUPPORTED_SESSION_METADATA_COMPARISON");
}
const originalSource = comparison === "original";
const authorizationRows = z.array(z.strictObject({ tenant: z.string() })).max(1);
type AuthorityEvent =
  | { readonly stage: "begin"; readonly receipt: OperationReceipt }
  | {
      readonly stage: "acquired";
      readonly receipt: OperationReceipt;
      readonly identity: Readonly<Record<string, string | number>>;
    }
  | {
      readonly stage: "settle";
      readonly receipt: OperationReceipt;
      readonly report: SourceSettlement;
    };
interface ControlledServerFacts {
  pid: number;
  start: string;
  database: string;
  role: string;
  version: number;
  serverVersion: string;
  readonly: string;
  marker: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  qualified: boolean;
}

async function fixture(t: TestContext) {
  const clock = new ManualClock();
  const sockets = new Set<Duplex>();
  const events: AuthorityEvent[] = [];
  const observations: SourceObservation[] = [];
  const originals: Promise<unknown>[] = [];
  const cleanupActions: (() => void)[] = [];
  let acquiredEffect: (() => void | Promise<void>) | undefined;
  // Replies of the absence proof, in order; once empty, the backend is absent.
  const absenceReplies: boolean[] = [];
  let absenceQueries = 0;
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      const receipt = { generation, operationId: context.operationId, sourceId };
      events.push({ stage: "begin", receipt });
      return receipt;
    },
    async acquired(receipt, identity) {
      events.push({ stage: "acquired", receipt, identity });
      const effect = acquiredEffect;
      acquiredEffect = undefined;
      await effect?.();
    },
    async settle(receipt, report) {
      events.push({ stage: "settle", receipt, report });
    },
  };
  const response = (rows: readonly Record<string, unknown>[]) => ({
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  });
  function tlsSocket() {
    const socket = new TLSSocket(new Socket());
    socket.authorized = true;
    sockets.add(socket);
    return socket;
  }
  function newClient(pid: number, start = backendStart) {
    const socket = tlsSocket();
    const releases: (boolean | Error | undefined)[] = [];
    const settings: string[] = [];
    const controls: string[] = [];
    const business: string[] = [];
    let tenant = "unset";
    let metadataQueries = 0;
    let startupQueries = 0;
    const metadataProjections: string[][] = [];
    const facts: ControlledServerFacts = {
      pid,
      start,
      database: "owned_test",
      role: "owned_reader",
      version: 170011,
      serverVersion: "17.11",
      readonly: "on",
      marker: serverId,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      qualified: true,
    };
    let beforeMetadataReply: (() => void) | undefined;
    let beforeRollbackReply: (() => void | Promise<void>) | undefined;
    const client = Object.assign(new BoundedPostgresClient(), {
      processID: pid,
      secretKey: 17,
      release(destroy?: boolean | Error) {
        releases.push(destroy);
      },
    });
    sockets.add(client.connection.stream);
    Reflect.set(client.connection, "stream", socket);
    t.mock.method(client, "query", (input: unknown) => {
      if (input instanceof Query) {
        business.push(tenant);
        const resultTenant = tenant;
        queueMicrotask(() => {
          input.emit("row", { tenant: resultTenant });
          input.emit("end");
        });
        return input;
      }
      const query =
        typeof input === "string"
          ? { text: input, values: undefined }
          : z.object({ text: z.string(), values: z.array(z.unknown()).optional() }).parse(input);
      const includesQualification = /\bAS\s+(?:"qualified"|qualified)(?:\s|,|\)|$)/u.test(
        query.text,
      );
      if (query.text.includes("pg_backend_pid()")) {
        const fullProjection = query.text.includes('AS "backendStart"');
        const startupProjection = fullProjection && !includesQualification;
        if (fullProjection && includesQualification) {
          assert.equal(typeof input, "object");
          assert.deepEqual(query.values, [["work.items"]]);
        }
        if (startupProjection) {
          startupQueries++;
        } else {
          metadataQueries++;
          beforeMetadataReply?.();
        }
        // Return only columns selected by the actual SQL, from the same physical facts.
        const row: Record<string, unknown> = fullProjection
          ? {
              pid: facts.pid,
              backendStart: facts.start,
              database: facts.database,
              role: facts.role,
              version: facts.version,
              serverVersion: facts.serverVersion,
              readonly: facts.readonly,
              marker: facts.marker,
              rolsuper: facts.rolsuper,
              rolbypassrls: facts.rolbypassrls,
              rolcreatedb: facts.rolcreatedb,
              rolcreaterole: facts.rolcreaterole,
              ...(includesQualification ? { qualified: facts.qualified } : {}),
            }
          : { pid: facts.pid, start: facts.start };
        if (!startupProjection) {
          metadataProjections.push(Object.keys(row));
        }
        return Promise.resolve(response([row]));
      }
      if (typeof input === "string") {
        assert.ok(["BEGIN READ ONLY", "ROLLBACK"].includes(input));
        controls.push(input);
        if (input === "ROLLBACK") {
          const effect = beforeRollbackReply;
          beforeRollbackReply = undefined;
          return Promise.resolve(effect?.()).then(() => response([]));
        }
        return Promise.resolve(response([]));
      }
      if (includesQualification) {
        return Promise.resolve(response([{ qualified: facts.qualified }]));
      }
      if (query.text.includes("NOT EXISTS(SELECT 1 FROM pg_stat_activity")) {
        absenceQueries++;
        return Promise.resolve(
          response([{ marker: serverId, absent: absenceReplies.shift() ?? true }]),
        );
      }
      assert.ok(query.text.includes("set_config('pqe.tenant_id'"));
      const values = z.tuple([z.string(), z.string(), z.string()]).parse(query.values);
      tenant = values[0];
      settings.push(tenant);
      return Promise.resolve(response([]));
    });
    return {
      client,
      socket,
      releases,
      settings,
      controls,
      business,
      startupQueries: () => startupQueries,
      metadataQueries: () => metadataQueries,
      metadataProjections: () => metadataProjections,
      actualFacts: () => Object.freeze({ ...facts }),
      setFacts(changes: Partial<ControlledServerFacts>) {
        Object.assign(facts, changes);
      },
      invalidMetadata() {
        facts.pid = pid + 1;
      },
      beforeMetadata(callback: () => void) {
        beforeMetadataReply = callback;
      },
      beforeRollback(callback: () => void | Promise<void>) {
        beforeRollbackReply = callback;
      },
    };
  }
  const startup = newClient(101);
  const probe = newClient(110);
  const checkouts: PoolClient[] = [startup.client];
  t.mock.method(Pool.prototype, "connect", function (this: Pool) {
    if (z.string().parse(this.options.application_name).startsWith("pqe.probe.")) {
      return Promise.resolve(probe.client);
    }

    const client = checkouts.shift();
    assert.ok(client, "Every mocked checkout has a predetermined original client");
    return Promise.resolve(client);
  });
  const physical = new PhysicalOperations(authority, clock, generation);
  const source = new PostgresSource(
    {
      id: "data",
      serverId,
      host: "127.0.0.1",
      port: 1,
      database: "owned_test",
      user: "owned_reader",
      password: "unused-unit-password",
      servername: "localhost",
      ca: "unused".repeat(16),
      expectedMajor: 17,
      rlsRelations: ["work.items"],
      generation,
      capacity: 1,
      rootReserve: 0,
      maxQueuedTasks: 32,
      maxDurationMs: 1500,
      cleanupMs: 1000,
    },
    [
      {
        id: "work.authorize",
        text: "SELECT current_setting('pqe.tenant_id') AS tenant",
        parameters: z.tuple([]),
        row: authorizationRows.element,
        maxRows: 1,
        maxBytes: 4096,
      },
    ],
    physical,
  );
  const facades = new SourceFacades([source], clock, authority);
  let next = 0;
  t.after(async () => {
    for (const action of cleanupActions) {
      action();
    }

    await Promise.allSettled([...originals, ...observations.map((value) => value.settlement)]);
    const debt = source.snapshot().debt;
    const physicalDebt = physical.snapshot().debt;
    await source.close();
    assert.equal(source.snapshot().debt, debt);
    assert.equal(physical.snapshot().debt, physicalDebt);
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  await source.verify();
  async function authorize(tenant: string) {
    const context = facades.context(
      callContext({
        requestId: `session-${++next}`,
        operationId: `session-${next}:authorization`,
        tenantId: tenant,
        kind: "authorization",
        deadlineAtMs: 200,
        signal: new AbortController().signal,
        clock,
      }),
      {
        tenantId: tenant,
        principalId: "principal-1",
        authScopeVersion: "v1",
        context: null,
      },
      null,
      [source.id],
      1,
      (observation) => observations.push(observation),
    );
    const original = context.call(
      source.id,
      {
        variant: "work.authorize",
        parameters: [],
      },
      authorizationRows,
    );
    originals.push(original);
    void original.catch(() => {
      /* Retain and observe this same original in teardown. */
    });
    try {
      return await original;
    } finally {
      facades.close(context);
    }
  }
  return {
    source,
    clock,
    absenceReplies,
    absenceQueries: () => absenceQueries,
    releaseOnCleanup(action: () => void) {
      cleanupActions.push(action);
    },
    onAcquired(effect: () => void | Promise<void>) {
      acquiredEffect = effect;
    },
    startup,
    newClient,
    tlsSocket,
    authorize,
    events,
    async vacate() {
      const beforeEvents = events.length;
      const operation = source.start(
        { variant: "work.authorize", parameters: [] },
        {
          ...callContext({
            requestId: "vacate",
            operationId: "vacate:root",
            tenantId: "control",
            kind: "root",
            deadlineAtMs: clock.now() + 200,
            signal: new AbortController().signal,
            clock,
          }),
          async acquired() {
            throw new TaskFailure("CANCELLED");
          },
        },
      );
      const rejected = assert.rejects(operation.result, /CANCELLED/u);
      assert.equal((await operation.settled).state, "settled");
      await rejected;
      assert.equal(source.healthy(), true);
      assert.equal(source.snapshot().pool.total, 0);
      events.splice(beforeEvents);
    },
    enqueue(...clients: PoolClient[]) {
      checkouts.push(...clients);
    },
    businessEvents: () => events.filter((event) => event.receipt.sourceId === source.id),
    settlements: () => Promise.all(observations.map((observation) => observation.settlement)),
  };
}

for (const message of ["POSTGRES_IDENTITY_OR_ROLE_GUARD", "POSTGRES_FORCE_RLS_GUARD"] as const) {
  void test(`cold session guard ${message} exposes only finite protocol facts`, () => {
    const record = createPostgresAcquisitionFailure({
      requestId: "session-guard",
      operationId: "session-guard:authorization",
      stage: "metadata",
      error: new Error(message),
      elapsedMs: 1,
      remainingMs: 199,
      clientKnown: true,
      identityKnown: false,
      cancelled: false,
      cleanupForced: false,
    });
    assert.equal(record.category, "protocol");
    assert.equal(record.sqlState, null);
    assert.equal(Object.isFrozen(record), true);
    assert.doesNotMatch(JSON.stringify(record), /POSTGRES_IDENTITY|POSTGRES_FORCE|message|stack/u);
  });
}

const foreignSessionCases: readonly {
  readonly name: string;
  readonly changes: Partial<ControlledServerFacts>;
  readonly physicalIdentity: boolean;
}[] = [
  {
    name: "server marker",
    changes: { marker: "33333333-3333-4333-8333-333333333333" },
    physicalIdentity: true,
  },
  { name: "database", changes: { database: "foreign_test" }, physicalIdentity: true },
  { name: "role", changes: { role: "foreign_reader" }, physicalIdentity: true },
  {
    name: "major version",
    changes: { version: 180006, serverVersion: "18.6" },
    physicalIdentity: true,
  },
  { name: "read-only mode", changes: { readonly: "off" }, physicalIdentity: false },
  { name: "superuser privilege", changes: { rolsuper: true }, physicalIdentity: false },
  { name: "RLS bypass privilege", changes: { rolbypassrls: true }, physicalIdentity: false },
  { name: "database creation privilege", changes: { rolcreatedb: true }, physicalIdentity: false },
  { name: "role creation privilege", changes: { rolcreaterole: true }, physicalIdentity: false },
  { name: "FORCE RLS qualification", changes: { qualified: false }, physicalIdentity: false },
];
for (const scenario of foreignSessionCases) {
  void test(`cold session identity counterexample: changed ${scenario.name} cannot inherit startup verification`, async (t) => {
    const value = await fixture(t);
    await value.vacate();
    const client = value.newClient(202);
    client.setFacts(scenario.changes);
    value.enqueue(client.client);
    const [result] = await Promise.allSettled([value.authorize("tenant-1")]);
    assert.ok(result);
    await value.settlements();
    const events = value.businessEvents();
    const settlement = events.at(-1);
    assert.ok(settlement?.stage === "settle");
    t.diagnostic(
      JSON.stringify({
        actualColdFacts: client.actualFacts(),
        metadataProjections: client.metadataProjections(),
      }),
    );
    assert.deepEqual(
      {
        result: result.status,
        metadataQueries: client.metadataQueries(),
        acquiredIdentities: events
          .filter((event) => event.stage === "acquired")
          .map((event) => event.identity),
        businessCalls: value.source.snapshot().businessByKind.authorization,
        debt: value.source.snapshot().debt,
        ready: value.source.healthy(),
        probeCommands: value.events.filter((event) => event.receipt.sourceId === "data.probe")
          .length,
        settlement: settlement.report.state,
        settlementIdentity: settlement.report.resourceIdentity ?? null,
        destroyedClient: client.releases.at(-1),
      },
      {
        result: "rejected",
        metadataQueries: 1,
        acquiredIdentities: [],
        businessCalls: 0,
        debt: scenario.physicalIdentity ? 1 : 0,
        ready: false,
        probeCommands: scenario.physicalIdentity ? 0 : 3,
        settlement: scenario.physicalIdentity ? "debt" : "settled",
        settlementIdentity: scenario.physicalIdentity
          ? null
          : {
              serverId,
              database: "owned_test",
              role: "owned_reader",
              pid: 202,
              backendStart,
              generation,
            },
        destroyedClient: true,
      },
    );
  });
}

void test("metadata reuse pair: verified startup session serves two tenant authorizations", async (t) => {
  const value = await fixture(t);
  assert.deepEqual(await value.authorize("tenant-1"), [{ tenant: "tenant-1" }]);
  assert.deepEqual(await value.authorize("tenant-2"), [{ tenant: "tenant-2" }]);
  assert.equal(value.startup.startupQueries(), 1);
  assert.equal(value.startup.metadataQueries(), originalSource ? 2 : 0);
  assert.deepEqual(value.startup.business, ["tenant-1", "tenant-2"]);
  assert.deepEqual(value.startup.settings, ["tenant-1", "tenant-2"]);
  assert.deepEqual(value.startup.controls, [
    "BEGIN READ ONLY",
    "ROLLBACK",
    "BEGIN READ ONLY",
    "ROLLBACK",
  ]);
  assert.deepEqual(
    value.businessEvents().map((event) => event.stage),
    ["begin", "acquired", "settle", "begin", "acquired", "settle"],
  );
  assert.equal(value.source.snapshot().businessByKind.authorization, 2);
  assert.equal(value.source.snapshot().debt, 0);
});

void test("metadata reuse pair: a separate cold session serves two tenant authorizations", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const client = value.newClient(202);
  value.enqueue(client.client);
  assert.deepEqual(await value.authorize("tenant-1"), [{ tenant: "tenant-1" }]);
  assert.deepEqual(await value.authorize("tenant-2"), [{ tenant: "tenant-2" }]);
  assert.equal(client.metadataQueries(), originalSource ? 2 : 1);
  assert.equal(client.startupQueries(), 0);
  assert.deepEqual(client.business, ["tenant-1", "tenant-2"]);
  assert.deepEqual(client.settings, ["tenant-1", "tenant-2"]);
  assert.deepEqual(client.controls, ["BEGIN READ ONLY", "ROLLBACK", "BEGIN READ ONLY", "ROLLBACK"]);
  const events = value.businessEvents();
  assert.deepEqual(
    events.map((event) => event.stage),
    ["begin", "acquired", "settle", "begin", "acquired", "settle"],
  );
  assert.equal(
    new Set(
      events.filter((event) => event.stage === "begin").map((event) => event.receipt.operationId),
    ).size,
    2,
  );
  const acquired = events.filter((event) => event.stage === "acquired");
  assert.equal(acquired.length, 2);
  assert.deepEqual(
    acquired.map((event) => event.identity.pid),
    [202, 202],
  );
  assert.equal(Object.isFrozen(acquired[0]?.identity), true);
  assert.equal(value.source.snapshot().businessByKind.authorization, 2);
  assert.equal(value.source.snapshot().debt, 0);
});

void test("a fresh client with the same numeric backend key cannot inherit another client's metadata", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const first = value.newClient(202);
  const secondStart = "2026-10-28 00:00:01+00";
  const second = value.newClient(202, secondStart);
  value.enqueue(first.client);
  await value.authorize("tenant-1");
  await value.vacate();
  value.enqueue(second.client);
  await value.authorize("tenant-2");
  assert.equal(first.metadataQueries(), 1);
  assert.equal(second.metadataQueries(), 1);
  const acquired = value.businessEvents().filter((event) => event.stage === "acquired");
  assert.deepEqual(
    acquired.map((event) => event.identity.backendStart),
    [backendStart, secondStart],
  );
  assert.equal(value.source.snapshot().businessByKind.authorization, 2);
});

void test("a new client with invalid actual metadata never publishes identity or business SQL", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const client = value.newClient(202);
  client.invalidMetadata();
  value.enqueue(client.client);
  await assert.rejects(value.authorize("tenant-1"), /UPSTREAM_ERROR/u);
  assert.equal(client.metadataQueries(), 1);
  assert.deepEqual(client.business, []);
  assert.deepEqual(
    value.businessEvents().map((event) => event.stage),
    ["begin", "settle"],
  );
  assert.equal(client.releases.at(-1), true);
  assert.equal(value.source.snapshot().debt, 1);
});

void test("unvalidated backend metadata cannot borrow positive absence proof for a different PID", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const client = value.newClient(202);
  client.invalidMetadata();
  const probe = value.newClient(303);
  const checkouts = [client.client, probe.client];
  let probeCheckouts = 0;
  let probeMetadataQueries = 0;
  const queriedIdentities: { pid: number; backendStart: string }[] = [];
  t.mock.method(Pool.prototype, "connect", () => {
    const next = checkouts.shift();
    assert.ok(next, "Only the controlled business and probe clients can be checked out");
    if (next === probe.client) {
      probeCheckouts++;
    }
    return Promise.resolve(next);
  });
  const response = (rows: readonly Record<string, unknown>[]) => ({
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  });
  t.mock.method(probe.client, "query", (input: unknown) => {
    if (typeof input === "string") {
      assert.ok(input.includes("pg_backend_pid()"));
      probeMetadataQueries++;
      return Promise.resolve(response([{ pid: 303, start: backendStart }]));
    }
    const query = z
      .object({ text: z.string(), values: z.tuple([z.literal(203), z.literal(backendStart)]) })
      .parse(input);
    assert.ok(query.text.includes("NOT EXISTS(SELECT 1 FROM pg_stat_activity"));
    queriedIdentities.push({ pid: query.values[0], backendStart: query.values[1] });
    // Absence of this wrong tuple proves nothing about the original key PID 202.
    return Promise.resolve(response([{ marker: serverId, absent: true }]));
  });
  await assert.rejects(value.authorize("tenant-1"), /UPSTREAM_ERROR/u);
  assert.equal(client.client.processID, 202);
  assert.equal(client.metadataQueries(), 1);
  const events = value.businessEvents();
  const settlement = events.at(-1);
  assert.ok(settlement?.stage === "settle");
  assert.deepEqual(
    {
      probeCheckouts,
      probeMetadataQueries,
      queriedIdentities,
      acquiredIdentities: events
        .filter((event) => event.stage === "acquired")
        .map((event) => event.identity),
      businessCalls: value.source.snapshot().businessByKind.authorization,
      debt: value.source.snapshot().debt,
      settlement: settlement.report,
      destroyedClient: client.releases.at(-1),
    },
    {
      probeCheckouts: 0,
      probeMetadataQueries: 0,
      queriedIdentities: [],
      acquiredIdentities: [],
      businessCalls: 0,
      debt: 1,
      settlement: { state: "debt", unknownRemoteOutcomes: 0 },
      destroyedClient: true,
    },
  );
});

void test("a binding changed during a cold metadata query is rejected before identity publication", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const client = value.newClient(202);
  client.beforeMetadata(() => {
    Reflect.set(client.client, "secretKey", 18);
  });
  value.enqueue(client.client);
  await assert.rejects(value.authorize("tenant-1"), /UPSTREAM_ERROR/u);
  assert.equal(client.metadataQueries(), 1);
  assert.deepEqual(client.business, []);
  assert.deepEqual(
    value.businessEvents().map((event) => event.stage),
    ["begin", "settle"],
  );
  assert.equal(client.releases.at(-1), true);
  assert.equal(value.source.snapshot().debt, 1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type MockClient = ReturnType<Fixture["newClient"]>;
const mutations: readonly {
  readonly name: string;
  readonly apply: (value: Fixture, client: MockClient) => void;
}[] = [
  {
    name: "PID",
    apply: (_value, client) => {
      Reflect.set(client.client, "processID", 203);
    },
  },
  {
    name: "key",
    apply: (_value, client) => {
      Reflect.set(client.client, "secretKey", 18);
    },
  },
  {
    name: "connection",
    apply: (value, client) => {
      const foreign = value.newClient(303);
      Reflect.set(client.client, "connection", foreign.client.connection);
    },
  },
  {
    name: "TLS stream",
    apply: (value, client) => {
      Reflect.set(client.client.connection, "stream", value.tlsSocket());
    },
  },
  {
    name: "transport failure",
    apply: (_value, client) => {
      client.client.emit("error", new Error("UNIT_TRANSPORT_FAILED"));
    },
  },
  {
    name: "ending client",
    apply: (_value, client) => {
      Reflect.set(client.client, "_ending", true);
    },
  },
  {
    name: "ended client",
    apply: (_value, client) => {
      Reflect.set(client.client, "_ended", true);
    },
  },
  {
    name: "unqueryable client",
    apply: (_value, client) => {
      Reflect.set(client.client, "_queryable", false);
    },
  },
  {
    name: "destroyed stream",
    apply: (_value, client) => {
      client.socket.destroy();
    },
  },
  {
    name: "unauthorized TLS",
    apply: (_value, client) => {
      client.socket.authorized = false;
    },
  },
];
for (const mutation of mutations) {
  void test(`changed ${mutation.name} rejects cached session identity before a second business statement`, async (t) => {
    const value = await fixture(t);
    await value.vacate();
    const client = value.newClient(202);
    value.enqueue(client.client);
    await value.authorize("tenant-1");
    const previous = value.businessEvents().find((event) => event.stage === "acquired");
    assert.ok(previous?.stage === "acquired");
    mutation.apply(value, client);
    await assert.rejects(
      value.authorize("tenant-2"),
      /POSTGRES_SESSION|POSTGRES_NOT_READY|SOURCE_DEBT/u,
    );
    assert.equal(client.metadataQueries(), 1);
    assert.deepEqual(client.business, ["tenant-1"]);
    assert.deepEqual(
      value.businessEvents().map((event) => event.stage),
      ["begin", "acquired", "settle"],
    );
    assert.equal(previous.identity.pid, 202);
    assert.equal(previous.identity.backendStart, backendStart);
    assert.deepEqual(client.releases, []);
    assert.equal(value.source.healthy(), false);
    assert.equal(value.source.snapshot().debt, 0);
    assert.equal(value.source.snapshot().firstAcquisitionFailure, null);
    const settlement = value.businessEvents().at(-1);
    assert.ok(settlement?.stage === "settle");
    assert.equal(settlement.report.state, "settled");
    assert.equal(settlement.report.resourceIdentity?.pid, 202);
  });
}

for (const cacheHit of [false, true]) {
  void test(`preparation witness retains a cancelled positively settled late acquired ACK (cache hit=${cacheHit})`, async (t) => {
    const value = await fixture(t);
    if (!cacheHit) {
      await value.vacate();
    }
    const client = cacheHit ? value.startup : value.newClient(202);
    const ack = deferred<undefined>();
    const acquired = deferred<undefined>();
    const rollback = deferred<undefined>();
    value.releaseOnCleanup(() => ack.resolve(undefined));
    value.releaseOnCleanup(() => rollback.resolve(undefined));
    const rollingBack = deferred<undefined>();
    if (!cacheHit) {
      value.enqueue(client.client);
    }
    value.onAcquired(async () => {
      value.clock.advance(200);
      acquired.resolve(undefined);
      await ack.promise;
    });
    client.beforeRollback(async () => {
      rollingBack.resolve(undefined);
      await rollback.promise;
    });
    const original = value.authorize("private-tenant");
    const rejected = assert.rejects(original);
    await acquired.promise;
    const before = value.source.snapshot().preparationDiagnostics;
    assert.equal(before.length, 1);
    assert.equal(before[0]?.stageAtStop, "acquired_ack");
    assert.equal(before[0]?.logicalStopMs, 200);
    assert.equal(before[0]?.acquiredAckEndMs, null);
    assert.equal(before[0]?.physicalState, "pending");
    await rejected;
    value.clock.value = 230;
    ack.resolve(undefined);
    await rollingBack.promise;
    const during = value.source.snapshot().preparationDiagnostics;
    assert.equal(during[0]?.acquiredAckEndMs, 230);
    assert.equal(during[0]?.businessDispatchMs, null);
    assert.equal(during[0]?.rollbackEndMs, null);
    value.clock.value = 350;
    rollback.resolve(undefined);
    await value.settlements();
    const after = value.source.snapshot().preparationDiagnostics;
    assert.equal(after[0]?.physicalState, "settled");
    assert.equal(after[0]?.physicalFinishedMs, 350);
    assert.equal(after[0]?.rollbackEndMs, 350);
    assert.equal(after[0]?.sessionCacheHit, cacheHit);
    assert.equal(after[0]?.metadataEndMs, cacheHit ? null : 0);
    assert.equal(after[0]?.beginEndMs, null);
    assert.equal(after[0]?.tenantScopeEndMs, null);
    assert.equal(value.source.snapshot().businessByKind.authorization, 0);
    assert.equal(value.source.snapshot().debt, 0);
    assert.equal(value.source.snapshot().firstAcquisitionFailure, null);
    assert.equal(before[0]?.physicalState, "pending");
    assert.equal(before[0]?.acquiredAckEndMs, null);
    assert.deepEqual(client.business, []);
    assert.deepEqual(client.controls, ["ROLLBACK"]);
    assert.doesNotMatch(
      JSON.stringify(after),
      /private-tenant|owned_reader|backendStart|secretKey/u,
    );
  });
}

void test("preparation witness orders actual cold metadata, ACK, tenant scope, business and delayed rollback originals", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const client = value.newClient(202);
  const rollback = deferred<undefined>();
  value.releaseOnCleanup(() => rollback.resolve(undefined));
  const rollingBack = deferred<undefined>();
  value.enqueue(client.client);
  client.beforeRollback(async () => {
    rollingBack.resolve(undefined);
    await rollback.promise;
  });
  const original = value.authorize("private-tenant");
  const rejected = assert.rejects(original);
  await rollingBack.promise;
  assert.equal(value.source.snapshot().preparationDiagnostics.length, 0);
  value.clock.advance(200);
  const during = value.source.snapshot().preparationDiagnostics;
  assert.equal(during[0]?.stageAtStop, "rollback");
  assert.equal(during[0]?.sessionCacheHit, false);
  for (const checkpoint of [
    "poolCheckoutStartMs",
    "poolCheckoutEndMs",
    "metadataEndMs",
    "acquiredAckEndMs",
    "beginEndMs",
    "tenantScopeEndMs",
    "businessDispatchMs",
    "businessEndMs",
  ] as const) {
    assert.equal(during[0]?.[checkpoint], 0);
  }
  assert.equal(during[0]?.rollbackEndMs, null);
  await rejected;
  value.clock.value = 350;
  rollback.resolve(undefined);
  await value.settlements();
  const after = value.source.snapshot().preparationDiagnostics;
  assert.equal(after[0]?.rollbackEndMs, 350);
  assert.equal(after[0]?.physicalFinishedMs, 350);
  assert.equal(after[0]?.physicalState, "settled");
  assert.equal(value.source.snapshot().businessByKind.authorization, 1);
  assert.equal(value.source.snapshot().firstAcquisitionFailure, null);
  assert.deepEqual(client.controls, ["BEGIN READ ONLY", "ROLLBACK"]);
  assert.deepEqual(client.business, ["private-tenant"]);
});

void test("a successful slow PostgreSQL authorization retains its original rollback and query checkpoints", async (t) => {
  const value = await fixture(t);
  await value.vacate();
  const client = value.newClient(303);
  value.enqueue(client.client);
  client.beforeRollback(() => {
    value.clock.advance(80);
  });

  assert.deepEqual(await value.authorize("private-tenant"), [{ tenant: "private-tenant" }]);
  await value.settlements();

  const records = value.source.snapshot().preparationDiagnostics;
  assert.equal(records.length, 1);
  const record = records[0];
  assert.ok(record);
  assert.equal(record.retainedBecause, "slow_success");
  assert.equal(record.sessionCacheHit, false);
  assert.equal(record.businessDispatchMs, 0);
  assert.equal(record.businessEndMs, 0);
  assert.equal(record.rollbackEndMs, 80);
  assert.equal(record.physicalFinishedMs, 80);
  assert.equal(record.failureMs, null);
  assert.equal(record.logicalStopMs, null);
  assert.equal(value.source.snapshot().businessByKind.authorization, 1);
  assert.equal(value.source.snapshot().active, 0);
  assert.equal(value.source.snapshot().debt, 0);
  assert.deepEqual(client.business, ["private-tenant"]);
  assert.deepEqual(client.controls, ["BEGIN READ ONLY", "ROLLBACK"]);
  assert.doesNotMatch(
    JSON.stringify(records),
    /private-tenant|owned_reader|backendStart|secretKey/u,
  );
});

/** Starts an authorization that is cancelled at acquisition, so its client is destroyed and probed. */
function cancelledAtAcquisition(value: Awaited<ReturnType<typeof fixture>>, name: string) {
  const operation = value.source.start(
    { variant: "work.authorize", parameters: [] },
    {
      ...callContext({
        requestId: name,
        operationId: `${name}:root`,
        tenantId: "control",
        kind: "root",
        deadlineAtMs: value.clock.now() + 200,
        signal: new AbortController().signal,
        clock: value.clock,
      }),
      async acquired() {
        throw new TaskFailure("CANCELLED");
      },
    },
  );
  const rejected = assert.rejects(operation.result, /CANCELLED/u);
  let finished = false;
  void operation.settled.then(() => {
    finished = true;
  });
  return {
    async settle() {
      // Recheck timers run on the manual clock; advance it one interval at a time.
      for (let step = 0; step < 40 && !finished; step++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        value.clock.advance(25);
      }
      const settlement = await operation.settled;
      await rejected;
      return settlement;
    },
  };
}

void test("the absence proof rechecks inside its deadline until the destroyed backend is gone", async (t) => {
  const value = await fixture(t);
  value.absenceReplies.push(false, false);
  const before = value.absenceQueries();
  const settlement = await cancelledAtAcquisition(value, "late-exit").settle();
  assert.equal(settlement.state, "settled");
  assert.equal(value.absenceQueries() - before, 3);
  assert.equal(value.source.snapshot().debt, 0);
  assert.equal(value.source.healthy(), true);
});

void test("a backend still present when the absence deadline passes stays debt", async (t) => {
  const value = await fixture(t);
  value.absenceReplies.push(...Array.from({ length: 64 }, () => false));
  const before = value.absenceQueries();
  const settlement = await cancelledAtAcquisition(value, "no-exit").settle();
  assert.equal(settlement.state, "debt");
  // One query at the start, then one per 25 ms while another interval fits in the 500 ms deadline.
  assert.equal(value.absenceQueries() - before, 20);
  assert.equal(value.source.snapshot().debt, 1);
  assert.equal(value.source.healthy(), false);
});
