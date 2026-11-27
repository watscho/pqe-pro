import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { QueryServer } from "../../src/execution/presentation/node/query-server.ts";
import { GenericQueryEngine } from "../../src/execution/application/generic-engine.ts";
import {
  QueryRegistry,
  defineContract,
  defineQuery,
} from "../../src/execution/application/query-definition.ts";
import type {
  SourceAdapter,
  OperationAuthority,
} from "../../src/execution/application/generic-contracts.ts";
import { QueryRejection } from "../../src/execution/application/query-rejection.ts";
import { referencePolicy } from "../../src/execution/domain/query-model.ts";
import { ndjsonEncoder } from "../../src/execution/presentation/protocol/ndjson.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { guardProfile } from "./profiles.mjs";
import { rawHttps } from "./http-client.ts";

void test("Node metrics summary authenticates before snapshot construction and rejects more than 64 KiB before publication", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const contract = defineContract({
    id: "metrics.host.v1",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: {},
  });
  const query = defineQuery({
    contract,
    policy: referencePolicy,
    identityContext: z.strictObject({}),
    authorizationOutput: z.strictObject({}),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize() {
      assert.fail("Metrics must not perform query authorization");
    },
    pageSize: () => 1,
    root: {
      source: "unused",
      timeoutMs: 100,
      maxBusinessCalls: 1,
      async load() {
        assert.fail("Metrics must not load business data");
      },
    },
    groups: {},
  });
  const source: SourceAdapter = {
    id: "unused",
    kind: "http",
    capacityScope: "local_io",
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start() {
      assert.fail("This Node transport fixture opens no source operation");
    },
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin() {
      assert.fail("Metrics must not acquire source ownership");
    },
    async acquired() {
      assert.fail("Metrics must not acknowledge a source acquisition");
    },
    async settle() {
      assert.fail("Metrics must not change source settlement");
    },
  };
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    sources: [source],
    authority,
    clock: systemClock,
    encoder: ndjsonEncoder(),
    telemetry: {
      emit() {
        assert.fail("Metrics must not emit business execution events");
      },
    },
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        assert.fail("Metrics must not resolve business identity");
      },
    },
  });
  const credential = "Bearer " + randomBytes(32).toString("hex");
  let reads = 0;
  let value: unknown = { view: "summary" };
  const server = new QueryServer(engine, {
    tls: {
      cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
      key: await readFile(join(profile.directory, "server.key"), "utf8"),
    },
    drainMs: 1500,
    hardCutoffMs: 5000,
    metricsSummary(authorization) {
      if (authorization !== credential) {
        throw new QueryRejection("UNAUTHENTICATED");
      }

      reads++;

      return value;
    },
    metrics() {
      return { legacy: true };
    },
  });

  try {
    await server.listen("127.0.0.1", 0);
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const origin = `https://127.0.0.1:${address.port}`;
    const unauthorized = await rawHttps(origin, "/metrics/summary", ca);
    assert.equal(unauthorized.status, 401);
    assert.equal(reads, 0);
    const allowed = await rawHttps(origin, "/metrics/summary", ca, {
      headers: { authorization: credential },
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.body, { view: "summary" });
    assert.equal(reads, 1);
    assert.deepEqual((await rawHttps(origin, "/metrics", ca)).body, { legacy: true });
    const invalidPath = await rawHttps(origin, "/metrics/summary?extra=true", ca, {
      headers: { authorization: credential },
    });
    assert.equal(invalidPath.status, 404);
    const wrongMethod = await rawHttps(origin, "/metrics/summary", ca, {
      body: "{}",
      headers: { authorization: credential },
    });
    assert.equal(wrongMethod.status, 404);
    assert.equal(reads, 1);

    value = { padding: "x".repeat(65536) };
    const oversized = await rawHttps(origin, "/metrics/summary", ca, {
      headers: { authorization: credential },
    });
    assert.equal(oversized.status, 500);
    assert.equal(
      z.object({ code: z.literal("INTERNAL_ERROR") }).parse(oversized.body).code,
      "INTERNAL_ERROR",
    );
    assert.ok(Buffer.byteLength(JSON.stringify(oversized.body)) < 1024);
    assert.equal(reads, 2);
    assert.equal(engine.owned, 0);
    assert.equal(engine.memory.used, 0);
  } finally {
    await server.close();
  }
});
