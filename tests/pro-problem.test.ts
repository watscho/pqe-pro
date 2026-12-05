import assert from "node:assert/strict";
import test from "node:test";
import { QueryRejection } from "../src/execution/application/query-rejection.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import { AdmissionError } from "../src/execution/application/admission.ts";
import { publicProblem, accepts } from "../src/execution/presentation/node/problem.ts";

void test("public failures distinguish authorization, overload and defects without serializing private errors", () => {
  assert.deepEqual(publicProblem(new QueryRejection("FORBIDDEN"), "request-1"), {
    type: "about:blank",
    title: "Forbidden",
    status: 403,
    code: "FORBIDDEN",
    requestId: "request-1",
  });
  assert.equal(publicProblem(new TaskFailure("AUTHENTICATION_FAILED"), "request-2").status, 401);
  assert.equal(publicProblem(new AdmissionError("OVERLOADED"), "request-3").status, 503);
  assert.equal(
    publicProblem(new AdmissionError("OVERLOADED"), "request-3").title,
    "Service Unavailable",
  );
  assert.equal(publicProblem(new TaskFailure("ROOT_TIMEOUT"), "request-4").status, 504);
  const privateError = new Error("FORBIDDEN: private-destination credential SQL tenant-42");
  const defect = publicProblem(privateError, "request-5");
  assert.equal(defect.status, 500);
  assert.equal(defect.code, "INTERNAL_ERROR");
  assert.equal(JSON.stringify(defect).includes("private-destination"), false);
  assert.equal(JSON.stringify(defect).includes("tenant-42"), false);
});

void test("Accept negotiation honors exact exclusions ahead of wildcard quality", () => {
  assert.equal(accepts(undefined, "application/json"), true);
  assert.equal(accepts("application/json", "application/json"), true);
  assert.equal(accepts("application/json ; q=1", "application/json"), true);
  assert.equal(accepts("text/html, application/*;q=0.5", "application/x-ndjson"), true);
  assert.equal(accepts("application/json;q=0, */*;q=1", "application/json"), false);
  assert.equal(accepts("application/*;q=0, */*;q=1", "application/x-ndjson"), false);
  assert.equal(accepts("application/json;q=1.5", "application/json"), false);
  assert.equal(accepts("application/json;q=0;q=1", "application/json"), false);
  assert.equal(accepts("application/json", "application/x-ndjson"), false);
  assert.equal(
    accepts(Array.from({ length: 17 }, () => "*/*").join(","), "application/json"),
    false,
  );
});
