import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { connect } from "node:net";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { rawHttps } from "./http-client.ts";
import { proxyFixture } from "./proxy-fixture.ts";
import { workItemsContract } from "../../src/work-items/application/registered-query.ts";
import { validatePublicSnapshot } from "../../src/protocol/snapshot.ts";
import { z } from "zod";
import { PrivateMetricsServer } from "../../src/shared/infrastructure/private-metrics.ts";
import { guardProfile } from "./profiles.mjs";
import { deferred, flush } from "../helpers.ts";

async function verifySilentHandshakeBound(origin: string) {
  const target = new URL(origin);
  assert.equal(target.hostname, "127.0.0.1");
  const socket = connect({ host: "127.0.0.1", port: Number(target.port) });
  let connected = false;
  let expired = false;
  const closed = new Promise<void>((resolve, reject) => {
    socket.once("connect", () => {
      connected = true;
    });
    socket.once("close", () => {
      if (connected && !expired) {
        resolve();
      } else {
        reject(new Error("SILENT_TLS_HANDSHAKE_NOT_BOUNDED"));
      }
    });
    socket.on("error", () => {
      /* Closure is observed separately; no handshake or HTTP request is sent. */
    });
  });
  const timeout = globalThis.setTimeout(() => {
    expired = true;
    socket.destroy();
  }, 2500);
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

void test("a disconnected private scraper retains its original sample and concurrent sampling fails closed", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const original = deferred<{
    readonly json: Readonly<Record<string, unknown>>;
    readonly prometheus: string;
  }>();
  const entered = deferred<boolean>();
  let reads = 0;
  let diagnosticsReads = 0;
  let oversizeDiagnostics = false;
  const diagnostic = Object.freeze({ ready: false, ledger: "not_sampled", firstFailure: null });
  const credential = "a".repeat(64);
  const server = new PrivateMetricsServer({
    credential,
    tls: {
      cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
      key: await readFile(join(profile.directory, "server.key"), "utf8"),
    },
    readDiagnostics: () => {
      diagnosticsReads++;
      return oversizeDiagnostics ? { payload: "x".repeat(131073) } : diagnostic;
    },
    read: () => {
      reads++;
      entered.resolve(true);
      return original.promise;
    },
  });
  try {
    await server.listen("127.0.0.1", 0);
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const origin = `https://127.0.0.1:${address.port}`;
    assert.equal((await rawHttps(origin, "/metrics", ca)).status, 401);
    assert.equal(reads, 0, "Rejected bearer must not invoke the original store sample");
    assert.equal((await rawHttps(origin, "/diagnostics", ca)).status, 401);
    assert.equal(diagnosticsReads, 0);
    const interrupted = rawHttps(origin, "/metrics", ca, {
      headers: { authorization: `Bearer ${credential}` },
      deadlineMs: 80,
    });
    const interruption = assert.rejects(interrupted, /TEST_HTTP_REQUEST_FAILED/u);
    await entered.promise;
    await interruption;
    const overloaded = await rawHttps(origin, "/metrics", ca, {
      headers: { authorization: `Bearer ${credential}` },
    });
    assert.equal(overloaded.status, 503);
    assert.equal(reads, 1);
    const facts = await rawHttps(origin, "/diagnostics", ca, {
      headers: { authorization: `Bearer ${credential}` },
    });
    assert.equal(facts.status, 200);
    assert.deepEqual(facts.body, diagnostic);
    assert.equal(reads, 1, "Diagnostics must not request another store sample");
    assert.equal(diagnosticsReads, 1);
    const rejected = await rawHttps(origin, "/diagnostics", ca, {
      body: "{}",
      headers: { authorization: `Bearer ${credential}` },
    });
    assert.equal(rejected.status, 404);
    assert.equal(diagnosticsReads, 1);
    for (const bodyHeaders of [{ "content-length": "0" }, { "transfer-encoding": "chunked" }]) {
      const bodyRejected = await rawHttps(origin, "/diagnostics", ca, {
        headers: { authorization: `Bearer ${credential}`, ...bodyHeaders },
      });
      assert.equal(bodyRejected.status, 404);
      assert.equal(diagnosticsReads, 1);
    }
    oversizeDiagnostics = true;
    const oversized = await rawHttps(origin, "/diagnostics", ca, {
      headers: { authorization: `Bearer ${credential}` },
    });
    assert.equal(oversized.status, 503);
    assert.deepEqual(oversized.body, { code: "DIAGNOSTICS_UNAVAILABLE" });
    assert.equal(diagnosticsReads, 2);
    oversizeDiagnostics = false;
    const closing = server.close();
    await assert.rejects(
      rawHttps(origin, "/diagnostics", ca, { headers: { authorization: `Bearer ${credential}` } }),
      /TEST_HTTP_REQUEST_FAILED/u,
    );
    assert.equal(diagnosticsReads, 2, "Draining listeners cannot start another diagnostic read");
    assert.equal(reads, 1);
    assert.equal(server.close(), closing);
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await flush();
    assert.equal(closed, false, "Listener closure must await the still-owned original sample");
    original.resolve({ json: { observed: true }, prometheus: "observed 1\n" });
    await closing;
    assert.equal(reads, 1);
  } finally {
    original.resolve({ json: { observed: true }, prometheus: "observed 1\n" });
    await server.close();
  }
});

void test("compiled private metrics verify bearer/TLS, expose bounded aggregates and are denied by the public proxy", async () => {
  const fixture = await applicationFixture("pg17", {
    ...applicationCoreOptions,
    compiledControl: true,
  });
  let proxy: Awaited<ReturnType<typeof proxyFixture>> | undefined;
  try {
    const worker = await fixture.launch();
    const before = await fixture.operationCount(worker.binding.generation);
    for (const path of ["/metrics", "/metrics/prometheus"]) {
      for (const authorization of [
        "",
        "Bearer wrong-qualification-credential",
        "Basic wrong-qualification-credential",
      ]) {
        const result = await rawHttps(worker.origin, path, fixture.ca, {
          headers: { authorization },
        });
        assert.equal(result.status, 401);
        assert.equal(result.headers["www-authenticate"], "Bearer");
        assert.equal(JSON.stringify(result.body).includes("wrong-qualification-credential"), false);
      }
    }
    assert.equal(await fixture.operationCount(worker.binding.generation), before);
    const groups = ["activity", "owners", "labels", "audit"];
    const snapshot = validatePublicSnapshot(
      workItemsContract,
      groups,
      await fixture.call(
        worker.origin,
        "/v1/query/json",
        {
          protocolVersion: 1,
          query: workItemsContract.id,
          input: { boardId: "board-1", pageSize: 18 },
          defer: groups,
        },
        await fixture.token(1),
      ),
    );
    assert.equal(snapshot.completion?.status, "full");
    let text = "";
    const deadline = performance.now() + 1000;
    while (performance.now() < deadline) {
      const result = await rawHttps(worker.origin, "/metrics/prometheus", fixture.ca, {
        headers: { authorization: `Bearer ${worker.metricsCredential}` },
        format: "text",
      });
      assert.equal(result.status, 200);
      assert.equal(result.headers["content-type"], "text/plain; version=0.0.4; charset=utf-8");
      assert.equal(result.headers["cache-control"], "private, no-store, no-transform");
      assert.equal(typeof result.body, "string");
      if (typeof result.body !== "string") {
        assert.fail("Text scrape required");
      }
      text = result.body;
      if (
        text.includes(
          'pqe_transport_terminals_total{operation="json",transport="finished",cleanup="released"} 1',
        )
      ) {
        break;
      }
      await setTimeout(5);
    }
    assert.ok(
      text.includes(
        'pqe_transport_terminals_total{operation="json",transport="finished",cleanup="released"} 1',
      ),
      "The scrape must include the independently completed transport and released cleanup",
    );
    assert.match(text, /pqe_requests_total\{query="work-items\.list\.v1",outcome="full"\} 1/u);
    assert.match(text, /pqe_ready 1\n/u);
    assert.match(text, /pqe_ownership_units 0\n/u);
    assert.match(text, /pqe_quarantine_units 0\n/u);
    assert.match(
      text,
      /pqe_source_cancellation_debt\{source="data",capacity_scope="local_and_remote"\} 0/u,
    );
    assert.match(text, /pqe_telemetry_rejected_total 0\n/u);
    assert.ok(Buffer.byteLength(text) < 262144);
    assert.match(text, /pqe_process_event_loop_delay_seconds [0-9.]+\n/u);
    assert.match(
      text,
      /pqe_source_business_calls_total\{source="data",capacity_scope="local_and_remote"\} 6\n/u,
    );
    assert.match(
      text,
      /pqe_phase_observations_total\{stage="initial_write",outcome="accepted"\} 1\n/u,
    );
    const controllerMetrics = fixture.coordination.metrics();
    const providerMetrics = fixture.provider.metrics;
    assert.ok(controllerMetrics && providerMetrics);
    for (const origin of [
      worker.origin,
      fixture.provider.origin,
      `https://127.0.0.1:${fixture.coordination.port}`,
      controllerMetrics.origin,
      providerMetrics.origin,
    ]) {
      await verifySilentHandshakeBound(origin);
    }
    const privateTargets = [
      { role: "control", target: controllerMetrics },
      { role: "provider", target: providerMetrics },
    ];
    const privateTexts: Record<string, string> = {};
    for (const { role, target } of privateTargets) {
      for (const path of ["/metrics", "/metrics/prometheus"]) {
        for (const authorization of [
          "",
          `Bearer ${worker.metricsCredential}`,
          await fixture.token(),
        ]) {
          const rejected = await rawHttps(target.origin, path, target.ca, {
            headers: { authorization },
          });
          assert.equal(rejected.status, 401);
          assert.equal(rejected.headers["www-authenticate"], "Bearer");
          assert.equal(rejected.headers["cache-control"], "no-store");
        }
      }
      const authorized = await rawHttps(target.origin, "/metrics", target.ca, {
        headers: { authorization: `Bearer ${target.credential}` },
      });
      assert.equal(authorized.status, 200);
      const sample = z
        .object({
          role: z.literal(role),
          process: z.object({ cpu: z.object({ user: z.number(), system: z.number() }) }),
          physicalServerEnvelope: z.object({
            reserved: z.literal(28),
            maxConnections: z.literal(64),
          }),
          store: z.object({
            pool: z.object({ total: z.number().int().min(1).max(2), fenced: z.literal(false) }),
          }),
        })
        .parse(authorized.body);
      assert.ok(sample.process.cpu.user > 0);
      if (role === "control") {
        const authority = z
          .object({
            store: z.object({
              currentAuthority: z.literal(true),
              budgets: z.array(z.object({ serverId: z.string(), reserved: z.number() })),
              operations: z.object({ debt: z.literal(0), unidentified: z.literal(0) }),
            }),
          })
          .parse(authorized.body);
        assert.equal(
          authority.store.budgets.find((budget) => budget.serverId === fixture.sourceServerId)
            ?.reserved,
          13,
        );
      } else {
        z.object({
          store: z.object({ running: z.literal(0), unknown: z.literal(0) }),
          local: z.object({
            active: z.literal(0),
            debt: z.literal(0),
            businessCalls: z.literal(0),
          }),
        }).parse(authorized.body);
      }
      const rendered = await rawHttps(target.origin, "/metrics/prometheus", target.ca, {
        headers: { authorization: `Bearer ${target.credential}` },
        format: "text",
      });
      assert.equal(rendered.status, 200);
      assert.equal(rendered.headers["cache-control"], "no-store");
      assert.equal(typeof rendered.body, "string");
      if (typeof rendered.body !== "string") {
        assert.fail("Private role text scrape required");
      }
      assert.ok(Buffer.byteLength(rendered.body) < 131072);
      assert.match(rendered.body, /pqe_component_store_connections\{component="[a-z]+"\} [12]\n/u);
      assert.ok(!rendered.body.includes(target.credential));
      privateTexts[role] = rendered.body;
    }
    for (const secret of [
      worker.metricsCredential,
      snapshot.initial?.requestId,
      "principal-1",
      "tenant-1",
      "private-destination",
      "providerDestinationToken",
    ]) {
      assert.ok(secret && !text.includes(secret));
    }
    proxy = await proxyFixture(worker.origin, fixture.ca);
    for (const path of ["/metrics", "/metrics/prometheus", "/metrics/summary"]) {
      const denied = await rawHttps(proxy.origin, path, proxy.ca, {
        headers: { authorization: `Bearer ${worker.metricsCredential}` },
        format: "text",
      });
      assert.equal(denied.status, 404);
      assert.equal(denied.headers["x-pqe-proxy"], undefined);
    }
    const directory = process.env.PQE_EVIDENCE_DIR;
    if (directory) {
      await writeFile(join(directory, "worker.prom"), text);
      for (const [role, value] of Object.entries(privateTexts)) {
        await writeFile(join(directory, `${role}.prom`), value);
      }
    }
  } finally {
    try {
      await proxy?.close();
    } finally {
      await fixture.close();
    }
  }
});
