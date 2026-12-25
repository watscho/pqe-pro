import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { z } from "zod";
import { OidcIdentityPort } from "../src/execution/infrastructure/identity/oidc.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import { signedCursor } from "../src/reference/infrastructure/signed-cursor.ts";
import { ManualClock } from "./helpers.ts";
const issuer = "https://identity.pqe.local";
const audience = "pqe-reference";
void test("OIDC validates issuer, audience, algorithm, expiry, age, kid and query-specific host context", async () => {
  const clock = new ManualClock();
  const now = Date.now();
  const key = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(key.publicKey)), alg: "RS256", use: "sig", kid: "current" };
  const port = new OidcIdentityPort({
    issuer,
    audience,
    algorithms: ["RS256"],
    jwks: { keys: [jwk] },
    projections: new Map([
      [
        "work-items.list.v1",
        {
          claim: "workspace",
          schema: z.strictObject({ workspaceRole: z.enum(["editor", "viewer"]) }),
        },
      ],
    ]),
    clockToleranceSeconds: 0,
    maxTokenAgeSeconds: 300,
    now: () => now,
  });
  const context = callContext({
    requestId: "oidc",
    operationId: "oidc",
    tenantId: "preparation",
    kind: "identity",
    deadlineAtMs: 200,
    signal: new AbortController().signal,
    clock,
  });
  const defaults = {
    sub: "principal-1",
    tenant_id: "tenant-1",
    scope_version: "v1",
    workspace: { workspaceRole: "editor" },
    iss: issuer,
    aud: audience,
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + 120,
  };
  const token = async (overrides: Record<string, unknown> = {}, kid = "current") =>
    `Bearer ${await new SignJWT({ ...defaults, ...overrides }).setProtectedHeader({ alg: "RS256", typ: "JWT", kid }).sign(key.privateKey)}`;
  const identity = await port.resolve(context, await token(), "work-items.list.v1");
  assert.equal(identity.tenantId, "tenant-1");
  assert.deepEqual(identity.context, { workspaceRole: "editor" });
  assert.ok(Object.isFrozen(identity.context));
  for (const overrides of [
    { iss: "https://foreign.invalid" },
    { aud: "foreign" },
    { exp: Math.floor(now / 1000) - 1 },
    { iat: Math.floor(now / 1000) - 301 },
    { workspace: { workspaceRole: "editor", secret: "forbidden" } },
    { tenant_id: "" },
  ]) {
    await assert.rejects(
      port.resolve(context, await token(overrides), "work-items.list.v1"),
      /AUTHENTICATION_FAILED/u,
    );
  }
  await assert.rejects(
    port.resolve(context, await token({}, "foreign"), "work-items.list.v1"),
    /AUTHENTICATION_FAILED/u,
  );
  const hs = await new SignJWT(defaults)
    .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: "current" })
    .sign(randomBytes(32));
  await assert.rejects(
    port.resolve(context, `Bearer ${hs}`, "work-items.list.v1"),
    /AUTHENTICATION_FAILED/u,
  );
  await assert.rejects(
    port.resolve(context, await token(), "foreign-query"),
    /AUTHENTICATION_FAILED/u,
  );
});
void test("OIDC key rotation accepts only the explicitly trusted bounded keyring", async () => {
  const now = Date.now();
  const clock = new ManualClock();
  const old = await generateKeyPair("ES256");
  const current = await generateKeyPair("ES256");
  const keys = [
    { ...(await exportJWK(old.publicKey)), kid: "old", alg: "ES256" },
    { ...(await exportJWK(current.publicKey)), kid: "new", alg: "ES256" },
  ];
  const options = {
    issuer,
    audience,
    algorithms: ["ES256"] as const,
    jwks: { keys },
    projections: new Map([["query", { claim: "host", schema: z.null() }]]),
    clockToleranceSeconds: 0,
    maxTokenAgeSeconds: 300,
    now: () => now,
  };
  const port = new OidcIdentityPort(options);
  const retired = new OidcIdentityPort({ ...options, jwks: { keys: keys.slice(1) } });
  const first = keys[0];
  assert.ok(first);
  for (const invalid of [
    [],
    [first, first],
    [{ ...first, kid: "invalid kid" }],
    [{ ...first, d: "private" }],
    [{ kty: "oct", kid: "shared", k: "symmetric" }],
    Array.from({ length: 5 }, (_, index) => ({ ...first, kid: String(index) })),
  ]) {
    assert.throws(() => new OidcIdentityPort({ ...options, jwks: { keys: invalid } }), {
      message: "INVALID_PUBLIC_JWKS",
    });
  }
  const context = callContext({
    requestId: "rotation",
    operationId: "rotation",
    tenantId: "preparation",
    kind: "identity",
    deadlineAtMs: 200,
    signal: new AbortController().signal,
    clock,
  });
  const token = `Bearer ${await new SignJWT({
    tenant_id: "tenant-1",
    scope_version: "v1",
    host: null,
  })
    .setSubject("actor")
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor(now / 1000) + 60)
    .setProtectedHeader({ alg: "ES256", typ: "JWT", kid: "old" })
    .sign(old.privateKey)}`;
  assert.equal((await port.resolve(context, token, "query")).principalId, "actor");
  await assert.rejects(retired.resolve(context, token, "query"), /AUTHENTICATION_FAILED/u);
});
void test("signed keyset cursors bind tenant, scope and filters, preserve exact keys and support rotation", () => {
  let now = 1000;
  const oldKey = randomBytes(32);
  const nextKey = randomBytes(32);
  const schema = z.strictObject({ id: z.string(), key: z.string().regex(/^[0-9]+$/u) });
  const old = signedCursor(schema, {
    active: "old",
    keys: new Map([["old", oldKey]]),
    ttlMs: 1000,
    now: () => now,
  });
  const rotated = signedCursor(schema, {
    active: "new",
    keys: new Map([
      ["old", oldKey],
      ["new", nextKey],
    ]),
    ttlMs: 1000,
    now: () => now,
  });
  const payload = { id: "work:not-a-uuid", key: "9223372036854775807" };
  const token = old.seal(payload, "tenant-a:scope-v1:newest");
  assert.deepEqual(rotated.open(token, "tenant-a:scope-v1:newest"), payload);
  assert.throws(() => rotated.open(token, "tenant-b:scope-v1:newest"), /INVALID_CURSOR/u);
  assert.throws(
    () => rotated.open(token.slice(0, -8) + "abcdefgh", "tenant-a:scope-v1:newest"),
    /INVALID_CURSOR/u,
  );
  const retired = signedCursor(schema, {
    active: "new",
    keys: new Map([["new", nextKey]]),
    ttlMs: 1000,
    now: () => now,
  });
  assert.throws(() => retired.open(token, "tenant-a:scope-v1:newest"), /INVALID_CURSOR/u);
  now = 2000;
  assert.throws(() => rotated.open(token, "tenant-a:scope-v1:newest"), /INVALID_CURSOR/u);
});
void test("cursor signatures are verified against the keyring before the body is parsed", () => {
  const key = randomBytes(32);
  const schema = z.strictObject({ id: z.string() });
  const codec = signedCursor(schema, {
    active: "a",
    keys: new Map([["a", key]]),
    ttlMs: 1000,
    now: () => 1000,
  });
  const encode = (value: string) => Buffer.from(value).toString("base64url");
  const sign = (body: string, secret: Uint8Array) =>
    `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
  const binding = "tenant-a:scope-v1:newest";
  const bindingHash = createHash("sha256").update(binding).digest("hex");
  const envelope = (kid: string) =>
    encode(JSON.stringify({ version: 1, kid, expiresAt: 2000, bindingHash, payload: { id: "x" } }));

  // Unsigned garbage never reaches the JSON parser: the codec answers INVALID_CURSOR, not a parse error.
  const deep = encode("[".repeat(64));
  assert.throws(() => codec.open(sign(deep, randomBytes(32)), binding), /^Error: INVALID_CURSOR$/u);
  assert.throws(
    () => codec.open(sign(encode("{"), randomBytes(32)), binding),
    /^Error: INVALID_CURSOR$/u,
  );
  // A body signed with a keyring key that is not JSON, not an envelope or not the payload schema is
  // still INVALID_CURSOR from inside the codec.
  assert.throws(() => codec.open(sign(encode("{"), key), binding), /^Error: INVALID_CURSOR$/u);
  assert.throws(() => codec.open(sign(deep, key), binding), /^Error: INVALID_CURSOR$/u);
  assert.throws(() => codec.open(sign(encode("{}"), key), binding), /^Error: INVALID_CURSOR$/u);
  const wrongPayload = encode(
    JSON.stringify({ version: 1, kid: "a", expiresAt: 2000, bindingHash, payload: { id: 1 } }),
  );
  assert.throws(() => codec.open(sign(wrongPayload, key), binding), /^Error: INVALID_CURSOR$/u);
  // The envelope must name the key that actually verified it.
  assert.throws(() => codec.open(sign(envelope("b"), key), binding), /^Error: INVALID_CURSOR$/u);
  assert.deepEqual(codec.open(sign(envelope("a"), key), binding), { id: "x" });
});
