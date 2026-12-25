// MongodbSource against a scripted member: what it sends, what it refuses, and when a slot is free.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Document } from "bson";
import { z } from "zod";
import type { Clock } from "../src/execution/application/ports.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import {
  MongodbSource,
  mongodbSourceConfigSchema,
  param,
  type MongodbVariant,
} from "../src/exports/mongodb.ts";
import {
  documents,
  envelope,
  grant,
  ObjectId,
  password,
  refusal,
  ScriptedMember,
  type Script,
} from "./mongodb-fixture.ts";

const tls = { cert: "", key: "" };
let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "pqe-mongodb-"));
  const [key, cert] = [join(directory, "server.key"), join(directory, "server.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", key, "-out", cert], { stdio: "ignore" });
  Object.assign(tls, { cert: await readFile(cert, "utf8"), key: await readFile(key, "utf8") });
});
after(() => rm(directory, { recursive: true, force: true }));

const prices: MongodbVariant = {
  id: "prices",
  collection: "prices",
  find: { sku: { $in: param("skus") } },
  parameters: z.strictObject({ skus: z.array(z.string()) }),
  row: z.strictObject({ _id: z.string(), amount: z.number() }),
  maxRows: 2,
  maxBytes: 1024,
};
const input = { variant: "prices", parameters: { skus: ["a"] } };
const row = { _id: new ObjectId("65a1b2c3d4e5f60718293a4b"), amount: 5 };
const plainRow = { _id: "65a1b2c3d4e5f60718293a4b", amount: 5 };
const acme = { tenantId: "acme", user: "acme", password, database: "shop" };

async function member(t: TestContext, script: Script = {}): Promise<ScriptedMember> {
  const scripted = new ScriptedMember(tls, {
    query: ({ answer }) => {
      answer(documents([row]));
    },
    ...script,
  });
  await scripted.listen();
  t.after(() => scripted.stop());
  return scripted;
}
type Settings = Partial<ConstructorParameters<typeof MongodbSource>[0]>;
function sourceFor(t: TestContext, hosts: readonly string[], settings: Settings = {}) {
  const source = new MongodbSource(
    {
      id: "shop",
      hosts: [...hosts],
      ca: tls.cert,
      replicaSet: "rs0",
      tenants: [acme],
      ...settings,
    },
    [prices],
  );
  t.after(() => source.close());
  return source;
}
interface Options {
  readonly tenantId?: string;
  readonly ms?: number;
  readonly clock?: Clock;
  readonly raw?: unknown;
}
function call(
  source: MongodbSource,
  { tenantId = "acme", ms = 1000, clock = systemClock, raw = input }: Options = {},
) {
  const identities: Readonly<Record<string, string | number>>[] = [];
  const operation = source.start(raw, {
    ...callContext({
      tenantId,
      clock,
      kind: "group",
      signal: new AbortController().signal,
      deadlineAtMs: clock.now() + ms,
      requestId: "request",
      operationId: "operation",
    }),
    acquired: (identity) => {
      identities.push(identity);
      return Promise.resolve();
    },
  });
  const { result, settled } = operation;
  return { result, settled, identities, cancel: (reason: Error) => operation.cancel(reason) };
}
const failure =
  (category: SourceFailure["category"], code: string, reason?: RegExp) => (error: unknown) => {
    assert.ok(error instanceof SourceFailure, String(error));
    assert.deepEqual([error.category, error.code], [category, code]);
    if (reason) {
      assert.match(error.cause instanceof Error ? error.cause.message : "", reason);
    } else {
      assert.equal(error.cause, undefined);
    }
    return true;
  };
const nothingLeft = { state: "settled", unknownRemoteOutcomes: 0 };

void test("a call checks the reader once, sends one bounded command and keeps the connection", async (t) => {
  const server = await member(t);
  const source = sourceFor(t, [server.address]);
  const first = call(source);
  assert.deepEqual(await first.result, [plainRow]);
  const report = await first.settled;
  assert.deepEqual(report.resourceIdentity, first.identities[0]);
  assert.deepEqual(first.identities[0], {
    processId: server.processId.toHexString(),
    connectionId: 1,
    call: 1,
  });
  assert.deepEqual(source.snapshot(), { active: 0, debt: 0, idle: 1 });
  const second = call(source);
  await second.result;
  assert.deepEqual((await second.settled).resourceIdentity, { ...first.identities[0], call: 2 });
  assert.equal(server.opened, 1);
  assert.deepEqual(server.names, ["connectionStatus", "listCollections", "find", "find"]);
  const { lsid, maxTimeMS, ...command } = server.commands.at(-1) ?? {};
  assert.deepEqual(command, {
    find: "prices",
    filter: { sku: { $in: ["a"] } },
    limit: 3,
    batchSize: 4,
    $db: "shop",
  });
  assert.ok(lsid && Number(maxTimeMS) > 0 && Number(maxTimeMS) <= 1000);
  await source.close();
  assert.throws(() => call(source), /OVERLOADED/u);
  assert.equal(source.healthy(), false);
});

void test("an unused connection closes after ten seconds and never serves another tenant", async (t) => {
  const server = await member(t, {
    grants: [grant("shop", "acme_prices")],
  });
  const view = (tenantId: string) => ({
    ...acme,
    tenantId,
    user: tenantId,
    views: { prices: `${tenantId}_prices` },
  });
  const timers = new Map<() => void, number>();
  const clock: Clock = {
    now: () => systemClock.now(),
    schedule: (callback, delayMs) => {
      if (delayMs !== 10_000) {
        return systemClock.schedule(callback, delayMs);
      }
      timers.set(callback, delayMs);
      return () => timers.delete(callback);
    },
  };
  const source = sourceFor(t, [server.address], {
    capacity: 1,
    rootReserve: 0,
    tenants: [view("acme"), view("globex")],
  });
  await call(source, { clock }).settled;
  assert.equal(server.commands.at(-1)?.find, "acme_prices");
  server.script.grants = [grant("shop", "globex_prices")];
  await call(source, { clock, tenantId: "globex" }).result;
  assert.equal(server.commands.at(-1)?.find, "globex_prices");
  assert.equal(server.opened, 2);
  await wait(20);
  assert.equal(server.open, 1, "the capacity holds for all tenants together");
  assert.equal(timers.size, 1);
  for (const expire of [...timers.keys()]) {
    expire();
  }
  await wait(20);
  assert.equal(server.open, 0);
  assert.deepEqual(source.snapshot(), { active: 0, debt: 0, idle: 0 });
});

void test("a mistake of the host is named without a value, an outage is not", async (t) => {
  const refuse = (code: number, name: string): Script => ({
    query: ({ answer }) => {
      answer(refusal(code, name));
    },
  });
  for (const [script, pattern] of [
    [refuse(13, "Unauthorized"), /^MONGODB_REFUSED: prices 13 Unauthorized$/u],
    [refuse(2, "BadValue"), /^MONGODB_REFUSED: prices 2 BadValue$/u],
    [refuse(40415, "Location40415"), /^MONGODB_REFUSED: prices 40415 Location40415$/u],
    [{ password: "another" }, /^MONGODB_REFUSED: sign-in 18 AuthenticationFailed$/u],
    [{ collections: ["other"] }, /^MONGODB_COLLECTION_MISSING: prices prices$/u],
    [{ grants: [grant("shop", "", ["find", "insert"])] }, /TOO_POWERFUL: may insert$/u],
    [{ grants: [grant("", "")] }, /TOO_POWERFUL: reads outside its database$/u],
    [{ grants: [grant("other", "")] }, /TOO_POWERFUL: reads outside its database$/u],
    [{ grants: [{ resource: { cluster: true }, actions: ["inprog"] }] }, /outside its database$/u],
    [{ hello: { msg: "isdbgrid" } }, /^MONGODB_SHARDED_CLUSTER$/u],
    [{ hello: { maxWireVersion: 17 } }, /^MONGODB_SERVER_UNSUPPORTED$/u],
    [{ hello: { topologyVersion: undefined } }, /^MONGODB_SERVER_UNSUPPORTED$/u],
    [{ hello: { setName: "rs1" } }, /^MONGODB_REPLICA_SET_DIFFERS$/u],
  ] as const) {
    const server = await member(t, script as Script);
    const source = sourceFor(t, [server.address]);
    const { result, settled: end } = call(source);
    await assert.rejects(result, failure("rejected", "UPSTREAM_ERROR", pattern), String(pattern));
    assert.equal((await end).state, "settled");
    await source.close();
  }
  for (const [name, code] of [
    ["MaxTimeMSExpired", "UPSTREAM_TIMEOUT"],
    ["InterruptedAtShutdown", "UPSTREAM_ERROR"],
    ["SomethingNew", "UPSTREAM_ERROR"],
  ] as const) {
    const server = await member(t, refuse(1, name));
    const { result, settled: end } = call(sourceFor(t, [server.address]));
    await assert.rejects(result, failure("server", code));
    assert.equal((await end).state, "settled");
  }
  const server = await member(t);
  const { result } = call(sourceFor(t, [server.address], { ca: undefined }));
  await assert.rejects(result, failure("rejected", "UPSTREAM_ERROR", /SIGNED_CERT/u));
});

void test("tenants of one database need their own views and may read nothing else in it", async (t) => {
  const tenant = (tenantId: string, views?: Record<string, string>) => ({
    ...acme,
    tenantId,
    user: tenantId,
    ...(views && { views }),
  });
  const accepted = (...tenants: ReturnType<typeof tenant>[]) =>
    mongodbSourceConfigSchema.safeParse({
      id: "shop",
      hosts: ["localhost"],
      capacity: 1,
      rootReserve: 0,
      maxQueuedTasks: 0,
      maxDurationMs: 1000,
      cleanupMs: 100,
      tenants,
    }).success;
  assert.equal(accepted(tenant("a", { prices: "a" }), tenant("b", { prices: "b" })), true);
  for (const tenants of [
    [tenant("a"), tenant("b")],
    [tenant("a", { prices: "a" }), tenant("b")],
    [tenant("a", { prices: "a" }), tenant("b", { prices: "a" })],
    [tenant("a", { prices: "a" }), tenant("b", { stock: "b" })],
    [tenant("a", { prices: "a" }), tenant("b", { prices: "prices" })],
    [tenant("a", { prices: "a" }), { ...tenant("b"), database: "SHOP" }],
    [tenant("a"), { ...tenant("b"), user: "a", database: "other" }],
  ]) {
    assert.equal(accepted(...tenants), false, JSON.stringify(tenants));
  }
  for (const collection of ["", "prices", "b"]) {
    const server = await member(t, { grants: [grant("shop", "a"), grant("shop", collection)] });
    const tenants = [tenant("a", { prices: "a" }), tenant("b", { prices: "b" })];
    const { result } = call(sourceFor(t, [server.address], { tenants }), { tenantId: "a" });
    await assert.rejects(
      result,
      failure("rejected", "UPSTREAM_ERROR", /TOO_POWERFUL: reads the documents of other tenants$/u),
    );
    assert.deepEqual(server.names, ["connectionStatus"], "nothing is read before the check");
  }
});

void test("answers above the limits fail as a whole and leave no cursor", async (t) => {
  let answers: Document | undefined = documents([row, row, row]);
  const server = await member(t, {
    query: ({ answer, requestId }) => {
      // Announces 16 MB and never sends them; the first bytes must be enough.
      answer(answers ?? envelope(documents([row]), requestId, 16_000_000));
    },
  });
  const source = sourceFor(t, [server.address]);
  const limited = failure("invalid_response", "RESPONSE_LIMIT");
  await assert.rejects(call(source).result, limited);
  answers = documents([{ ...row, amount: 1, _id: "x".repeat(2000) }]);
  await assert.rejects(call(source).result, limited);
  assert.equal(server.opened, 1);

  // The server ended the batch early: the rows are not all, and a cursor stays open.
  answers = documents([row], 77n);
  const early = call(source);
  await assert.rejects(early.result, limited);
  assert.equal((await early.settled).state, "settled");
  assert.equal(server.names.at(-1), "killSessions");
  assert.deepEqual(server.commands.at(-1)?.killSessions, [server.commands.at(-2)?.lsid]);
  assert.equal(server.opened, 1);
  await source.close();

  answers = undefined;
  const other = sourceFor(t, [server.address]);
  server.commands.length = 0;
  const large = call(other);
  await assert.rejects(large.result, limited);
  assert.equal((await large.settled).state, "settled");
  assert.deepEqual(server.names, ["connectionStatus", "listCollections", "find", "killSessions"]);
  assert.deepEqual(other.snapshot(), { active: 0, debt: 0, idle: 0 });
});

void test("cancellation kills the command and frees the slot with its answer", async (t) => {
  const server = await member(t, {
    query: (received) => {
      received.onKill = () => {
        setTimeout(() => {
          received.answer(refusal(11601, "Interrupted"));
        }, 40);
      };
    },
  });
  const source = sourceFor(t, [server.address]);
  const { result, settled: end, cancel } = call(source);
  await wait(60);
  assert.equal(server.running.size, 1);
  const started = performance.now();
  cancel(new TaskFailure("CANCELLED"));
  await assert.rejects(result, /CANCELLED/u);
  assert.ok(performance.now() - started < 30, "the caller does not wait for the server");
  assert.deepEqual(source.snapshot(), { active: 1, debt: 0, idle: 0 });
  const { resourceIdentity, ...report } = await end;
  assert.deepEqual(report, nothingLeft);
  assert.equal(resourceIdentity?.connectionId, 1);
  assert.ok(performance.now() - started >= 38, "the slot waits for the answer");
  assert.deepEqual(server.names.slice(3, 5), ["aggregate", "killOp"]);
  assert.deepEqual(source.snapshot(), { active: 0, debt: 0, idle: 1 });
  await wait(20);
  assert.equal(server.open, 1, "only the control connection has closed");
});

void test("a deadline that the server keeps itself needs no kill", async (t) => {
  const server = await member(t, {
    query: ({ answer, command }) => {
      setTimeout(
        () => {
          answer(refusal(50, "MaxTimeMSExpired"));
        },
        Number(command.maxTimeMS) + 2,
      );
    },
  });
  const source = sourceFor(t, [server.address]);
  const { result, settled: end } = call(source, { ms: 80 });
  await assert.rejects(result, /UPSTREAM_TIMEOUT/u);
  assert.equal((await end).state, "settled");
  assert.equal(source.snapshot().idle, 1);
});

void test("without proof the slot becomes debt and the source stops", async (t) => {
  const lose = { query: ({ socket }) => socket.destroy() } satisfies Script;
  const cases: readonly [string, Script, (server: ScriptedMember) => void, string][] = [
    ["the server never answers", { query: () => undefined }, () => undefined, "debt"],
    [
      "the connection is lost and nobody saw the command",
      { ...lose, visible: false },
      () => undefined,
      "debt",
    ],
    [
      "the connection is lost and the server is a new process",
      lose,
      (server) => {
        server.processId = new ObjectId();
      },
      "debt",
    ],
    [
      "the connection is lost, the command was seen and is gone",
      {
        query: (received) => {
          received.onKill = () => {
            // The answer has no way back, but the command is over.
            received.answer(refusal(11601, "Interrupted"));
          };
          received.socket.destroy();
        },
      },
      () => undefined,
      "settled",
    ],
  ];
  for (const [name, script, change, state] of cases) {
    const server = await member(t);
    const source = sourceFor(t, [server.address], { cleanupMs: 150 });
    await call(source).settled;
    server.script = { ...server.script, ...script };
    const { result, settled: end } = call(source, { ms: 60 });
    change(server);
    await assert.rejects(result, name);
    const report = await end;
    assert.equal(report.state, state, name);
    assert.equal(report.unknownRemoteOutcomes, 0);
    assert.equal(source.healthy(), state === "settled", name);
    assert.deepEqual(source.snapshot(), { active: 0, debt: state === "debt" ? 1 : 0, idle: 0 });
    if (state === "debt") {
      assert.throws(() => call(source), /SOURCE_DEBT/u);
    }
  }
});

void test("a replica set is searched for its primary, also after a change", async (t) => {
  const secondary = { isWritablePrimary: false, secondary: true };
  const [one, two] = [await member(t, { hello: secondary }), await member(t)];
  const gone = await member(t);
  const dead = gone.address;
  await gone.stop();
  const source = sourceFor(t, [dead, one.address, two.address]);
  assert.deepEqual(await call(source).result, [plainRow]);
  assert.deepEqual([one.names, two.names.at(-1)], [[], "find"], "no sign-in on the wrong member");

  // The primary steps down: this call fails, the next one finds the new primary.
  one.script.hello = {};
  two.script = {
    ...two.script,
    hello: secondary,
    query: ({ answer }) => {
      answer(refusal(13435, "NotPrimaryNoSecondaryOk"));
    },
  };
  const stepped = call(source);
  await assert.rejects(stepped.result, failure("server", "UPSTREAM_ERROR"));
  assert.equal((await stepped.settled).state, "settled");
  assert.equal(source.snapshot().idle, 0);
  assert.deepEqual(await call(source).result, [plainRow]);
  assert.equal(one.names.at(-1), "find");

  // Nobody is primary: an outage without debt.
  one.script.hello = secondary;
  const other = sourceFor(t, [dead, one.address, two.address]);
  const election = call(other);
  await assert.rejects(election.result, failure("transport", "UPSTREAM_ERROR"));
  assert.deepEqual(await election.settled, nothingLeft);
  const reading = sourceFor(t, [dead, one.address], { read: "secondary" });
  assert.deepEqual(await call(reading).result, [plainRow]);
  assert.deepEqual(one.commands.at(-1)?.$readPreference, { mode: "secondaryPreferred" });

  // The connection that cancels a command asks the same secondary.
  one.script.query = (received) => {
    received.onKill = () => {
      received.answer(refusal(11601, "Interrupted"));
    };
  };
  const long = call(reading);
  await wait(40);
  long.cancel(new TaskFailure("CANCELLED"));
  await assert.rejects(long.result, /CANCELLED/u);
  assert.equal((await long.settled).state, "settled");
});

void test("a cancelled call that never sent its query leaves nothing behind", async (t) => {
  const server = await member(t);
  const source = sourceFor(t, [server.address]);
  const { result, settled: end, cancel, identities } = call(source);
  cancel(new TaskFailure("CANCELLED"));
  await assert.rejects(result, /CANCELLED/u);
  assert.deepEqual(await end, nothingLeft);
  assert.deepEqual(identities, []);
  assert.deepEqual(source.snapshot(), { active: 0, debt: 0, idle: 0 });
  for (const [raw, tenantId] of [
    [{ variant: "other", parameters: {} }, "acme"],
    [{ variant: "prices", parameters: { skus: "a" } }, "acme"],
    [{ variant: "prices", parameters: { skus: [{ $ne: 1 }] } }, "acme"],
    [{ variant: "prices", parameters: { skus: ["x".repeat(17000)] } }, "acme"],
    [input, "unknown"],
  ] as const) {
    assert.throws(() => call(source, { raw, tenantId }), /INVALID_RESULT/u);
  }
  assert.equal(source.snapshot().active, 0);
});
