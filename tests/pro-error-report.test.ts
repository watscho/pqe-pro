// Errors of host code, over real HTTP on loopback: each defect reaches `onError` exactly once with
// its place, an expected failure never does, and the client learns nothing new.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { AdmissionError } from "../src/execution/application/admission.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import {
  expectedFailure,
  reportError,
  type ErrorReport,
} from "../src/execution/application/error-report.ts";
import { GenericQueryEngine } from "../src/execution/application/generic-engine.ts";
import type {
  TaskContext,
  VerifiedIdentity,
} from "../src/execution/application/generic-contracts.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import {
  QueryRejection,
  type QueryRejectionCode,
} from "../src/execution/application/query-rejection.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import {
  createPqe,
  type OwnedSource,
  type PqeOptions,
} from "../src/execution/presentation/node/create-pqe.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { QueryRequestHandler } from "../src/execution/presentation/node/query-server.ts";
import { errorLog } from "../src/execution/presentation/node/error-log.ts";
import { publicProblem } from "../src/execution/presentation/node/problem.ts";

type Context = TaskContext<unknown>;
/** What the host's code does in one test. Everything left out behaves. */
interface Behaviour {
  readonly identity?: () => unknown;
  readonly authorize?: () => unknown;
  readonly root?: (context: Context) => unknown;
  readonly price?: (context: Context) => unknown;
  readonly stock?: (context: Context) => unknown;
  readonly source?: OwnedSource["start"];
}
const user: VerifiedIdentity = {
  tenantId: "acme",
  principalId: "u1",
  authScopeVersion: "1",
  context: null,
};
const page = (...ids: readonly unknown[]) => ({
  items: ids.map((id) => ({ id })),
  pageInfo: { endCursor: null, hasNextPage: false },
});
const cells = (value: unknown) => [{ id: "42", result: { status: "ready", value } }];
const broken = (): never => {
  throw new TypeError("private: price of undefined");
};
const settled = Promise.resolve({ state: "settled" as const, unknownRemoteOutcomes: 0 });
const answers = (result: Promise<unknown>) => () => ({ result, settled, cancel: () => undefined });

function query(host: Behaviour) {
  const group = (name: "price" | "stock") => ({
    source: "data",
    timeoutMs: 300,
    // The types of `defineQuery` would refuse most of what these tests return.
    load: async (_args: unknown, context: Context) =>
      (host[name]?.(context) ?? cells({ amount: 1 })) as never,
  });
  return defineQuery({
    contract: defineContract({
      id: "card.v1",
      mode: "card",
      input: z.strictObject({}),
      base: z.strictObject({ id: z.string() }),
      groups: {
        price: z.strictObject({ amount: z.number() }),
        stock: z.strictObject({ amount: z.number() }),
      },
    }),
    enrichment: true,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorize: async () => (host.authorize?.() ?? null) as null,
    root: {
      source: "data",
      load: async (_input, context) => (host.root?.(context) ?? page("42")) as never,
    },
    groups: { price: group("price"), stock: group("stock") },
  });
}
async function start(t: TestContext, host: Behaviour, changes: Partial<PqeOptions> = {}) {
  const reports: ErrorReport[] = [];
  const pqe = await createPqe({
    queries: [query(host)],
    sources: () => [
      {
        id: "data",
        kind: "http",
        capacityScope: "local_io",
        capacity: 8,
        rootReserve: 1,
        maxQueuedTasks: 8,
        maxBatchSize: 50,
        maxDurationMs: 1500,
        start: host.source ?? answers(Promise.resolve(null)),
      },
    ],
    identity: () => (host.identity ? host.identity() : user) as VerifiedIdentity,
    memoryBytes: 64 * 1024 * 1024,
    shutdown: { drainMs: 100, hardCutoffMs: 600 },
    onError: (report) => {
      reports.push(report);
    },
    ...changes,
  });
  const server = createServer((request, response) => {
    pqe.handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await pqe.close();
  });
  const { port } = server.address() as AddressInfo;
  const ask = async (route: "ndjson" | "json" | "enrichment" = "ndjson", signal?: AbortSignal) => {
    const path = route === "enrichment" ? "/v1/enrichment" : `/v1/query/${route}`;
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocolVersion: 1,
        query: "card.v1",
        input: {},
        defer: ["price", "stock"],
        ...(route === "enrichment" ? { ids: ["42"] } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
    const text = await answer.text();
    return {
      status: answer.status,
      requestId: answer.headers.get("x-pqe-request-id"),
      text,
      codes: new Set([...text.matchAll(/"code":"([A-Z_]+)"/gu)].map((match) => match[1])),
    };
  };
  return { ask, pqe, reports };
}
/** The message of an error and of its causes. */
function messages(error: unknown): string[] {
  return error instanceof Error
    ? [error.message, ...messages(error.cause)]
    : error === undefined
      ? []
      : [JSON.stringify(error)];
}

interface Defect {
  readonly name: string;
  readonly host: Behaviour;
  readonly answer: readonly [number, string];
  readonly stage: ErrorReport["stage"];
  readonly message: RegExp;
}
const defects: readonly Defect[] = [
  ...(["identity", "authorize", "root"] as const).map((place) => ({
    name: `${place} throws`,
    host: { [place]: broken },
    answer: [500, "INTERNAL_ERROR"] as const,
    stage: place === "authorize" ? ("authorization" as const) : place,
    message: /^private: price of undefined$/u,
  })),
  {
    name: "identity returns a wrong shape",
    host: { identity: () => ({ tenant: "acme" }) },
    answer: [500, "INVALID_IDENTITY_RESULT"],
    stage: "identity",
    message: /^INVALID_IDENTITY_RESULT\n.*tenantId/su,
  },
  {
    name: "authorize returns a wrong shape",
    host: { authorize: () => ({ role: 1 }) },
    answer: [500, "INVALID_AUTHORIZATION_RESULT"],
    stage: "authorization",
    message: /^INVALID_AUTHORIZATION_RESULT\n.*expected null/su,
  },
  {
    name: "the root returns a wrong shape",
    host: { root: () => page(42) },
    answer: [500, "INVALID_ROOT_RESULT"],
    stage: "root",
    message: /^INVALID_ROOT_RESULT\n.*expected string/su,
  },
  {
    name: "the root returns an id twice",
    host: { root: () => page("42", "42") },
    answer: [500, "INVALID_ROOT_RESULT"],
    stage: "root",
    message: /^INVALID_ROOT_RESULT\nINVALID_BATCH_IDS$/u,
  },
  {
    name: "the root returns too many rows",
    host: { root: () => page("1", "2", "3") },
    answer: [500, "INVALID_ROOT_RESULT"],
    stage: "root",
    message: /^INVALID_ROOT_RESULT\nPAGE_SIZE_EXCEEDED$/u,
  },
  ...(
    [
      ["throws", broken, /^private: price of undefined$/u],
      ["returns a wrong value", () => cells({ amount: "1" }), /expected number/u],
      ["misses a row", () => [], /^INVALID_BATCH_IDS$/u],
      [
        "calls a source that it did not declare",
        (context: Context) => context.call("datta", 1, z.null()),
        /^BUSINESS_CALL_BUDGET\nSOURCE_NOT_DECLARED: datta$/u,
      ],
      [
        "calls its source twice",
        async (context: Context) => {
          await context.call("data", 1, z.null());
          return await context.call("data", 1, z.null());
        },
        /^BUSINESS_CALL_BUDGET$/u,
      ],
      [
        "expects another output of its source",
        (context: Context) => context.call("data", 1, z.string()),
        /expected string/u,
      ],
    ] as const
  ).map(([name, price, message]) => ({
    name: `a group ${name}`,
    host: { price },
    answer: [200, "INVALID_RESULT"] as const,
    stage: "group" as const,
    message,
  })),
  {
    name: "a group rejects with something that is not an error",
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
    host: { price: () => Promise.reject("boom") },
    answer: [200, "INTERNAL_ERROR"],
    stage: "group",
    message: /^INTERNAL_ERROR\n"boom"$/u,
  },
  {
    name: "a source throws before it starts",
    host: { price: (context) => context.call("data", 1, z.null()), source: broken },
    answer: [200, "INVALID_RESULT"],
    stage: "group",
    message: /^private: price of undefined$/u,
  },
  {
    name: "a source of the host rejects",
    host: {
      price: (context) => context.call("data", 1, z.null()),
      source: () => answers(Promise.reject(new Error("private: unknown column")))(),
    },
    answer: [200, "INVALID_RESULT"],
    stage: "group",
    message: /^private: unknown column$/u,
  },
  {
    name: "an adapter gives the reason of a wrong statement",
    host: {
      price: (context) => context.call("data", 1, z.null()),
      source: () => {
        const cause = new Error("private: SQLSTATE 42703");
        return answers(
          Promise.reject(new SourceFailure("rejected", "UPSTREAM_ERROR", { cause })),
        )();
      },
    },
    answer: [200, "UPSTREAM_ERROR"],
    stage: "group",
    message: /^UPSTREAM_ERROR\nprivate: SQLSTATE 42703$/u,
  },
];
for (const { name, host, answer, stage, message } of defects) {
  void test(`one report: ${name}`, async (t) => {
    const { ask, reports } = await start(t, host);
    for (const route of stage === "root"
      ? (["ndjson"] as const)
      : (["ndjson", "enrichment"] as const)) {
      reports.length = 0;
      const { status, codes, requestId, text } = await ask(route);
      assert.deepEqual([status, [...codes]], [answer[0], [answer[1]]], route);
      assert.doesNotMatch(text, /private|datta|amount.*expected/u);
      assert.equal(reports.length, 1, route);
      const [report] = reports;
      assert.ok(report && requestId);
      assert.match(messages(report.error).join("\n"), message);
      assert.deepEqual(
        { ...report, error: null },
        {
          error: null,
          requestId,
          query: "card.v1",
          stage,
          group: stage === "group" ? "price" : null,
        },
      );
      assert.ok(Object.isFrozen(report));
    }
  });
}

void test("two broken groups of one request give two reports", async (t) => {
  const { ask, reports } = await start(t, { price: broken, stock: broken });
  assert.equal((await ask("json")).status, 200);
  assert.deepEqual(reports.map((report) => report.group).sort(), ["price", "stock"]);
});

void test("expected failures are not reported", async (t) => {
  const cases: readonly [string, Behaviour, number, string | undefined][] = [
    ["success", {}, 200, undefined],
    ["no session", { identity: () => null }, 401, "UNAUTHENTICATED"],
    [
      "no access",
      {
        authorize: () => {
          throw new QueryRejection("FORBIDDEN");
        },
      },
      403,
      "FORBIDDEN",
    ],
    ["a slow group", { price: () => sleep(350) }, 200, "GROUP_TIMEOUT"],
    [
      "a source that is down",
      {
        price: (context) => context.call("data", 1, z.null()),
        source: () => answers(Promise.reject(new SourceFailure("transport", "UPSTREAM_ERROR")))(),
      },
      200,
      "UPSTREAM_ERROR",
    ],
    // Its outcome is already decided when it fails.
    ["a group that fails too late", { price: () => sleep(350).then(broken) }, 200, "GROUP_TIMEOUT"],
  ];
  await Promise.all(
    cases.map(async ([name, host, status, code]) => {
      const { ask, reports } = await start(t, host);
      const answer = await ask();
      assert.deepEqual([answer.status, [...answer.codes][0]], [status, code], name);
      await sleep(100);
      assert.deepEqual(reports, [], name);
    }),
  );
});

void test("a defect of the engine is one report, although another group still runs", async (t) => {
  const waiting = (context: Context) =>
    new Promise((_resolve, reject) => {
      context.signal.addEventListener("abort", () => {
        reject(new Error("aborted"));
      });
    });
  const { pqe, reports } = await start(t, { stock: waiting });
  const encoder = ndjsonEncoder();
  const engine = new GenericQueryEngine({
    ...pqe.engine.options,
    encoder: {
      encode(event) {
        if (event.type === "patch") {
          throw new Error("ENCODER_DEFECT");
        }
        return encoder.encode(event);
      },
    },
  });
  const handle = engine.execute({
    requestId: "defect",
    readRequest: async () => ({
      protocolVersion: 1,
      query: "card.v1",
      input: {},
      defer: ["price", "stock"],
    }),
    readIdentity: async () => user,
  });
  const types: string[] = [];
  for await (const { event } of handle.events) {
    types.push(event.type === "complete" ? event.status : event.type);
  }
  handle.transportClosed();
  await handle.cleanupDone;
  assert.deepEqual(types, ["initial", "failed"]);
  assert.deepEqual(
    reports.map(({ error, ...place }) => [messages(error), place]),
    [[["ENCODER_DEFECT"], { requestId: "defect", query: "card.v1", stage: "engine", group: null }]],
  );
});

void test("a 500 that is decided outside the engine is reported too", async (t) => {
  const { pqe, reports } = await start(t, {});
  const { registry } = pqe.engine.options;
  const requests = new QueryRequestHandler(pqe.engine, {
    evidence: () => user,
    metrics: broken,
  });
  const server = createServer((request, response) => {
    void requests.handle(request, response, false);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const metrics = await fetch(`${origin}/metrics`);
  assert.equal(metrics.status, 500);
  assert.doesNotMatch(await metrics.text(), /private/u);
  // The engine is done and the initial event is read when the answer is put together.
  const get = registry.get.bind(registry);
  let calls = 0;
  t.mock.method(registry, "get", (id: string) => (++calls === 3 ? broken() : get(id)));
  const answer = await fetch(`${origin}/v1/query/json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ protocolVersion: 1, query: "card.v1", input: {} }),
  });
  assert.equal(answer.status, 500);
  assert.deepEqual(
    reports.map(({ error, ...place }) => [messages(error), place]),
    [
      [
        ["private: price of undefined"],
        {
          requestId: metrics.headers.get("x-pqe-request-id"),
          query: null,
          stage: "request",
          group: null,
        },
      ],
      [
        ["private: price of undefined"],
        {
          requestId: answer.headers.get("x-pqe-request-id"),
          query: "card.v1",
          stage: "engine",
          group: null,
        },
      ],
    ],
  );
});

void test("a client that leaves causes no report, whatever its cancellation breaks", async (t) => {
  const client = new AbortController();
  let cancelled = 0;
  const waiting = (context: Context) =>
    new Promise((_resolve, reject) => {
      context.signal.addEventListener("abort", () => {
        cancelled++;
        reject(new Error("the query was cancelled by us"));
      });
      client.abort();
    });
  const { ask, pqe, reports } = await start(t, { price: waiting, stock: waiting });
  await assert.rejects(ask("ndjson", client.signal), { name: "AbortError" });
  while (pqe.engine.owned) {
    await sleep(1);
  }
  assert.ok(cancelled);
  assert.deepEqual(reports, []);
});

void test("a hook that throws or rejects changes nothing", async (t) => {
  let calls = 0;
  for (const onError of [
    () => {
      calls++;
      throw new Error("the logger is down");
    },
    () => {
      calls++;
      return Promise.reject(new Error("the logger is down"));
    },
  ]) {
    const { ask } = await start(t, { price: broken }, { onError });
    const answer = await ask();
    assert.equal(answer.status, 200);
    assert.match(answer.text, /"type":"complete"/u);
  }
  assert.equal(calls, 2);
});

void test("a hook keeps its receiver", () => {
  const host = {
    seen: 0,
    onError() {
      this.seen++;
    },
  };
  const place = { requestId: "r", query: null, stage: "request", group: null } as const;
  reportError(host, { ...place, error: new Error("defect") });
  reportError(host, { ...place, error: new TaskFailure("OVERLOADED") });
  assert.equal(host.seen, 1);
});

void test("every failure that is answered with 500 is reported", () => {
  const rejections: Readonly<Record<QueryRejectionCode, boolean>> = {
    INVALID_REQUEST: true,
    INVALID_CURSOR: true,
    UNSUPPORTED_PROTOCOL: true,
    QUERY_NOT_FOUND: true,
    UNAUTHENTICATED: true,
    FORBIDDEN: true,
    INVALID_IDENTITY_RESULT: false,
    INVALID_AUTHORIZATION_RESULT: false,
    INVALID_ROOT_RESULT: false,
  };
  for (const [code, expected] of Object.entries(rejections)) {
    const error = new QueryRejection(code as QueryRejectionCode);
    assert.equal(expectedFailure(error), expected, code);
    assert.equal(publicProblem(error, "r").status === 500, !expected, code);
  }
  assert.equal(expectedFailure(new AdmissionError("OVERLOADED")), true);
  assert.equal(expectedFailure(new AuthorityError("not_started", "CONTROL_UNAVAILABLE")), true);

  const expected = [
    ...["AUTHENTICATION_FAILED", "IDENTITY_EVIDENCE_LIMIT", "INVALID_CONTENT_TYPE"],
    ...["INVALID_GROUPS", "INVALID_REQUEST", "NOT_ACCEPTABLE", "RATE_LIMITED", "REQUEST_LIMIT"],
    ...["REQUEST_TOO_LARGE", "CIRCUIT_OPEN", "ENGINE_NOT_READY", "FEATURE_DISABLED", "OVERLOADED"],
    ...["SOURCE_DEBT", "UPSTREAM_ERROR", "DEADLINE_EXCEEDED", "PREPARATION_TIMEOUT"],
    ...["ROOT_TIMEOUT", "UPSTREAM_TIMEOUT"],
  ];
  for (const code of expected) {
    assert.equal(expectedFailure(new TaskFailure(code)), true, code);
    assert.notEqual(publicProblem(new TaskFailure(code), "r").status, 500, code);
  }
  // Nobody receives an answer for these, or only a group ends with them.
  for (const code of [
    ...["CANCELLED", "CHANNEL_CLOSED", "SERVER_SHUTDOWN", "WRITE_FAILED"],
    ...["GROUP_TIMEOUT", "SOURCE_CLOSED"],
  ]) {
    assert.equal(expectedFailure(new TaskFailure(code)), true, code);
  }
  for (const code of ["INTERNAL_ERROR", "RESPONSE_LIMIT", "A_CODE_NOBODY_HAS_LISTED"]) {
    assert.equal(expectedFailure(new TaskFailure(code)), false, code);
    assert.equal(publicProblem(new TaskFailure(code), "r").status, 500, code);
  }
  const cause = new Error("SQLSTATE 42703");
  assert.equal(expectedFailure(new SourceFailure("rejected", "UPSTREAM_ERROR", { cause })), false);
  // A root answers it with 502, but it is the host's schema that did not match.
  assert.equal(expectedFailure(new SourceFailure("invalid_response", "INVALID_RESULT")), false);
  for (const error of [new Error("OVERLOADED"), { code: "OVERLOADED" }, "OVERLOADED", undefined]) {
    assert.equal(expectedFailure(error), false);
  }
});

const report = (error: unknown, changes: Partial<ErrorReport> = {}): ErrorReport => ({
  error,
  requestId: "r1",
  query: "card.v1",
  stage: "group",
  group: "price",
  ...changes,
});
void test("the default log writes messages, stacks and causes, but no other property", () => {
  const entries: string[] = [];
  const log = errorLog((entry) => entries.push(entry));
  const upstream = Object.assign(new Error("status 500"), {
    config: { headers: { authorization: "Bearer hunter2" } },
  });
  log(report(new Error("cannot load prices", { cause: upstream })));
  assert.match(
    entries[0] ?? "",
    /^\[pqe\] card\.v1, group price, request r1\nError: cannot load prices\n {4}at /u,
  );
  assert.match(entries[0] ?? "", /\nCaused by: Error: status 500\n {4}at /u);
  assert.doesNotMatch(entries[0] ?? "", /hunter2|authorization/u);

  const { error } = z.strictObject({ amount: z.number() }).safeParse({ amount: "hunter2" });
  log(report(error, { stage: "root", group: null }));
  assert.match(entries[1] ?? "", /^\[pqe\] card\.v1, root, request r1\nZodError: .*amount/su);
  assert.doesNotMatch(entries[1] ?? "", /hunter2/u);

  log(report("boom", { query: null, stage: "request", group: null }));
  assert.equal(entries[2], "[pqe] no query, request, request r1\nboom");
  log(report({ token: "hunter2" }, { stage: "identity" }));
  assert.match(entries[3] ?? "", /A thrown value without a message: object$/u);

  const cyclic = new Error("c".repeat(20_000));
  cyclic.cause = cyclic;
  log(report(cyclic, { stage: "engine" }));
  assert.equal(entries[4]?.match(/Caused by/gu)?.length, 4);
  assert.ok((entries[4]?.length ?? 0) < 42_000);
});

void test("the default log limits each place and says what it left out", () => {
  const entries: string[] = [];
  let now = 0;
  const log = errorLog(
    (entry) => entries.push(entry.split("\n")[0] ?? ""),
    () => now,
  );
  for (let index = 0; index < 1000; index++) {
    now = index * 9;
    log(report(new Error("broken")));
  }
  assert.equal(entries.length, 3);
  log(report(new Error("broken"), { group: "stock" }));
  assert.equal(entries.at(-1), "[pqe] card.v1, group stock, request r1");
  now = 10_000;
  log(report(new Error("broken")));
  assert.equal(
    entries.at(-1),
    "[pqe] card.v1, group price, request r1, 997 earlier errors here were left out",
  );
  now = 20_000;
  log(report(new Error("broken")));
  assert.equal(entries.at(-1), "[pqe] card.v1, group price, request r1");
});

void test("createPqe writes to console.error unless the host takes over", async (t) => {
  const written = t.mock.method(console, "error", () => undefined);
  const own = await start(t, { price: broken });
  await own.ask();
  assert.equal(written.mock.callCount(), 0);

  // As if the option were left out: `start` would otherwise collect the reports.
  const silent = await start(t, { price: broken }, { onError: undefined as never });
  const { requestId } = await silent.ask();
  assert.equal(written.mock.callCount(), 1);
  const entry: unknown = written.mock.calls[0]?.arguments[0];
  assert.match(
    String(entry),
    new RegExp(`^\\[pqe\\] card\\.v1, group price, request ${requestId}\\n`, "u"),
  );
});
