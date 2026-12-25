import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as z from "zod";
import { MongodbSource, param } from "@pqe-pro/source-mongodb";
import {
  callContext,
  TaskFailure,
} from "@pqe-pro/core/internal/execution/application/task-boundary";
import { systemClock } from "@pqe-pro/node";
import { startCluster } from "./cluster.mjs";

const any = z.record(z.string(), z.unknown());
const none = z.strictObject({});
const limits = { row: any, maxRows: 50, maxBytes: 65536 };
/** Compares every document with every other one: long enough to be cancelled at any moment. */
const endless = [
  {
    $lookup: {
      from: "many",
      let: { v: "$v" },
      pipeline: [{ $match: { $expr: { $eq: ["$v", { $add: ["$$v", 0.5] }] } } }],
      as: "same",
    },
  },
  { $match: { same: { $ne: [] } } },
];
const queries = [
  {
    ...limits,
    id: "typed",
    collection: "typed",
    find: {
      $and: [
        { _id: { $in: param("ids", "objectId") } },
        { date: param("date", "date") },
        { uuid: param("uuid", "uuid") },
        { long: param("long", "long") },
        { money: param("money", "decimal") },
      ],
    },
    project: { note: param("note"), date: 1, uuid: 1, long: 1, money: 1, list: 1 },
    parameters: any,
  },
  {
    ...limits,
    id: "sum",
    collection: "many",
    aggregate: [
      { $match: { v: { $lt: param("below") } } },
      { $group: { _id: null, sum: { $sum: "$v" } } },
    ],
    parameters: any,
  },
  { ...limits, id: "endless", collection: "many", aggregate: endless, parameters: none },
  { ...limits, id: "large", collection: "large", find: {}, parameters: none },
  { ...limits, id: "rows", collection: "many", find: {}, sort: { v: 1 }, parameters: none },
  { ...limits, id: "missing", collection: "mispelled", find: {}, parameters: none },
  {
    ...limits,
    id: "orders",
    collection: "orders",
    find: {},
    project: { _id: 0 },
    parameters: none,
  },
  {
    ...limits,
    id: "joined",
    collection: "orders",
    aggregate: [
      { $lookup: { from: "orders", localField: "sku", foreignField: "sku", as: "all" } },
      { $project: { _id: 0, all: "$all.tenant" } },
    ],
    parameters: none,
  },
];

test("MongoDB keeps tenants apart, stops cancelled queries and survives a changed primary", async (t) => {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use the disposable hosted CI runner");
  assert.equal(process.env.PQE_MONGODB_COMPONENT_TEST, "1", "Explicit MongoDB opt-in required");
  const cluster = await startCluster(process.env.MONGODB_VERSION);
  t.after(() => cluster.remove());
  const { ca, hosts, secret, shell } = cluster;
  const passwords = Object.fromEntries(
    ["acme", "globex", "shop_acme", "shop_globex", "writer"].map((user) => [user, secret()]),
  );
  const first = await cluster.primary();
  const user = (name, roles) =>
    `db.getSiblingDB("admin").createUser(${JSON.stringify({ user: name, pwd: passwords[name], roles })}, { w: 3 });`;
  await shell(
    first,
    `
    var acme = db.getSiblingDB("acme"); var globex = db.getSiblingDB("globex"); var shop = db.getSiblingDB("shop");
    var all = { writeConcern: { w: 3 } };
    acme.typed.insertOne({ _id: ObjectId("65a1b2c3d4e5f60718293a4b"), date: ISODate("2026-01-02T03:04:05Z"), uuid: UUID("0e6f7ab0-6b1c-4f7e-9d3a-2f2f4a1b5c6d"), long: Long("9007199254740993"), money: Decimal128("10.10"), list: [1, 2.5, null] }, all).acknowledged;
    acme.many.insertMany([...Array(20000).keys()].map((v) => ({ v })), all).acknowledged;
    acme.large.insertMany([...Array(20).keys()].map((v) => ({ v, text: "x".repeat(1024 * 1024) })), all).acknowledged;
    globex.many.insertOne({ v: 7 }, all).acknowledged;
    shop.orders.insertMany([{ tenant: "acme", sku: "a" }, { tenant: "globex", sku: "a" }], all).acknowledged;
    shop.createView("orders_acme", "orders", [{ $match: { tenant: "acme" } }]);
    shop.createView("orders_globex", "orders", [{ $match: { tenant: "globex" } }]);
    shop.createRole({ role: "acme", roles: [], privileges: [{ resource: { db: "shop", collection: "orders_acme" }, actions: ["find"] }] }, { w: 3 });
    ${user("acme", [{ role: "read", db: "acme" }])}
    ${user("globex", [{ role: "read", db: "globex" }])}
    ${user("shop_acme", [{ role: "acme", db: "shop" }])}
    ${user("shop_globex", [{ role: "read", db: "shop" }])}
    ${user("writer", [{ role: "readWrite", db: "acme" }])}
    `,
  );

  const sources = [];
  t.after(() => Promise.all(sources.map((source) => source.close())));
  const tenant = (tenantId, name, database, views) => ({
    tenantId,
    user: name,
    password: passwords[name],
    database,
    ...(views && { views }),
  });
  const create = (tenants, settings = {}) => {
    const source = new MongodbSource(
      { id: "documents", hosts, replicaSet: "rs0", ca, tenants, ...settings },
      queries,
    );
    sources.push(source);
    return source;
  };
  const start = (source, tenantId, variant, parameters = {}, ms = 1500) => {
    const { result, settled, cancel } = source.start(
      { variant, parameters },
      {
        ...callContext({
          tenantId,
          clock: systemClock,
          kind: "group",
          signal: new AbortController().signal,
          deadlineAtMs: systemClock.now() + ms,
          requestId: "request",
          operationId: "operation",
        }),
        acquired: () => Promise.resolve(),
      },
    );
    result.catch(() => undefined);
    return { result, settled, cancel: (reason) => cancel(reason) };
  };
  const read = async (...args) => {
    const { result, settled } = start(...args);
    const [answer, report] = await Promise.all([
      result.catch((error) => `${error.code} ${error.cause?.message ?? ""}`.trim()),
      settled,
    ]);
    assert.equal(report.state, "settled");
    return answer;
  };
  /** What the server still runs or keeps open for one user. */
  const leftovers = (index, name) =>
    shell(
      index,
      `reply(db.getSiblingDB("admin").aggregate([{ $currentOp: { allUsers: true, idleCursors: true } }, { $match: { "effectiveUsers.user": "${name}" } }]).toArray().filter((op) => op.type === "idleCursor" || op.active).length)`,
    );

  const source = create([tenant("acme", "acme", "acme"), tenant("globex", "globex", "globex")]);

  await t.test("typed values reach the database and come back exactly", async () => {
    const wanted = {
      ids: ["65a1b2c3d4e5f60718293a4b"],
      date: "2026-01-02T03:04:05Z",
      uuid: "0e6f7ab0-6b1c-4f7e-9d3a-2f2f4a1b5c6d",
      long: "9007199254740993",
      money: "10.10",
      note: "$money",
    };
    assert.deepEqual(await read(source, "acme", "typed", wanted), [
      {
        _id: "65a1b2c3d4e5f60718293a4b",
        date: "2026-01-02T03:04:05.000Z",
        uuid: wanted.uuid,
        long: wanted.long,
        money: "10.10",
        list: [1, 2.5, null],
        note: "$money",
      },
    ]);
    assert.deepEqual(await read(source, "acme", "typed", { ...wanted, money: "10.11" }), []);
  });

  await t.test("every tenant reads its own data and nothing else", async () => {
    const below = { below: 10 };
    assert.deepEqual(await read(source, "acme", "sum", below), [{ _id: null, sum: 45 }]);
    assert.deepEqual(await read(source, "globex", "sum", below), [{ _id: null, sum: 7 }]);
    const views = (name) => ({ orders: `orders_${name}` });
    const shared = create([
      tenant("acme", "shop_acme", "shop", views("acme")),
      tenant("globex", "shop_globex", "shop", views("globex")),
    ]);
    assert.deepEqual(await read(shared, "acme", "orders"), [{ tenant: "acme", sku: "a" }]);
    assert.deepEqual(await read(shared, "acme", "joined"), [{ all: ["acme"] }]);
    assert.equal(
      await read(shared, "globex", "orders"),
      "UPSTREAM_ERROR MONGODB_USER_TOO_POWERFUL: reads the documents of other tenants",
    );
    assert.match(
      await read(create([tenant("acme", "writer", "acme")]), "acme", "rows"),
      /^UPSTREAM_ERROR MONGODB_USER_TOO_POWERFUL: may (?:createCollection|insert)$/u,
    );
    assert.equal(
      await read(
        create([{ ...tenant("acme", "acme", "acme"), password: "wrong" }]),
        "acme",
        "rows",
      ),
      "UPSTREAM_ERROR MONGODB_REFUSED: sign-in 18 AuthenticationFailed",
    );
    assert.equal(
      await read(create([tenant("acme", "globex", "acme")]), "acme", "rows"),
      "UPSTREAM_ERROR MONGODB_USER_TOO_POWERFUL: reads outside its database",
    );
    assert.equal(
      await read(source, "acme", "missing"),
      "UPSTREAM_ERROR MONGODB_COLLECTION_MISSING: missing mispelled",
    );
  });

  await t.test("answers above the limits fail and leave no cursor", async () => {
    assert.equal(await read(source, "acme", "rows"), "RESPONSE_LIMIT");
    assert.equal(await read(source, "acme", "large"), "RESPONSE_LIMIT");
    assert.equal(await leftovers(first, "acme"), 0);
    assert.equal(source.healthy(), true);
  });

  await t.test("a cancelled query ends on the server before its slot is free", async () => {
    for (const ms of [0, 5, 20, 100, 300]) {
      const { result, settled, cancel } = start(source, "acme", "endless");
      await delay(ms);
      const started = performance.now();
      cancel(new TaskFailure("CANCELLED"));
      await assert.rejects(result, /CANCELLED/u);
      assert.equal((await settled).state, "settled");
      t.diagnostic(
        `cancelled after ${ms} ms, free in ${(performance.now() - started).toFixed(1)} ms`,
      );
    }
    const { result, settled } = start(source, "acme", "endless", {}, 200);
    await assert.rejects(result, /UPSTREAM_TIMEOUT/u);
    assert.equal((await settled).state, "settled");
    assert.equal(await leftovers(first, "acme"), 0);
    // Six at once: the control connections come on top of the working ones.
    const six = Array.from({ length: 6 }, () => start(source, "acme", "endless"));
    await delay(150);
    for (const call of six) {
      call.cancel(new TaskFailure("CANCELLED"));
    }
    for (const call of six) {
      assert.equal((await call.settled).state, "settled");
    }
    assert.equal(await leftovers(first, "acme"), 0);
    assert.deepEqual(source.snapshot().debt, 0);
  });

  await t.test("a secondary answers when it is asked for", async () => {
    const secondary = create([tenant("acme", "acme", "acme")], { read: "secondary" });
    assert.deepEqual(await read(secondary, "acme", "sum", { below: 10 }), [{ _id: null, sum: 45 }]);
    const { result, settled, cancel } = start(secondary, "acme", "endless");
    await delay(100);
    cancel(new TaskFailure("CANCELLED"));
    await assert.rejects(result, /CANCELLED/u);
    const { state, resourceIdentity } = await settled;
    assert.equal(state, "settled");
    const primary = await shell(first, "reply(db.hello().topologyVersion.processId.toString())");
    assert.notEqual(resourceIdentity.processId, primary);
  });

  /** Reads until the changed set answers again. No call may leave debt. */
  const recovered = async (timeoutMs) => {
    const started = performance.now();
    while (performance.now() - started < timeoutMs) {
      const answer = await read(source, "acme", "sum", { below: 10 });
      if (Array.isArray(answer)) {
        return performance.now() - started;
      }
      await delay(50);
    }
    assert.fail("The source did not find the new primary");
  };

  await t.test("after a step-down the next calls find the new primary", async () => {
    await shell(first, "rs.stepDown(20, 5)");
    t.diagnostic(`new primary answered after ${(await recovered(30_000)).toFixed(0)} ms`);
    assert.notEqual(await cluster.primary(), first);
  });

  await t.test("a planned stop answers every query first", async () => {
    const leaving = await cluster.primary();
    let stopped = false;
    const stop = cluster.stop(leaving).then(() => {
      stopped = true;
    });
    const states = {};
    while (!stopped) {
      const { result, settled } = start(source, "acme", "endless", {}, 300);
      await result.catch(() => undefined);
      const { state } = await settled;
      states[state] = (states[state] ?? 0) + 1;
      await delay(5);
    }
    await stop;
    t.diagnostic(`calls during the stop: ${JSON.stringify(states)}`);
    assert.deepEqual(Object.keys(states), ["settled"]);
    t.diagnostic(`new primary answered after ${(await recovered(30_000)).toFixed(0)} ms`);
  });

  await t.test("a member that dies during a query leaves visible debt", async () => {
    const dying = await cluster.primary();
    const { result, settled } = start(source, "acme", "endless");
    await delay(100);
    await cluster.kill(dying);
    await assert.rejects(result);
    assert.equal((await settled).state, "debt");
    assert.deepEqual(source.snapshot(), { active: 0, debt: 1, idle: 0 });
    assert.equal(source.healthy(), false);
    assert.throws(() => start(source, "acme", "rows"), /SOURCE_DEBT/u);
  });
});
