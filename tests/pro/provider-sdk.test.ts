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
import { connectionConfig, guardProfile } from "./profiles.mjs";

void test("the public provider and HttpSource agree on verified TLS, durable results and cancellation", async () => {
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
  const hex = () => randomBytes(32).toString("hex");
  const token = hex();
  const digest = hex();
  const artifactHash = hex();
  const entered = deferred<undefined>();
  const stopped = deferred<undefined>();
  const release = deferred<undefined>();
  const provider = await startHttpProvider(
    {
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
    },
    {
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
    },
  );
  const source = new HttpSource(
    {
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
      capacityScope: "local_and_remote",
      providerId,
      conformanceDigest: digest,
      remoteDurationMs: 1000,
      guardMs: 100,
    },
    systemClock,
  );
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
