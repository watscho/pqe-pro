import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { guardProfile } from "./profiles.mjs";
import { controlConfig, sourceConfig } from "./config.ts";
import { ControlServer } from "../../src/execution/presentation/node/control-server.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { createReferenceRuntime } from "../../src/reference/runtime.ts";
import { createControlRuntime } from "../../src/reference-control/runtime.ts";

void test("DUPLICATE_CONTROL_ARTIFACT rejects two images for the same trusted hash before election", async () => {
  const hash = "a".repeat(64);
  const listen = { host: "127.0.0.1", port: 1 };
  await assert.rejects(
    createControlRuntime({
      store: await controlConfig(),
      receiptVerification: {
        publicKey: "p".repeat(64),
        artifacts: ["b", "c"].map((key) => ({ hash, image: "sha256:" + key.repeat(64) })),
      },
      tls: { cert: "c".repeat(64), key: "k".repeat(64) },
      listen,
      metrics: { credential: randomBytes(32).toString("hex"), listen, servers: [randomUUID()] },
    }),
    { message: "DUPLICATE_CONTROL_ARTIFACT" },
  );
});

void test("worker rejects mismatched profiles and ambiguous keys before boot and checks both grants before source work", async () => {
  const profile = await guardProfile("pg17");
  const tls = {
    cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
    key: await readFile(join(profile.directory, "server.key"), "utf8"),
  };
  const postgres = await sourceConfig("pg17");
  const providerId = randomUUID();
  const hex = () => randomBytes(32).toString("hex");
  const credential = hex();
  const boots: string[] = [];
  let allocations: { serverId: string; units: number }[] = [];
  const server = new ControlServer(
    {
      ready: true,
      async dispatch(command, supplied) {
        assert.equal(command.kind, "boot");
        assert.ok(supplied === credential);
        boots.push(command.commandId);
        return { ok: true, value: { ...command.body, allocations } };
      },
      async lookup() {
        throw new Error("UNEXPECTED_CONTROL_LOOKUP");
      },
    },
    systemClock,
    tls,
  );
  await server.listen("127.0.0.1", 0);
  try {
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const endpoint = `https://127.0.0.1:${address.port}`;
    const generation = postgres.generation;
    const key = () => ({ kid: "current", secret: randomBytes(32).toString("base64url") });
    const config = {
      binding: { generation, runtimeId: "startup", containerId: hex(), artifactHash: hex() },
      authority: { endpoint, ca: postgres.ca, servername: "localhost", credential },
      postgres,
      delivery: {
        id: "delivery",
        generation,
        endpoint,
        ca: postgres.ca,
        servername: "localhost",
        token: hex(),
        capacity: 6,
        rootReserve: 0,
        maxQueuedTasks: 32,
        maxDurationMs: 1500,
        maxBodyBytes: 65536,
        capacityScope: "local_and_remote",
        providerId,
        conformanceDigest: hex(),
        remoteDurationMs: 1000,
        guardMs: 100,
      },
      oidc: {
        issuer: "https://identity.pqe.test",
        audience: "pqe-reference",
        jwks: { keys: [{ kty: "EC", crv: "P-256", x: "x", y: "y", kid: "current", alg: "ES256" }] },
      },
      cursor: { active: "current", keys: [key()], ttlMs: 60000 },
      tls,
      listen: { host: "127.0.0.1", port: 1 },
      metricsCredential: hex(),
      shutdown: { drainMs: 1500, hardCutoffMs: 5000 },
    };
    for (const change of [
      { postgres: { ...postgres, generation: randomUUID() } },
      { delivery: { ...config.delivery, generation: randomUUID() } },
      { delivery: { ...config.delivery, id: postgres.id } },
      { postgres: { ...postgres, capacity: 5 } },
      { delivery: { ...config.delivery, capacity: 5 } },
    ]) {
      await assert.rejects(createReferenceRuntime({ ...config, ...change }), {
        message: "REFERENCE_SOURCE_PROFILE_MISMATCH",
      });
    }
    await assert.rejects(
      createReferenceRuntime({
        ...config,
        cursor: { ...config.cursor, keys: [key(), key()] },
      }),
      { message: "DUPLICATE_CURSOR_KEY" },
    );
    assert.equal(boots.length, 0);

    const data = { serverId: postgres.serverId, units: 13 };
    const delivery = { serverId: providerId, units: 6 };
    const grants = [
      [data],
      [delivery],
      [{ ...data, units: 12 }, delivery],
      [data, { ...delivery, units: 5 }],
    ];
    for (const grant of grants) {
      allocations = grant;
      await assert.rejects(createReferenceRuntime(config), {
        message: "REFERENCE_GRANT_BUDGET_MISMATCH",
      });
    }
    assert.equal(boots.length, grants.length);
  } finally {
    await server.close();
  }
});

const stateSchema = z.object({
  budgets: z.array(z.object({ server_id: z.string(), reserved: z.number().int() })),
  operations: z.array(
    z.object({ generation: z.string(), source_id: z.string(), phase: z.string() }),
  ),
});
void test("compiled startup failures close local resources but retain generation allocation until trusted retirement", async () => {
  const fixture = await applicationFixture("pg17", applicationCoreOptions);
  const evidence: unknown[] = [];
  const reservation = (raw: unknown) =>
    stateSchema.parse(raw).budgets.find((budget) => budget.server_id === fixture.sourceServerId)
      ?.reserved;
  try {
    assert.equal(reservation(await fixture.store.snapshot()), 0);
    for (const fault of ["cursor", "http_contract", "listener_bind"] as const) {
      const worker = await fixture.launch({ drainMs: 1500, hardCutoffMs: 5000 }, fault);
      assert.equal(worker.startupExit, 2);
      const before = await fixture.store.snapshot();
      assert.equal(
        reservation(before),
        13,
        "A clean local startup exit cannot release durable fleet capacity",
      );
      const operations = stateSchema
        .parse(before)
        .operations.filter((operation) => operation.generation === worker.binding.generation);

      const expectedPostgresStartupIntents = fault === "cursor" ? 0 : 7;
      const expectedHttpStartupIntents = fault === "cursor" ? 0 : 1;

      assert.equal(
        await fixture.operationCount(worker.binding.generation),
        expectedPostgresStartupIntents + expectedHttpStartupIntents,
      );
      assert.equal(
        operations.filter((operation) => operation.source_id === "data.startup").length,
        expectedPostgresStartupIntents,
        "Each of six business connections and the independent probe owns one startup intent",
      );
      assert.equal(
        operations.filter((operation) => operation.source_id === "delivery.startup").length,
        expectedHttpStartupIntents,
        "Provider conformance owns one separate startup intent",
      );
      assert.ok(
        operations.every(
          (operation) => operation.phase === "settled" && operation.source_id.endsWith(".startup"),
        ),
      );
      const remaining = (
        await fixture.admin.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=$1 OR application_name=$2",
          values: [
            `pqe.pro.${worker.binding.generation}`,
            `pqe.probe.${worker.binding.generation}`,
          ],
        })
      ).rows[0]?.count;
      assert.equal(
        remaining,
        0,
        "Independent source observation must confirm no original startup session survives",
      );
      await fixture.retire(worker, false);
      assert.equal(reservation(await fixture.store.snapshot()), 0);
      evidence.push({
        fault,
        generation: worker.binding.generation,
        startupExit: worker.startupExit,
        reservationBeforeOwnerProof: 13,
        settledStartupIntents: operations.length,
        businessDispatches: 0,
        originalSourceBackendsAfterExit: remaining,
        reservationAfterTrustedRetirement: 0,
      });
    }
    const directory = process.env.PQE_EVIDENCE_DIR;
    if (directory) {
      await writeFile(
        join(directory, "startup-failures.json"),
        JSON.stringify(evidence, null, 2) + "\n",
      );
    }
  } finally {
    await fixture.close();
  }
});
