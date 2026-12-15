import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Client } from "pg";
import { z } from "zod";
import { startHttpProvider } from "@pqe-pro/provider-http";
import { HttpSource } from "@pqe-pro/source-http";
import { systemClock } from "@pqe-pro/node";
import { callContext, deferred } from "../../src/execution/application/task-boundary.ts";
import { PublicRuntimeReceiptVerifier } from "../../src/execution/infrastructure/coordination/runtime-receipt.ts";
import { PostgresProviderStore } from "../../src/provider/infrastructure/postgres-store.ts";
import { ProviderStoreError } from "../../src/provider/application/store-error.ts";
import { connectionConfig, guardProfile } from "./profiles.mjs";

const hex = () => randomBytes(32).toString("hex");

async function providerConfig() {
  const profile = await guardProfile("control");
  const load = (file: string) => readFile(join(profile.directory, file), "utf8");
  const role = z
    .strictObject({
      serverId: z.literal(profile.id),
      role: z.literal("pqe_provider_writer_1"),
      password: z.string(),
    })
    .parse(JSON.parse(await load("pqe_provider_writer_1.json")));
  const admin = new Client(await connectionConfig("control", "pqe_pro_owner"));
  await admin.connect();
  const providerId = await (async () => {
    try {
      return z
        .uuid()
        .parse(
          (
            await admin.query<{ id: string }>(
              "SELECT provider_id::text AS id FROM pqe_control.provider_identity WHERE singleton",
            )
          ).rows[0]?.id,
        );
    } finally {
      await admin.end();
    }
  })();
  const host = "127.0.0.1";
  const port = 19446;
  const ca = await load("ca.crt");
  const token = hex();
  const digest = hex();
  const artifactHash = hex();
  return {
    store: {
      host,
      port: profile.port,
      database: profile.database,
      user: role.role,
      password: role.password,
      ca,
      servername: "localhost",
      serverId: profile.id,
      providerId,
      owner: {
        generation: randomUUID(),
        runtimeId: "sdk-component",
        containerId: hex(),
        artifactHash,
      },
    },
    receiptVerification: {
      publicKey: generateKeyPairSync("ed25519")
        .publicKey.export({ format: "pem", type: "spki" })
        .toString(),
      artifacts: [{ hash: artifactHash, image: "sha256:" + hex() }],
    },
    tls: { cert: await load("server.crt"), key: await load("server.key") },
    credential: token,
    listen: { host, port },
    conformanceDigest: digest,
  };
}

function rolledBack(reason: string) {
  return (error: unknown) =>
    error instanceof ProviderStoreError &&
    error.disposition === "not_started" &&
    error.cause instanceof Error &&
    error.cause.message === reason;
}

void test("provider refusals preserve the active owner and the original operation until settlement", async (t) => {
  const config = await providerConfig();
  const verifier = new PublicRuntimeReceiptVerifier(
    config.receiptVerification.publicKey,
    new Map(config.receiptVerification.artifacts.map(({ hash, image }) => [hash, image])),
  );
  const store = new PostgresProviderStore(config.store, verifier);
  const invalidReceipt = { ...store.owner, action: "fenced" as const, proof: "invalid" };
  const generation = randomUUID();
  const operationId = hex();
  try {
    await store.verify();
    await assert.rejects(store.claim(invalidReceipt), { message: "UNTRUSTED_PROVIDER_FENCE" });
    assert.equal(store.ready, false);
    await store.claim();
    await assert.rejects(store.reconcile(invalidReceipt), { message: "UNTRUSTED_PROVIDER_FENCE" });
    const admission = await store.begin(operationId, generation, hex(), false);
    assert.equal(admission.fresh, true);
    assert.equal(admission.status.state, "running");
    // Only defer pool disposal on the first close. The real transaction must reject and roll back.
    // No business work is dispatched, so this owner can still settle the original intent below.
    const disconnect = t.mock.method(store, "disconnect", async () => undefined, { times: 1 });
    try {
      await assert.rejects(
        store.cancel(operationId, randomUUID()),
        rolledBack("FOREIGN_PROVIDER_GENERATION"),
      );
      await assert.rejects(store.finish(operationId, "ready", "x".repeat(65535)), {
        message: "PROVIDER_VALUE_LIMIT",
      });
      await assert.rejects(store.close(), rolledBack("PROVIDER_OPERATIONS_REMAIN_CHARGED"));
      assert.equal(disconnect.mock.callCount(), 1);
      assert.deepEqual(await store.status(operationId), admission.status);
    } finally {
      disconnect.mock.restore();
      const final = await store.finish(operationId, "ready", "original");
      assert.equal(final.state, "settled");
      assert.equal(final.outcome, "ready");
      assert.equal(final.value, "original");
    }
  } finally {
    await store.close();
  }
  assert.equal(store.ready, false);
});

void test("the public provider and HttpSource agree on verified TLS, durable results and cancellation", async () => {
  const config = await providerConfig();
  const {
    listen: { host, port },
    store: { ca, providerId },
    credential: token,
    conformanceDigest: digest,
  } = config;
  const entered = deferred<undefined>();
  const stopped = deferred<undefined>();
  const release = deferred<undefined>();
  const provider = await startHttpProvider(config, {
    scope: "runtime_owned",
    input: z.strictObject({ id: z.string() }),
    output: z.strictObject({ id: z.string().max(4) }),
    async execute(input, { signal }) {
      if (input.id === "hold") {
        entered.resolve(undefined);
        const observe = () => stopped.resolve(undefined);
        signal.addEventListener("abort", observe, { once: true });
        try {
          await release.promise;
        } finally {
          signal.removeEventListener("abort", observe);
        }
      }
      return input;
    },
  });
  const sourceConfig = {
    id: "sdk",
    generation: randomUUID(),
    endpoint: `https://${host}:${port}`,
    ca,
    servername: "localhost",
    token,
    capacity: 2,
    rootReserve: 0,
    maxQueuedTasks: 2,
    maxDurationMs: 1500,
    maxBodyBytes: 65536,
    capacityScope: "local_and_remote" as const,
    providerId,
    conformanceDigest: digest,
    remoteDurationMs: 1000,
    guardMs: 100,
  };
  const source = new HttpSource(sourceConfig, systemClock);
  const start = (input: unknown, operationId = randomUUID()) =>
    source.start(input, {
      ...callContext({
        operationId,
        requestId: operationId,
        tenantId: "test",
        kind: "group",
        clock: systemClock,
        deadlineAtMs: systemClock.now() + 1500,
        signal: new AbortController().signal,
      }),
      async acquired() {
        return;
      },
    });
  try {
    for (const mismatch of [
      { providerId: randomUUID() },
      { conformanceDigest: hex() },
      { remoteDurationMs: sourceConfig.remoteDurationMs - 1 },
    ]) {
      const incompatible = new HttpSource({ ...sourceConfig, ...mismatch }, systemClock);
      try {
        await assert.rejects(incompatible.verify(), { message: "REMOTE_CONTRACT_MISMATCH" });
        assert.equal(incompatible.healthy(), false);
        assert.equal(incompatible.snapshot().businessRequests, 0);
      } finally {
        incompatible.close();
      }
    }
    assert.equal(provider.snapshot().businessCalls, 0);
    await source.verify();
    const id = randomUUID();
    for (let index = 0; index < 2; index++) {
      const operation = start({ id: "one" }, id);
      assert.deepEqual(await operation.result, { id: "one" });
      assert.equal((await operation.settled).state, "settled");
    }
    assert.equal(provider.snapshot().businessCalls, 1);
    for (const input of [{ id: 3 }, { id: "too-long" }]) {
      const operation = start(input);
      await assert.rejects(operation.result);
      assert.equal((await operation.settled).unknownRemoteOutcomes, 0);
    }
    const pending = start({ id: "hold" });
    const rejected = assert.rejects(pending.result);
    await Promise.race([entered.promise, pending.result]);
    pending.cancel(new Error("explicit cancellation"));
    await Promise.race([stopped.promise, pending.result]);
    assert.equal(provider.snapshot().active, 1);
    assert.equal(source.snapshot().active, 1);
    release.resolve(undefined);
    await rejected;
    assert.equal((await pending.settled).state, "settled");
    assert.equal(provider.snapshot().active, 0);
    assert.equal(provider.snapshot().debt, 0);
    assert.equal(source.snapshot().debt, 0);
  } finally {
    release.resolve(undefined);
    const closing = provider.close();
    assert.equal(provider.close(), closing);
    await closing;
    source.close();
  }
  assert.equal(provider.ready, false);
});
