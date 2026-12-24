import assert from "node:assert/strict";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { readRequestBody } from "../src/execution/presentation/node/node-exchange.ts";
import { publicProblem } from "../src/execution/presentation/node/problem.ts";
import { ManualClock } from "./helpers.ts";

function request(body: string): IncomingMessage {
  const message = new IncomingMessage(new Socket());
  message.headers = { "content-type": "application/json" };
  message.push(Buffer.from(body, "utf8"));
  message.push(null);
  return message;
}

function context() {
  return callContext({
    requestId: "body-request",
    operationId: "body-operation",
    tenantId: "preparation",
    kind: "identity",
    signal: new AbortController().signal,
    deadlineAtMs: 200,
    clock: new ManualClock(),
  });
}

/** The envelope object is depth 0 and its input depth 1. */
function envelope(input: unknown): string {
  return JSON.stringify({ protocolVersion: 1, query: "q", input, defer: [] });
}

/** `wrappers` nested arrays around null: inside the envelope, null sits at depth wrappers + 1. */
function nested(wrappers: number): unknown {
  let value: unknown = null;
  for (let wrapper = 0; wrapper < wrappers; wrapper++) {
    value = [value];
  }
  return value;
}

async function expectInvalidRequest(body: string) {
  assert.ok(Buffer.byteLength(body) <= 16384);
  await assert.rejects(readRequestBody(request(body), context()), (error: unknown) => {
    assert.ok(error instanceof TaskFailure);
    assert.equal(error.code, "INVALID_REQUEST");
    const problem = publicProblem(error, "body-request");
    assert.equal(problem.status, 400);
    assert.equal(problem.code, "INVALID_REQUEST");
    return true;
  });
}

void test("a request body at JSON depth eight is accepted", async () => {
  const value = await readRequestBody(request(envelope(nested(7))), context());
  assert.deepEqual(value, { protocolVersion: 1, query: "q", input: nested(7), defer: [] });
});

void test("a request body at JSON depth nine is INVALID_REQUEST", async () => {
  await expectInvalidRequest(envelope(nested(8)));
});

void test("a request body above 4096 nodes but under 16 KiB is INVALID_REQUEST", async () => {
  const wide = Array.from({ length: 50 }, () =>
    Array.from({ length: 2 }, () => Array.from({ length: 50 }, () => 0)),
  );
  await expectInvalidRequest(envelope(wide));
});
