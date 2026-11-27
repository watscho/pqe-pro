import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthorityError,
  authorityCommandDiagnosticSchema,
  authorityErrorCodeSchema,
} from "../src/execution/application/authority-error.ts";

function diagnostic() {
  return {
    rpcOutcome: "timeout",
    rpcElapsedMs: 200.25,
    lookupOutcome: "missing",
    lookupElapsedMs: 249.75,
  };
}

void test("authority command diagnostics copy and freeze only the validated flat facts while preserving cause", () => {
  const original = diagnostic();
  const expected = structuredClone(original);
  const cause = new Error("private-token-and-upstream-body");
  const error = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", {
    cause,
    diagnostic: original,
  });

  assert.equal(error.message, "CONTROL_UNAVAILABLE");
  assert.equal(error.code, "CONTROL_UNAVAILABLE");
  assert.equal(error.disposition, "uncertain");
  assert.equal(error.cause, cause);
  assert.ok(error.diagnostic);
  assert.deepEqual(error.diagnostic, expected);
  assert.notEqual(error.diagnostic, original);
  assert.equal(Object.isFrozen(error.diagnostic), true);

  original.rpcOutcome = "server";
  original.rpcElapsedMs = 0;
  assert.deepEqual(error.diagnostic, expected);
  assert.equal(Reflect.set(error.diagnostic, "lookupOutcome", "server"), false);
  assert.equal(Reflect.deleteProperty(error.diagnostic, "rpcOutcome"), false);
  assert.deepEqual(error.diagnostic, expected);
  assert.doesNotMatch(JSON.stringify(error), /private|token|upstream-body/u);
});

for (const code of [
  "OVERLOADED",
  "GENERATION_FENCED",
  "STALE_AUTHORITY_EPOCH",
  "CONTROL_REJECTED",
  "CONTROL_UNAVAILABLE",
] as const) {
  void test(`authority diagnostic addition preserves the existing three-argument ${code} error`, () => {
    const cause = new Error("owned-original-cause");
    const error = new AuthorityError("not_started", code, { cause });

    assert.equal(authorityErrorCodeSchema.parse(code), code);
    assert.equal(error.message, code);
    assert.equal(error.code, code);
    assert.equal(error.disposition, "not_started");
    assert.equal(error.cause, cause);
    assert.equal(error.diagnostic, undefined);
  });
}

for (const [name, value] of [
  ["negative RPC elapsed", { ...diagnostic(), rpcElapsedMs: -1 }],
  ["negative lookup elapsed", { ...diagnostic(), lookupElapsedMs: -1 }],
  ["RPC elapsed overflow", { ...diagnostic(), rpcElapsedMs: 86400000.1 }],
  ["lookup elapsed overflow", { ...diagnostic(), lookupElapsedMs: 86400000.1 }],
  ["NaN RPC elapsed", { ...diagnostic(), rpcElapsedMs: Number.NaN }],
  ["infinite lookup elapsed", { ...diagnostic(), lookupElapsedMs: Number.POSITIVE_INFINITY }],
  ["coerced RPC elapsed", { ...diagnostic(), rpcElapsedMs: "200" }],
  ["unknown RPC outcome", { ...diagnostic(), rpcOutcome: "private-error-message" }],
  ["unknown lookup outcome", { ...diagnostic(), lookupOutcome: "uncertain_reply" }],
  ["secret field", { ...diagnostic(), destinationToken: "private-destination-token" }],
  ["missing field", { rpcOutcome: "timeout", rpcElapsedMs: 200, lookupOutcome: "missing" }],
  ["nested data", { ...diagnostic(), lookupOutcome: { message: "private-response-body" } }],
] as const) {
  void test(`authority diagnostics reject ${name} without replacing the original error`, () => {
    const cause = new Error("owned-original-cause");
    const error = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", {
      cause,
      diagnostic: value,
    });

    assert.equal(authorityCommandDiagnosticSchema.safeParse(value).success, false);
    assert.equal(error.diagnostic, undefined);
    assert.equal(error.cause, cause);
    assert.equal(error.disposition, "uncertain");
    assert.equal(error.message, "CONTROL_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(error), /private|destination|response-body/u);
  });
}

void test("authority diagnostic elapsed bounds include zero and one day without coercion", () => {
  const value = { ...diagnostic(), rpcElapsedMs: 0, lookupElapsedMs: 86400000 };
  const error = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { diagnostic: value });

  assert.deepEqual(authorityCommandDiagnosticSchema.parse(value), value);
  assert.deepEqual(error.diagnostic, value);
  assert.equal(Object.isFrozen(error.diagnostic), true);
  assert.equal(authorityErrorCodeSchema.safeParse("private-error-message").success, false);
});

void test("authority diagnostic option accessors are never invoked", () => {
  let reads = 0;
  const cause = new Error("owned-original-cause");
  const options = Object.defineProperty({ cause }, "diagnostic", {
    enumerable: true,
    get() {
      reads += 1;
      throw new Error("private-getter-body");
    },
  });
  const error = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", options);

  assert.equal(reads, 0);
  assert.equal(error.diagnostic, undefined);
  assert.equal(error.cause, cause);
});

for (const field of ["rpcOutcome", "rpcElapsedMs", "lookupOutcome", "lookupElapsedMs"] as const) {
  void test(`authority diagnostic ${field} accessor cannot run or claim a diagnostic`, () => {
    let reads = 0;
    const value = Object.defineProperty(diagnostic(), field, {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error("private-field-body");
      },
    });
    const error = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { diagnostic: value });

    assert.equal(reads, 0);
    assert.equal(error.diagnostic, undefined);
  });
}

void test("authority diagnostics ignore symbol fields, inherited facts and throwing reflection safely", () => {
  const symbol = { ...diagnostic(), [Symbol("private-field")]: "private-value" };
  const inherited: unknown = Object.create(diagnostic());
  const reflected = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("private-reflection-failure");
      },
    },
  );
  const cause = new Error("owned-original-cause");

  for (const value of [symbol, inherited, reflected, null, []]) {
    const error = new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", {
      cause,
      diagnostic: value,
    });

    assert.equal(error.diagnostic, undefined);
    assert.equal(error.cause, cause);
    assert.equal(error.code, "CONTROL_UNAVAILABLE");
  }
});
