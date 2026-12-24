import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { RedisSource, redisSourceConfigSchema } from "../src/exports/redis.ts";
import { RedisReply, command } from "../src/execution/infrastructure/redis/resp.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { ManualClock } from "./helpers.ts";

void test("fragmented RESP2 preserves nulls, empty strings, embedded CRLF and multibyte text", () => {
  const reply = new RedisReply(4);
  const bytes = Buffer.from("*4\r\n$-1\r\n$0\r\n\r\n$4\r\nx\r\ny\r\n$2\r\nπ\r\n");
  for (const byte of bytes.subarray(0, -1)) {
    assert.equal(reply.push(Buffer.of(byte)), undefined);
  }
  assert.deepEqual(reply.push(bytes.subarray(-1)), {
    error: false,
    values: [null, "", "x\r\ny", "π"],
  });
  assert.equal(command(["GET", "π"]).toString(), "*2\r\n$3\r\nGET\r\n$2\r\nπ\r\n");
});

void test("Redis rejects wrong counts, bad framing, invalid UTF-8 and oversized responses", () => {
  for (const bad of [
    "*2\r\n",
    "*1\r\n$01\r\na\r\n",
    "*1\r\n$1\r\na!!",
    "*1\r\n$-1\r\n:1\r\n",
    "*1\r\n$1\r\n\xff\r\n",
  ]) {
    assert.throws(() => new RedisReply(1).push(Buffer.from(bad, "latin1")), /INVALID_RESULT/u);
  }
  assert.throws(() => new RedisReply("bulk").push(Buffer.from("$65536\r\n")), /RESPONSE_LIMIT/u);
  assert.throws(() => new RedisReply("bulk").push(Buffer.alloc(65537)), /RESPONSE_LIMIT/u);
  assert.throws(() => new RedisReply("OK").push(Buffer.from("+OK\r\n+OK\r\n")), /INVALID_RESULT/u);
  assert.deepEqual(new RedisReply("bulk").push(Buffer.from("-ERR private detail\r\n")), {
    error: true,
  });
});

const tenant = {
  tenantId: "one",
  namespace: "one",
  username: "reader",
  password: randomBytes(32).toString("hex"),
};
const config = {
  id: "stock",
  host: "127.0.0.1",
  port: 6379,
  servername: "localhost",
  ca: "x".repeat(64),
  capacity: 1,
  rootReserve: 0,
  maxQueuedTasks: 0,
  maxDurationMs: 1000,
  tenants: [tenant],
};
const plan = { id: "by-id", command: "GET", key: "items" } as const;
function context(tenantId = "one") {
  const clock = new ManualClock();
  return {
    ...callContext({
      tenantId,
      clock,
      kind: "root",
      signal: new AbortController().signal,
      deadlineAtMs: 1000,
      requestId: "request",
      operationId: "operation",
    }),
    async acquired() {
      return;
    },
  };
}
void test("Redis requires isolated server registrations, unique IDs and a known tenant", () => {
  for (const field of ["username", "namespace", "tenantId"] as const) {
    const other = {
      ...tenant,
      username: "other",
      namespace: "two",
      tenantId: "two",
      [field]: tenant[field],
    };
    assert.equal(
      redisSourceConfigSchema.safeParse({ ...config, tenants: [tenant, other] }).success,
      false,
    );
  }
  assert.throws(() => new RedisSource(config, [plan, plan]), /DUPLICATE_REDIS_LOOKUP/u);
  const source = new RedisSource(config, [plan, { ...plan, id: "many", command: "HMGET" }]);
  for (const raw of [
    { lookup: "by-id", ids: ["a", "b"] },
    { lookup: "many", ids: ["a", "a"] },
    { lookup: "many", ids: ["a"], tenantId: "two" },
    { lookup: "SET", ids: ["a"] },
    { lookup: "many", ids: [] },
  ]) {
    assert.throws(() => source.start(raw, context()), /INVALID_RESULT/u);
  }
  for (const [raw, reason] of [
    [{ lookup: "SET", ids: ["a"] }, /^UNREGISTERED_LOOKUP$/u],
    [{ lookup: "many", ids: ["a", "a"] }, /^INVALID_LOOKUP_IDS$/u],
    [{ lookup: "many", ids: [] }, /"ids"/u],
  ] as const) {
    assert.throws(
      () => source.start(raw, context()),
      (error: unknown) =>
        error instanceof Error && error.cause instanceof Error && reason.test(error.cause.message),
    );
  }
  assert.throws(
    () => source.start({ lookup: "many", ids: ["a"] }, context("two")),
    /UPSTREAM_ERROR/u,
  );
  assert.equal(source.snapshot().active, 0);
});
void test("Redis pre-dispatch cancellation returns capacity without a remote charge", async () => {
  const source = new RedisSource(config, [plan]);
  const op = source.start({ lookup: plan.id, ids: ["a"] }, context());
  assert.throws(() => source.start({ lookup: plan.id, ids: ["b"] }, context()), /OVERLOADED/u);
  op.cancel(new Error("cancelled"));
  await assert.rejects(op.result, /cancelled/u);
  assert.deepEqual(await op.settled, { state: "settled", unknownRemoteOutcomes: 0 });
  assert.deepEqual(source.snapshot(), { active: 0, debt: 0, businessRequests: 0 });
});
