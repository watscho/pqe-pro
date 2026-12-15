import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { z } from "zod";
import {
  httpProviderConfigSchema,
  providerLedgerDigest,
  providerLedgerInstallSql,
} from "../src/exports/provider.ts";
import { providerBusiness } from "../src/provider/sdk.ts";
import { deferred } from "./helpers.ts";

void test("the SDK validates input before work and the complete result before publication", async () => {
  const context = { signal: new AbortController().signal, deadlineAtMs: performance.now() + 1000 };
  let calls = 0;
  const business = providerBusiness({
    scope: "runtime_owned",
    input: z.strictObject({ id: z.string() }),
    output: z.strictObject({ id: z.string().max(3) }),
    async execute(input, received) {
      calls++;
      assert.equal(received, context);
      return input;
    },
  });
  await assert.rejects(business.execute({ id: "a", extra: true }, context));
  assert.equal(calls, 0);
  await assert.rejects(business.execute({ id: "long" }, context));
  assert.deepEqual(await business.execute({ id: "ok" }, context), { id: "ok" });
  assert.equal(calls, 2);
});

void test("cancellation cannot settle the handler promise before its owned work stops", async () => {
  const abort = new AbortController();
  const hold = deferred<string>();
  const business = providerBusiness({
    scope: "runtime_owned",
    input: z.string(),
    output: z.string(),
    execute: () => hold.promise,
  });
  let ended = false;
  const running = business
    .execute("work", {
      signal: abort.signal,
      deadlineAtMs: performance.now() + 1000,
    })
    .finally(() => {
      ended = true;
    });
  const rejected = assert.rejects(running, { name: "AbortError" });
  abort.abort();
  await Promise.resolve();
  assert.equal(ended, false);
  hold.resolve("discard");
  await rejected;
});

void test("provider configuration excludes reference delivery options and quiescent recovery", () => {
  assert.equal(httpProviderConfigSchema.keyof().safeParse("destinations").success, false);
  assert.equal(
    httpProviderConfigSchema.shape.recoveryProof.safeParse({ action: "quiescent" }).success,
    false,
  );
  assert.equal(
    httpProviderConfigSchema.shape.conformanceDigest.safeParse("invalid").success,
    false,
  );
});

void test("provider DDL follows the installed PostgreSQL fixture chain with no role changes", async () => {
  const scripts = await Promise.all(
    ["control-schema", "control-v3", "provider-v4"].map((name) =>
      readFile(`tests/pro/${name}.sql`, "utf8"),
    ),
  );
  const statements = scripts
    .join("\n")
    .split("\n")
    .filter(
      (line) =>
        line.includes("provider_") &&
        !line.startsWith("ALTER ROLE") &&
        !line.startsWith("GRANT pqe_provider_writer TO"),
    );
  assert.equal(providerLedgerInstallSql, statements.join("\n"));
  assert.equal(
    providerLedgerDigest,
    createHash("sha256").update(providerLedgerInstallSql).digest("hex"),
  );
});
