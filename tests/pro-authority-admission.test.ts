import assert from "node:assert/strict";
import test from "node:test";
import { channel } from "node:diagnostics_channel";
import { AuthorityClient } from "../src/execution/infrastructure/coordination/client.ts";
import { AdmissionError } from "../src/execution/application/admission.ts";
import { AuthorityError } from "../src/execution/application/authority-error.ts";
import type { Clock } from "../src/execution/application/ports.ts";

function client(clock: Clock) {
  return new AuthorityClient({
    endpoint: "https://127.0.0.1:1",
    ca: "unused because no HTTPS request may be created",
    credential: "a".repeat(64),
    binding: {
      generation: "11111111-1111-4111-8111-111111111111",
      runtimeId: "owned-test-runtime",
      containerId: "b".repeat(64),
      artifactHash: "c".repeat(64),
      bootId: "22222222-2222-4222-8222-222222222222",
    },
    clock,
  });
}

void test("authority admission expiry is definitively not started before any HTTPS request exists", async () => {
  let reads = 0;
  let createdRequests = 0;
  const authority = client({
    now: () => (reads++ === 0 ? 0 : 1000),
    schedule: () => {
      throw new Error("EXPIRED_ADMISSION_MUST_NOT_CREATE_A_TIMER");
    },
  });
  const requests = channel("http.client.request.created");
  const observe = () => {
    createdRequests++;
  };
  requests.subscribe(observe);
  try {
    await assert.rejects(
      authority.verify(),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "OVERLOADED" &&
        error.diagnostic === undefined &&
        error.cause instanceof AdmissionError &&
        error.cause.code === "DEADLINE_EXCEEDED",
    );
    assert.equal(createdRequests, 0);
    assert.equal(authority.healthy(), false);
    assert.doesNotThrow(() => authority.close(), "No uncertain RPC ownership was created");
  } finally {
    requests.unsubscribe(observe);
    authority.close();
  }
});

void test("a drained authority admission rejects without lookup or uncertain RPC ownership", async () => {
  let createdRequests = 0;
  const authority = client({
    now: () => 0,
    schedule: () => {
      throw new Error("DRAINED_ADMISSION_MUST_NOT_CREATE_A_TIMER");
    },
  });
  authority.close();
  const requests = channel("http.client.request.created");
  const observe = () => {
    createdRequests++;
  };
  requests.subscribe(observe);
  try {
    await assert.rejects(
      authority.verify(),
      (error: unknown) =>
        error instanceof AuthorityError &&
        error.disposition === "not_started" &&
        error.code === "CONTROL_UNAVAILABLE" &&
        error.diagnostic === undefined &&
        error.cause instanceof AdmissionError &&
        error.cause.code === "DRAINING",
    );
    assert.equal(createdRequests, 0);
    assert.doesNotThrow(() => authority.close());
  } finally {
    requests.unsubscribe(observe);
    authority.close();
  }
});
