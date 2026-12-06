import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { referenceRuntimeConfigSchema } from "../src/reference/runtime.ts";
import { providerRuntimeConfigSchema } from "../src/reference-provider/runtime.ts";

const shape = referenceRuntimeConfigSchema.shape;

void test("worker configuration strings are bounded and never empty", () => {
  const pem = "p".repeat(64);
  assert.equal(shape.tls.safeParse({ cert: pem, key: pem }).success, true);
  for (const tls of [
    { cert: "", key: pem },
    { cert: pem, key: "k".repeat(32769) },
  ]) {
    assert.equal(shape.tls.safeParse(tls).success, false);
  }
  assert.equal(shape.listen.safeParse({ host: "", port: 9443 }).success, false);
  assert.equal(shape.listen.safeParse({ host: "h".repeat(254), port: 9443 }).success, false);
  const authority = {
    endpoint: "https://127.0.0.1:1",
    ca: pem,
    servername: "localhost",
    credential: "a".repeat(64),
  };
  assert.equal(shape.authority.safeParse(authority).success, true);
  assert.equal(shape.authority.safeParse({ ...authority, ca: "" }).success, false);
  const oidc = {
    issuer: "https://identity.pqe.test",
    audience: "pqe-reference",
    jwks: { keys: [{ kty: "EC", crv: "P-256", x: "x", y: "y", kid: "k1", alg: "ES256" }] },
  };
  assert.equal(shape.oidc.safeParse(oidc).success, true);
  assert.equal(shape.oidc.safeParse({ ...oidc, audience: "" }).success, false);
  assert.equal(shape.oidc.safeParse({ ...oidc, audience: "a".repeat(257) }).success, false);
  const secret = "s".repeat(43);
  const cursor = { active: "k1", keys: [{ kid: "k1", secret }], ttlMs: 60000 };
  assert.equal(shape.cursor.safeParse(cursor).success, true);
  assert.equal(shape.cursor.safeParse({ ...cursor, active: "" }).success, false);
  assert.equal(
    shape.cursor.safeParse({ ...cursor, keys: [{ kid: "k".repeat(33), secret }] }).success,
    false,
  );
});

void test("the reference cursor policy allows two keys and a 15-minute lifetime at most", () => {
  const shape = referenceRuntimeConfigSchema.shape.cursor;
  const secret = "s".repeat(43);
  const key = (kid: string) => ({ kid, secret });
  const cursor = { active: "k1", keys: [key("k1"), key("k0")], ttlMs: 900000 };
  assert.equal(shape.safeParse(cursor).success, true);
  assert.equal(shape.safeParse({ ...cursor, ttlMs: 900001 }).success, false);
  assert.equal(
    shape.safeParse({ ...cursor, keys: [key("k1"), key("k0"), key("k2")] }).success,
    false,
  );
});

void test("the reference worker accepts only a remotely settled delivery source", () => {
  const common = {
    id: "delivery",
    generation: randomUUID(),
    endpoint: "https://127.0.0.1:1",
    ca: "c".repeat(64),
    token: "t".repeat(32),
    capacity: 6,
    rootReserve: 2,
    maxQueuedTasks: 32,
    maxDurationMs: 1500,
    maxBodyBytes: 65536,
  };
  assert.equal(shape.delivery.safeParse({ ...common, capacityScope: "local_io" }).success, false);
  assert.equal(
    shape.delivery.safeParse({
      ...common,
      capacityScope: "local_and_remote",
      providerId: randomUUID(),
      conformanceDigest: "d".repeat(64),
      remoteDurationMs: 1000,
      guardMs: 100,
    }).success,
    true,
  );
});

void test("a quiescent runtime receipt has no defined proof and is rejected at the port", () => {
  const receipt = {
    generation: randomUUID(),
    runtimeId: "runtime-1",
    containerId: "c".repeat(64),
    artifactHash: "a".repeat(64),
    action: "fenced",
    proof: "proof",
  };
  const recovery = providerRuntimeConfigSchema.shape.recoveryProof;
  assert.equal(recovery.safeParse(receipt).success, true);
  assert.equal(recovery.safeParse({ ...receipt, action: "quiescent" }).success, false);
});
