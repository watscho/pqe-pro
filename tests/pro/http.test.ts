import assert from "node:assert/strict";
import test from "node:test";
import { createServer, Agent, request as httpsRequest } from "node:https";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Duplex } from "node:stream";
import { randomUUID, createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { createServer as createTcpServer, connect as connectTcp, type Socket } from "node:net";
import { connect } from "node:tls";
import type { ControlEndpoint } from "../../src/execution/application/coordination-service.ts";
import type { ControlCommand } from "../../src/execution/domain/control-contracts.ts";
import { ControlServer } from "../../src/execution/presentation/node/control-server.ts";
import { AuthorityClient } from "../../src/execution/infrastructure/coordination/client.ts";
import {
  PhysicalOperations,
  type PhysicalResult,
} from "../../src/execution/application/physical-operations.ts";
import { CooperativeProvider } from "../../src/provider/application/provider.ts";
import type { ProviderStore } from "../../src/provider/application/ports.ts";
import type { ProviderStatus } from "../../src/provider/domain/model.ts";
import { ProviderServer } from "../../src/provider/presentation/node/server.ts";
import {
  boundedHttps,
  isHttpsNotDispatchedFailure,
} from "../../src/execution/infrastructure/http/bounded-https.ts";
import { HttpSource } from "../../src/execution/infrastructure/http/source.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { callContext, TaskFailure } from "../../src/execution/application/task-boundary.ts";
import { SourceFailure } from "../../src/execution/application/source-failure.ts";
import { deferred, ManualClock } from "../helpers.ts";
import { guardProfile } from "./profiles.mjs";

for (const lateReply of ["committed", "not_started"] as const) {
  void test(
    "real control HTTPS observes a late " +
      lateReply +
      " reply after missing lookup without physical dispatch",
    { timeout: 10000 },
    async () => {
      const profile = await guardProfile("pg17");
      const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
      const clock = new ManualClock();
      const entered = deferred<undefined>();
      const release = deferred<undefined>();
      const lookupEntered = deferred<undefined>();
      const credential = "c".repeat(64);
      const binding = {
        generation: randomUUID(),
        runtimeId: "owned-late-response",
        containerId: "a".repeat(64),
        artifactHash: "b".repeat(64),
        bootId: randomUUID(),
      };
      const commands: string[] = [];
      let lookups = 0;
      let businessCalls = 0;
      const endpoint: ControlEndpoint = {
        ready: true,
        async dispatch(command, suppliedCredential) {
          assert.equal(suppliedCredential, credential);
          commands.push(command.kind);

          if (command.kind === "boot") {
            return {
              commandId: command.commandId,
              ok: true,
              value: { ...binding, allocations: [{ serverId: profile.id, units: 13 }] },
            };
          }

          if (command.kind === "begin") {
            entered.resolve(undefined);
            await release.promise;

            if (lateReply === "not_started") {
              return {
                commandId: command.commandId,
                ok: false,
                disposition: "not_started",
                code: "OVERLOADED",
              };
            }

            return {
              commandId: command.commandId,
              ok: true,
              value: {
                generation: command.body.generation,
                operationId: command.body.operationId,
                sourceId: command.body.sourceId,
              },
            };
          }

          assert.equal(command.kind, "settle");

          return { commandId: command.commandId, ok: true, value: { committed: true } };
        },
        async lookup(_body, suppliedCredential) {
          assert.equal(suppliedCredential, credential);
          lookups++;
          lookupEntered.resolve(undefined);

          return null;
        },
      };
      const server = new ControlServer(endpoint, clock, {
        cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
        key: await readFile(join(profile.directory, "server.key"), "utf8"),
      });
      let secureConnections = 0;
      server.server.on("secureConnection", () => {
        secureConnections++;
      });
      await server.listen("127.0.0.1", 0);
      const address = server.server.address();
      assert.ok(address && typeof address === "object");
      const authority = new AuthorityClient({
        endpoint: "https://127.0.0.1:" + String(address.port),
        servername: "localhost",
        ca,
        credential,
        binding,
        clock,
      });
      const physical = new PhysicalOperations(authority, clock, binding.generation);
      let running: Promise<PhysicalResult<undefined>> | undefined;

      try {
        await authority.verify();
        running = physical.run<undefined>("data", "startup", 200, async () => {
          businessCalls++;

          return { state: "settled", value: undefined };
        });
        await entered.promise;
        clock.advance(200);
        await lookupEntered.promise;

        assert.equal(businessCalls, 0);
        assert.equal(physical.snapshot().active, 1);

        clock.advance(40);
        release.resolve(undefined);
        const result = await running;

        assert.equal(result.state, "settled");
        assert.equal("error" in result, true);
        assert.equal(businessCalls, 0);
        assert.equal(lookups, 1);
        assert.deepEqual(
          commands,
          lateReply === "committed" ? ["boot", "begin", "settle"] : ["boot", "begin"],
        );
        assert.deepEqual(physical.snapshot(), { active: 0, debt: 0 });
        assert.equal(authority.healthy(), true);
        assert.equal(secureConnections <= 2, true);
        if (lateReply === "committed") {
          const observed = authority.intentTimings().maximumTransport;
          assert.ok(observed);
          assert.equal(observed.timing.outcome, "recovered");
          assert.equal(observed.milestones.logicalDeadlineMs, 200);
          assert.equal(observed.milestones.observationDeadlineMs, 450);
          assert.equal(observed.milestones.logicalExpiryCallbackMs, 200);
          assert.equal(observed.milestones.rpcCatchEntryMs, 200);
          assert.equal(observed.milestones.originalCompletedMs, 240);
          assert.equal(observed.milestones.requestClosedMs, 240);
        }
      } finally {
        release.resolve(undefined);
        await running?.catch(() => undefined);

        try {
          authority.close();
        } finally {
          server.server.closeAllConnections();
          await server.close();
        }
      }
    },
  );
}

for (const bookkeeping of ["acquired", "settle", "lookup", "cancel", "probe"] as const) {
  void test(
    `Control HTTPS reserves an ownership lane for ${bookkeeping} after parsed new intents queue`,
    { timeout: 10000 },
    async () => {
      const profile = await guardProfile("pg17");
      const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
      const credential = "c".repeat(64);
      const clock = new ManualClock();
      const firstEntered = deferred<undefined>();
      const releaseBegins = deferred<undefined>();
      const queuedBodyRead = deferred<undefined>();
      const generation = randomUUID();
      const cleanupOperationId = generation + ":" + bookkeeping + ":1";
      const commands: string[] = [];
      const endpoint: ControlEndpoint = {
        ready: true,
        async dispatch(command, suppliedCredential) {
          assert.equal(suppliedCredential, credential);
          const cleanupIntent =
            command.kind === "begin" && command.body.operationId === cleanupOperationId;
          commands.push(cleanupIntent ? bookkeeping : command.kind);

          if (command.kind === "begin" && !cleanupIntent) {
            firstEntered.resolve(undefined);
            await releaseBegins.promise;
          }

          return { ok: true, value: { committed: true } };
        },
        async lookup(_body, suppliedCredential) {
          assert.equal(suppliedCredential, credential);
          commands.push("lookup");
          return { committed: true };
        },
      };
      const server = new ControlServer(endpoint, clock, {
        cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
        key: await readFile(join(profile.directory, "server.key"), "utf8"),
      });
      const firstCommand: ControlCommand = {
        kind: "begin",
        commandId: randomUUID(),
        body: { generation, operationId: "first-new-work", sourceId: "data" },
      };
      const secondCommand: ControlCommand = {
        kind: "begin",
        commandId: randomUUID(),
        body: { generation, operationId: "second-new-work", sourceId: "data" },
      };
      server.server.on("request", (request) => {
        if (request.headers["x-pqe-command-id"] === secondCommand.commandId) {
          request.once("end", () => queuedBodyRead.resolve(undefined));
        }
      });
      await server.listen("127.0.0.1", 0);
      const agent = new Agent({ keepAlive: true, maxSockets: 4, maxTotalSockets: 4 });
      const calls: Promise<unknown>[] = [];

      try {
        const address = server.server.address();
        assert.ok(address && typeof address === "object");
        const call = (path: string, commandId: string, input: unknown) => {
          const result = boundedHttps({
            url: new URL(path, `https://127.0.0.1:${address.port}`),
            ca,
            token: credential,
            method: "POST",
            input,
            headers: { "x-pqe-command-id": commandId },
            maxBytes: 4096,
            signal: new AbortController().signal,
            deadline: systemClock.now() + 1000,
            clock: systemClock,
            agent,
          });
          calls.push(result);
          return result;
        };
        const first = call("/v1/control", firstCommand.commandId, firstCommand);
        await firstEntered.promise;
        const second = call("/v1/control", secondCommand.commandId, secondCommand);
        await queuedBodyRead.promise;
        await setImmediate();
        assert.deepEqual(commands, ["begin"]);

        const commandId = randomUUID();
        const receipt = { generation, operationId: "existing-work", sourceId: "data" };
        let result: unknown;
        if (bookkeeping === "lookup") {
          result = await call("/v1/lookup", commandId, {
            generation,
            commandId,
            hash: "d".repeat(64),
            requiresActive: true,
          });
          assert.deepEqual(result, { commandId, found: true, value: { committed: true } });
        } else {
          let command: ControlCommand;

          if (bookkeeping === "cancel" || bookkeeping === "probe") {
            command = {
              kind: "begin",
              commandId,
              body: {
                generation,
                operationId: cleanupOperationId,
                sourceId: "data." + bookkeeping,
              },
            };
          } else if (bookkeeping === "acquired") {
            command = {
              kind: "acquired",
              commandId,
              body: { receipt, identity: { operationId: "owned" } },
            };
          } else {
            command = {
              kind: "settle",
              commandId,
              body: { receipt, report: { state: "settled", unknownRemoteOutcomes: 0 } },
            };
          }

          result = await call("/v1/control", commandId, command);
          assert.deepEqual(result, { commandId, ok: true, value: { committed: true } });
        }
        assert.deepEqual(commands, ["begin", bookkeeping]);

        clock.advance(100);
        assert.deepEqual(await second, {
          commandId: secondCommand.commandId,
          ok: false,
          disposition: "not_started",
          code: "OVERLOADED",
        });
        assert.deepEqual(commands, ["begin", bookkeeping]);
        releaseBegins.resolve(undefined);
        await first;
      } finally {
        releaseBegins.resolve(undefined);
        await Promise.allSettled(calls);
        agent.destroy();
        await server.close();
      }
    },
  );
}

function inMemoryProviderStore(providerId: string, generation: string): ProviderStore {
  const statuses = new Map<string, ProviderStatus>();
  let ready = true;
  return {
    get ready() {
      return ready;
    },
    providerId,
    owner: {
      generation,
      runtimeId: "https-fixture",
      containerId: "a".repeat(64),
      artifactHash: "b".repeat(64),
    },
    async claim() {
      assert.fail("The wire fixture never claims a durable provider owner");
    },
    async begin(operationId, suppliedGeneration, inputHash, expired) {
      assert.equal(suppliedGeneration, generation);
      assert.match(inputHash, /^[a-f0-9]{64}$/u);
      assert.equal(expired, false);
      assert.equal(statuses.has(operationId), false);
      const status: ProviderStatus = { state: "running", operationId };
      statuses.set(operationId, status);
      return { fresh: true, status };
    },
    async status(operationId) {
      return statuses.get(operationId) ?? { state: "unknown", operationId };
    },
    async cancel() {
      assert.fail("The wire fixture does not cancel provider work");
    },
    async finish(operationId, outcome, value) {
      assert.equal(statuses.get(operationId)?.state, "running");
      const status: ProviderStatus = {
        state: "settled",
        receipt: { providerId, operationId, revision: 1 },
        outcome,
        value,
      };
      statuses.set(operationId, status);
      return status;
    },
    async reconcile() {
      assert.fail("The wire fixture does not reconcile provider debt");
    },
    async close() {
      ready = false;
    },
  };
}

async function expectServerToCloseIncompleteRequest(
  port: number,
  ca: string,
  request: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let connected = false;
    const socket = connect({
      host: "127.0.0.1",
      port,
      ca,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("INCOMPLETE_REQUEST_NOT_CLOSED"));
    }, 1000);
    socket.once("secureConnect", () => {
      connected = true;
      socket.write(request);
    });
    socket.on("data", () => {
      /* Consume any error response without initiating client-side close. */
    });
    socket.once("error", (error: unknown) => {
      if (!connected) {
        reject(error instanceof Error ? error : new Error("INCOMPLETE_REQUEST_TLS_ERROR"));
      }
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (connected) {
        resolve();
      } else {
        reject(new Error("INCOMPLETE_REQUEST_TLS_NOT_VERIFIED"));
      }
    });
  });
}

void test("Control HTTPS completes bodyless health GETs before reusing their connection for POST", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const credential = "c".repeat(64);
  const commands: ControlCommand[] = [];
  const mockControlEndpoint: ControlEndpoint = {
    ready: true,
    async dispatch(command, suppliedCredential) {
      assert.equal(suppliedCredential, credential);
      commands.push(command);
      return { ok: true, value: { committed: true } };
    },
    async lookup() {
      throw new Error("UNEXPECTED_CONTROL_LOOKUP");
    },
  };
  const server = new ControlServer(mockControlEndpoint, systemClock, {
    cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
    key: await readFile(join(profile.directory, "server.key"), "utf8"),
  });
  let secureConnections = 0;
  server.server.on("secureConnection", () => {
    secureConnections++;
  });
  await server.listen("127.0.0.1", 0);
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  try {
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const origin = `https://127.0.0.1:${address.port}`;
    const call = (
      path: string,
      method: "GET" | "POST",
      input?: ControlCommand,
      explicitEmpty = false,
    ) => {
      const headers: Record<string, string> = {};
      if (input) {
        headers["x-pqe-command-id"] = input.commandId;
      } else if (explicitEmpty) {
        headers["content-length"] = "0";
      }
      return boundedHttps({
        url: new URL(path, origin),
        ca,
        token: credential,
        method,
        input,
        headers,
        maxBytes: 4096,
        signal: new AbortController().signal,
        deadline: systemClock.now() + 1000,
        clock: systemClock,
        agent,
      });
    };
    for (const explicitEmpty of [false, true]) {
      for (const path of ["/live", "/ready"]) {
        assert.deepEqual(
          await call(path, "GET", undefined, explicitEmpty),
          path === "/live" ? { live: true } : { ready: true },
        );
        const command: ControlCommand = {
          kind: "begin",
          commandId: randomUUID(),
          body: { generation: randomUUID(), operationId: `after-${path}`, sourceId: "data" },
        };
        assert.deepEqual(await call("/v1/control", "POST", command), {
          commandId: command.commandId,
          ok: true,
          value: { committed: true },
        });
        assert.equal(secureConnections, 1);
      }
    }
    assert.equal(commands.length, 4);
    for (const headers of [
      "Content-Length: 8",
      "Transfer-Encoding: chunked",
      "Content-Encoding: gzip\r\nContent-Length: 0",
    ]) {
      await expectServerToCloseIncompleteRequest(
        address.port,
        ca,
        `GET /ready HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n\r\n`,
      );
    }
    await expectServerToCloseIncompleteRequest(
      address.port,
      ca,
      `POST /v1/control HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${credential}\r\nX-PQE-Command-Id: ${randomUUID()}\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{`,
    );
    assert.equal(commands.length, 4);
  } finally {
    agent.destroy();
    await server.close();
  }
});

void test("Provider HTTPS completes bodyless GETs before POST and closes incomplete framing without business work", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const credential = "d".repeat(64);
  const generation = randomUUID();
  const providerId = randomUUID();
  const digest = "e".repeat(64);
  const store = inMemoryProviderStore(providerId, generation);
  const provider = new CooperativeProvider({
    store,
    business: {
      scope: "runtime_owned",
      async execute(input) {
        return input;
      },
    },
    clock: systemClock,
    now: Date.now,
    hash: (input) => createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    maxDurationMs: 1000,
    guardMs: 100,
    conformanceDigest: digest,
  });
  const server = new ProviderServer(
    provider,
    systemClock,
    {
      cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
      key: await readFile(join(profile.directory, "server.key"), "utf8"),
    },
    credential,
  );
  let secureConnections = 0;
  server.server.on("secureConnection", () => {
    secureConnections++;
  });
  await server.listen("127.0.0.1", 0);
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  try {
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const origin = `https://127.0.0.1:${address.port}`;
    const call = (path: string, method: "GET" | "POST", input?: unknown, explicitEmpty = false) =>
      boundedHttps({
        url: new URL(path, origin),
        ca,
        token: credential,
        method,
        input,
        ...(explicitEmpty ? { headers: { "content-length": "0" } } : {}),
        maxBytes: 4096,
        signal: new AbortController().signal,
        deadline: systemClock.now() + 1000,
        clock: systemClock,
        agent,
      });
    const unknownId = "f".repeat(64);
    for (const explicitEmpty of [false, true]) {
      const gets: readonly [string, unknown][] = [
        ["/live", { live: true }],
        ["/ready", { ready: true }],
        [
          "/v1/capabilities",
          {
            providerId,
            protocolVersion: 1,
            conformanceDigest: digest,
            maxDurationMs: 1000,
            durableTombstones: true,
          },
        ],
        [`/v1/operations/${unknownId}`, { state: "unknown", operationId: unknownId }],
      ];
      for (const [path, expected] of gets) {
        assert.deepEqual(await call(path, "GET", undefined, explicitEmpty), expected);
        const operationId = createHash("sha256").update(randomUUID()).digest("hex");
        const input = { value: operationId };
        assert.deepEqual(
          await call(`/v1/operations/${operationId}`, "POST", {
            operationId,
            generation,
            expiresAt: Date.now() + 1000,
            input,
          }),
          {
            state: "settled",
            receipt: { providerId, operationId, revision: 1 },
            outcome: "ready",
            value: input,
          },
        );
        assert.equal(secureConnections, 1);
      }
    }
    assert.equal(provider.snapshot().businessCalls, 8);
    for (const headers of [
      "Content-Length: 8",
      "Transfer-Encoding: chunked",
      "Content-Encoding: gzip\r\nContent-Length: 0",
    ]) {
      await expectServerToCloseIncompleteRequest(
        address.port,
        ca,
        `GET /ready HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n\r\n`,
      );
    }
    await expectServerToCloseIncompleteRequest(
      address.port,
      ca,
      `POST /v1/operations/${unknownId} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${credential}\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{`,
    );
    assert.deepEqual(provider.snapshot(), {
      active: 0,
      debt: 0,
      overdue: 0,
      contractViolations: 0,
      firstContractViolation: null,
      businessCalls: 8,
      mutations: { active: 0, queued: 0 },
    });
  } finally {
    agent.destroy();
    await server.close();
    await store.close();
  }
});

function rawProviderCall(
  origin: string,
  ca: string,
  agent: Agent,
  options: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<{ readonly status: number; readonly body: unknown }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(
      new URL(options.path, origin),
      { method: options.method, ca, agent, headers: options.headers ?? {} },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
          });
        });
      },
    );
    outgoing.once("error", reject);
    outgoing.end(options.body);
  });
}

void test("Provider HTTPS answers caller faults with 401 or 400, keeps 503 for store failures and frees preparation slots during status reads", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const credential = "d".repeat(64);
  const generation = randomUUID();
  const providerId = randomUUID();
  const inner = inMemoryProviderStore(providerId, generation);
  const statusGate = deferred<undefined>();
  let statusReads = 0;
  const store: ProviderStore = {
    get ready() {
      return inner.ready;
    },
    providerId,
    owner: inner.owner,
    claim: (...args) => inner.claim(...args),
    begin: (...args) => inner.begin(...args),
    async status(operationId) {
      statusReads++;
      await statusGate.promise;
      return await inner.status(operationId);
    },
    cancel: (...args) => inner.cancel(...args),
    finish: (...args) => inner.finish(...args),
    reconcile: (...args) => inner.reconcile(...args),
    close: () => inner.close(),
  };
  const provider = new CooperativeProvider({
    store,
    business: {
      scope: "runtime_owned",
      async execute(input) {
        return input;
      },
    },
    clock: systemClock,
    now: Date.now,
    hash: (input) => createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    maxDurationMs: 1000,
    guardMs: 100,
    conformanceDigest: "e".repeat(64),
  });
  const server = new ProviderServer(
    provider,
    systemClock,
    {
      cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
      key: await readFile(join(profile.directory, "server.key"), "utf8"),
    },
    credential,
  );
  await server.listen("127.0.0.1", 0);
  const agent = new Agent({ keepAlive: true, maxSockets: 40 });
  try {
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const origin = `https://127.0.0.1:${address.port}`;
    const call = (options: Parameters<typeof rawProviderCall>[3]) =>
      rawProviderCall(origin, ca, agent, options);
    const authorization = `Bearer ${credential}`;
    const json = { authorization, "content-type": "application/json" };
    const operationId = "a".repeat(64);
    const path = `/v1/operations/${operationId}`;
    const valid = { operationId, generation, expiresAt: Date.now() + 1000, input: {} };
    const unauthorized = { status: 401, body: { error: "UNAUTHORIZED" } };
    const invalid = { status: 400, body: { error: "INVALID_REQUEST" } };

    assert.deepEqual(await call({ method: "GET", path: "/v1/capabilities" }), unauthorized);
    assert.deepEqual(
      await call({
        method: "GET",
        path: "/v1/capabilities",
        headers: { authorization: "Basic abc" },
      }),
      unauthorized,
    );
    for (const body of [
      "{",
      JSON.stringify({ ...valid, operationId: "b".repeat(64) }),
      JSON.stringify({ ...valid, extra: true }),
      JSON.stringify({ ...valid, generation: "not-a-uuid" }),
    ]) {
      assert.deepEqual(await call({ method: "POST", path, headers: json, body }), invalid);
    }
    assert.deepEqual(
      await call({
        method: "POST",
        path: `${path}/cancel`,
        headers: json,
        body: JSON.stringify({ operationId, generation: "not-a-uuid" }),
      }),
      invalid,
    );
    assert.deepEqual(
      await call({
        method: "POST",
        path: `${path}/cancel`,
        headers: json,
        body: JSON.stringify({ operationId, generation }),
      }),
      { status: 503, body: { error: "PROVIDER_UNAVAILABLE" } },
    );
    assert.equal(provider.snapshot().businessCalls, 0);

    const reads = Array.from({ length: 32 }, () =>
      call({ method: "GET", path: `/v1/operations/${"c".repeat(64)}`, headers: { authorization } }),
    );
    while (statusReads < 32) {
      await setImmediate();
    }
    assert.deepEqual(
      await call({ method: "POST", path, headers: json, body: JSON.stringify(valid) }),
      {
        status: 200,
        body: {
          state: "settled",
          receipt: { providerId, operationId, revision: 1 },
          outcome: "ready",
          value: {},
        },
      },
    );
    statusGate.resolve(undefined);
    for (const read of await Promise.all(reads)) {
      assert.equal(read.status, 200);
    }
  } finally {
    statusGate.resolve(undefined);
    agent.destroy();
    await server.close();
    await store.close();
  }
});

void test("Control HTTPS reuses the verified TLS connection and retains the 32-request socket cap", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const credential = "a".repeat(64);
  const commands: ControlCommand[] = [];
  const mockControlEndpoint: ControlEndpoint = {
    ready: true,
    async dispatch(command, suppliedCredential) {
      assert.equal(suppliedCredential, credential);
      commands.push(command);
      return { ok: true, value: { committed: true } };
    },
    async lookup() {
      throw new Error("UNEXPECTED_CONTROL_LOOKUP");
    },
  };
  const server = new ControlServer(mockControlEndpoint, systemClock, {
    cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
    key: await readFile(join(profile.directory, "server.key"), "utf8"),
  });
  let secureConnections = 0;
  const requestsBySocket = new Map<Socket, number>();
  server.server.on("secureConnection", () => {
    secureConnections++;
  });
  server.server.on("request", (request) => {
    requestsBySocket.set(request.socket, (requestsBySocket.get(request.socket) ?? 0) + 1);
  });
  await server.listen("127.0.0.1", 0);
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  try {
    assert.equal(server.server.maxConnections, 64);
    assert.equal(server.server.maxRequestsPerSocket, 32);
    assert.equal(server.server.headersTimeout, 2000);
    assert.equal(server.server.requestTimeout, 3000);
    assert.equal(server.server.timeout, 2000);
    const address = server.server.address();
    assert.ok(address && typeof address === "object");
    const url = new URL(`https://127.0.0.1:${address.port}/v1/control`);
    const generation = randomUUID();
    for (let index = 0; index < 33; index++) {
      const command: ControlCommand = {
        kind: "begin",
        commandId: randomUUID(),
        body: { generation, operationId: `keepalive-${index}`, sourceId: "data" },
      };
      assert.deepEqual(
        await boundedHttps({
          url,
          ca,
          token: credential,
          method: "POST",
          input: command,
          headers: { "x-pqe-command-id": command.commandId },
          maxBytes: 4096,
          signal: new AbortController().signal,
          deadline: systemClock.now() + 1000,
          clock: systemClock,
          agent,
        }),
        { commandId: command.commandId, ok: true, value: { committed: true } },
      );
      if (index === 1 || index === 31) {
        assert.equal(secureConnections, 1);
      }
    }
    assert.equal(commands.length, 33);
    assert.equal(secureConnections, 2);
    assert.deepEqual([...requestsBySocket.values()], [32, 1]);
  } finally {
    agent.destroy();
    await server.close();
  }
});

void test("HTTPS decoded bounds, no redirect and both ownership scopes using controlled wire fixtures", async () => {
  const profile = await guardProfile("pg17");
  const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const localArrival = deferred<undefined>();
  const localRelease = deferred<undefined>();
  const localFinished = deferred<undefined>();
  const unknownArrival = deferred<undefined>();
  const strictArrival = deferred<undefined>();
  const firstStatus = deferred<undefined>();
  const providerId = randomUUID();
  const digest = "f".repeat(64);
  let localActive = 0;
  let remoteActive = 0;
  let business = 0;
  let cancels = 0;
  let probes = 0;
  let requests = 0;
  let remoteSettled = false;
  let unconfirmed = false;
  const server = createServer(
    {
      cert: await readFile(join(profile.directory, "server.crt")),
      key: await readFile(join(profile.directory, "server.key")),
    },
    (req, res) => {
      requests++;
      const handler = async () => {
        for await (const chunk of req) {
          assert.ok(Buffer.isBuffer(chunk));
        }
        const json = (value: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(value));
        };
        if (req.url === "/gzip") {
          res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
          res.end(gzipSync(JSON.stringify({ text: "x".repeat(40000) })));
        } else if (req.url === "/oversized") {
          res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
          res.end(gzipSync(JSON.stringify({ text: "x".repeat(70000) })));
        } else if (req.url === "/redirect") {
          res.writeHead(302, { location: "/forbidden-target", "content-type": "application/json" });
          res.end("{}");
        } else if (
          req.url === "/server-failure" ||
          req.url === "/overloaded" ||
          req.url === "/rejected"
        ) {
          const status = { "/server-failure": 503, "/overloaded": 429, "/rejected": 400 }[req.url];
          res.writeHead(status, { "content-type": "application/json" });
          res.end('{"error":"private upstream diagnostic must not be serialized"}');
        } else if (req.url === "/forbidden-target") {
          assert.fail("Redirect must not be followed");
        } else if (req.url === "/utf8") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(Buffer.from([0x22, 0xff, 0x22]));
        } else if (req.url === "/local") {
          localActive++;
          localArrival.resolve(undefined);
          await localRelease.promise;
          localActive--;
          if (!res.destroyed) {
            json({ value: 1 });
          }
          localFinished.resolve(undefined);
        } else if (req.url === "/strict/v1/capabilities") {
          json({
            providerId,
            protocolVersion: 1,
            conformanceDigest: digest,
            maxDurationMs: 100,
            durableTombstones: true,
          });
        } else if (req.url?.includes("/operations/")) {
          const operationId = req.url.split("/")[4];
          assert.ok(operationId);
          if (req.url.endsWith("/cancel")) {
            cancels++;
            json({ accepted: true });
          } else if (req.method === "POST") {
            business++;
            remoteActive++;
            strictArrival.resolve(undefined);
            if (business === 2) {
              unknownArrival.resolve(undefined);
            }
          } else {
            probes++;
            if (probes === 1) {
              firstStatus.resolve(undefined);
            }
            json(
              remoteSettled && !unconfirmed
                ? {
                    state: "settled",
                    receipt: { providerId, operationId, revision: 1 },
                    outcome: "cancelled",
                    value: null,
                  }
                : { state: "running", operationId },
            );
          }
        } else {
          json({ value: 1 });
        }
      };
      void handler().catch(() => res.destroy());
    },
  );
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `https://127.0.0.1:${address.port}`;
  const agent = new Agent({ keepAlive: true, maxSockets: 2 });
  const call = (path: string, options = {}) =>
    boundedHttps({
      url: new URL(path, origin),
      ca,
      token: "a".repeat(32),
      method: "GET",
      maxBytes: 65536,
      signal: new AbortController().signal,
      deadline: systemClock.now() + 1000,
      clock: systemClock,
      agent,
      ...options,
    });
  const context = (id: string, signal: AbortSignal, duration = 1000) => ({
    ...callContext({
      requestId: id,
      operationId: id,
      tenantId: "tenant-1",
      kind: "group",
      deadlineAtMs: systemClock.now() + duration,
      clock: systemClock,
      signal,
    }),
    async acquired() {
      /* Wire fixtures do not qualify durable authority or provider restart. */
    },
  });
  try {
    assert.deepEqual(await call("/gzip"), { text: "x".repeat(40000) });
    await assert.rejects(call("/oversized"), /RESPONSE_LIMIT/u);
    await assert.rejects(call("/redirect"), /UPSTREAM_ERROR/u);
    await assert.rejects(
      call("/utf8"),
      (error: unknown) =>
        error instanceof SourceFailure &&
        error.message === "INVALID_RESULT" &&
        error.cause instanceof Error &&
        error.cause.message === "INVALID_JSON",
    );
    await assert.rejects(
      call("/server-failure"),
      (error: unknown) =>
        error instanceof SourceFailure &&
        error.category === "server" &&
        error.message === "UPSTREAM_ERROR",
    );
    // 429 speaks about the service, 400 about the request of the host.
    await assert.rejects(
      call("/overloaded"),
      (error: unknown) =>
        error instanceof SourceFailure &&
        error.category === "server" &&
        error.message === "UPSTREAM_ERROR" &&
        error.cause === undefined,
    );
    await assert.rejects(
      call("/rejected"),
      (error: unknown) =>
        error instanceof SourceFailure &&
        error.category === "rejected" &&
        error.message === "UPSTREAM_ERROR" &&
        error.cause instanceof Error &&
        error.cause.message === "HTTP 400",
    );
    const before = requests;
    const foreign = await guardProfile("pg18");
    const foreignCa = await readFile(join(foreign.directory, "ca.crt"), "utf8");
    await assert.rejects(
      call("/", { ca: foreignCa }),
      (error: unknown) =>
        isHttpsNotDispatchedFailure(error) && error.message.includes("UPSTREAM_ERROR"),
    );
    assert.equal(requests, before);
    const localConfig = {
      id: "local",
      generation: randomUUID(),
      endpoint: `${origin}/local`,
      ca,
      token: "a".repeat(32),
      capacity: 2,
      rootReserve: 0,
      maxQueuedTasks: 2,
      maxDurationMs: 1000,
      maxBodyBytes: 65536,
      capacityScope: "local_io" as const,
    };
    const untrusted = new HttpSource({ ...localConfig, ca: foreignCa }, systemClock);
    try {
      await untrusted.verify();
      const unsent = untrusted.start(
        { value: 1 },
        context("bad-tls", new AbortController().signal),
      );
      await assert.rejects(unsent.result, /UPSTREAM_ERROR/u);
      assert.deepEqual(await unsent.settled, { state: "settled", unknownRemoteOutcomes: 0 });
      assert.equal(untrusted.snapshot().businessRequests, 0);
      assert.equal(requests, before);
    } finally {
      untrusted.close();
    }
    const local = new HttpSource(localConfig, systemClock);
    await local.verify();
    const controller = new AbortController();
    const operation = local.start({ value: 1 }, context("local", controller.signal));
    const rejected = assert.rejects(operation.result, /CANCELLED/u);
    const activeAtSettlement = operation.settled.then(() => local.snapshot().active);
    await localArrival.promise;
    assert.equal(local.snapshot().businessRequests, 1);
    controller.abort();
    await rejected;
    assert.deepEqual(await operation.settled, { state: "settled", unknownRemoteOutcomes: 1 });
    assert.equal(await activeAtSettlement, 0);
    assert.equal(local.snapshot().businessRequests, 1);
    assert.equal(localActive, 1);
    localRelease.resolve(undefined);
    await localFinished.promise;
    assert.equal(localActive, 0);
    local.close();
    const config = {
      id: "strict",
      generation: randomUUID(),
      endpoint: `${origin}/strict`,
      ca,
      token: "a".repeat(32),
      capacity: 2,
      rootReserve: 0,
      maxQueuedTasks: 2,
      maxDurationMs: 1000,
      maxBodyBytes: 65536,
      capacityScope: "local_and_remote" as const,
      providerId,
      conformanceDigest: digest,
      remoteDurationMs: 100,
      guardMs: 50,
    };
    const strict = new HttpSource(config, systemClock);
    await strict.verify();
    const beforeCancelled = requests;
    const cancelled = strict.start({ value: 1 }, context("pre-send", new AbortController().signal));
    cancelled.cancel(new TaskFailure("CANCELLED"));
    await assert.rejects(cancelled.result, /CANCELLED/u);
    assert.deepEqual(await cancelled.settled, { state: "settled", unknownRemoteOutcomes: 0 });
    assert.equal(strict.snapshot().businessRequests, 0);
    assert.equal(requests, beforeCancelled);
    assert.equal(strict.healthy(), true);
    const cancel = new AbortController();
    const owned = strict.start({ value: 1 }, context("strict", cancel.signal));
    const failed = assert.rejects(owned.result, /CANCELLED/u);
    let settled = false;
    void owned.settled.then(() => {
      settled = true;
    });
    await strictArrival.promise;
    assert.equal(strict.snapshot().businessRequests, 1);
    cancel.abort();
    await firstStatus.promise;
    assert.equal(remoteActive, 1);
    assert.equal(settled, false);
    assert.equal(cancels, 1);
    remoteActive = 0;
    remoteSettled = true;
    await failed;
    assert.equal((await owned.settled).state, "settled");
    assert.equal(strict.snapshot().businessRequests, 1);
    assert.equal(business, 1);
    assert.ok(probes >= 2);
    strict.close();
    unconfirmed = true;
    const unknown = new HttpSource({ ...config, generation: randomUUID() }, systemClock);
    await unknown.verify();
    const aborted = new AbortController();
    const debt = unknown.start({ value: 1 }, context("unknown", aborted.signal, 100));
    await unknownArrival.promise;
    aborted.abort();
    await assert.rejects(debt.result);
    assert.equal((await debt.settled).state, "debt");
    assert.equal(unknown.healthy(), false);
    assert.throws(() => unknown.close(), /HTTP_OPERATIONS_STILL_OWNED/u);
  } finally {
    localRelease.resolve(undefined);
    agent.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }),
    );
  }
});

for (const scenario of ["expired", "fresh", "header_expired"] as const) {
  void test(
    `real queued HTTPS ${scenario} preserves dispatch proof and fresh budget`,
    { timeout: 10000 },
    async (t) => {
      const profile = await guardProfile("pg17");
      const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
      const clock = new ManualClock();
      const entered = deferred<undefined>();
      const release = deferred<undefined>();
      const budgets: unknown[] = [];
      let arrivals = 0;
      const server = createServer(
        {
          cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
          key: await readFile(join(profile.directory, "server.key"), "utf8"),
        },
        (request, response) => {
          arrivals++;
          request.resume();
          const respond = () => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end("{}");
          };
          if (request.url === "/held") {
            entered.resolve(undefined);
            void release.promise.then(respond).catch(() => response.destroy());
          } else {
            budgets.push(request.headers["x-pqe-task-budget-ms"]);
            respond();
          }
        },
      );
      const sockets = new Set<Duplex>();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      t.after(async () => {
        release.resolve(undefined);
        agent.destroy();
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `https://127.0.0.1:${address.port}`;
      const shared = {
        ca,
        servername: "localhost",
        token: "a".repeat(32),
        method: "GET" as const,
        maxBytes: 1024,
        signal: new AbortController().signal,
        clock,
        agent,
      };
      const held = boundedHttps({ ...shared, url: new URL("/held", origin), deadline: 1000 });
      await entered.promise;
      const queued = boundedHttps({
        ...shared,
        url: new URL("/queued", origin),
        deadline: 450,
        dispatchDeadline: 200,
        headersAtDispatch() {
          if (scenario === "header_expired") {
            clock.value++;
          }
          return { "x-pqe-task-budget-ms": String(Math.max(0, 200 - clock.now())) };
        },
      });
      assert.equal(
        Object.values(agent.requests).reduce((sum, requests) => sum + (requests?.length ?? 0), 0),
        1,
      );
      if (scenario === "expired") {
        const rejected = assert.rejects(queued, isHttpsNotDispatchedFailure);
        clock.advance(200);
        assert.equal(arrivals, 1);
        release.resolve(undefined);
        await held;
        await rejected;
        assert.equal(arrivals, 1);
      } else if (scenario === "header_expired") {
        const rejected = assert.rejects(queued, isHttpsNotDispatchedFailure);
        clock.value = 199;
        release.resolve(undefined);
        await held;
        await rejected;
        assert.equal(arrivals, 1);
      } else {
        clock.value = 199;
        release.resolve(undefined);
        await held;
        await queued;
        assert.equal(arrivals, 2);
        assert.deepEqual(budgets, ["1"]);
      }
    },
  );
}

void test(
  "real TLS handshake completing after cutoff emits no HTTP request even when timers are late",
  { timeout: 10000 },
  async (t) => {
    const profile = await guardProfile("pg17");
    const clock = new ManualClock();
    const entered = deferred<undefined>();
    const release = deferred<undefined>();
    const sockets = new Set<Duplex>();
    let arrivals = 0;
    const server = createServer(
      {
        cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
        key: await readFile(join(profile.directory, "server.key"), "utf8"),
      },
      (_request, response) => {
        arrivals++;
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      },
    );
    const own = (socket: Duplex) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    };
    server.on("connection", own);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const target = server.address();
    assert.ok(target && typeof target === "object");
    const proxy = createTcpServer((client) => {
      own(client);
      client.pause();
      entered.resolve(undefined);
      void release.promise
        .then(() => {
          const upstream = connectTcp(target.port, "127.0.0.1");
          own(upstream);
          upstream.on("error", () => client.destroy());
          client.on("error", () => upstream.destroy());
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        })
        .catch(() => client.destroy());
    });
    const agent = new Agent({ maxSockets: 1 });
    t.after(async () => {
      release.resolve(undefined);
      agent.destroy();
      for (const socket of sockets) {
        socket.destroy();
      }
      await Promise.all([
        new Promise<void>((resolve) => proxy.close(() => resolve())),
        new Promise<void>((resolve) => server.close(() => resolve())),
      ]);
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", resolve);
    });
    const address = proxy.address();
    assert.ok(address && typeof address === "object");
    const pending = boundedHttps({
      url: new URL(`https://127.0.0.1:${address.port}/never-dispatched`),
      ca: await readFile(join(profile.directory, "ca.crt"), "utf8"),
      servername: "localhost",
      token: "a".repeat(32),
      method: "GET",
      maxBytes: 1024,
      signal: new AbortController().signal,
      deadline: 450,
      dispatchDeadline: 200,
      clock,
      agent,
    });
    const rejected = assert.rejects(pending, isHttpsNotDispatchedFailure);
    await entered.promise;
    clock.value = 200;
    release.resolve(undefined);
    await rejected;
    assert.equal(arrivals, 0);
    assert.equal(
      isHttpsNotDispatchedFailure(new SourceFailure("transport", "UPSTREAM_TIMEOUT")),
      false,
    );
  },
);

for (const enabled of [false, true]) {
  void test(
    `real control HTTPS ${enabled ? "enabled" : "default"} metadata policy preserves one owned work invocation`,
    { timeout: 10000 },
    async () => {
      const profile = await guardProfile("pg17");
      const clock = new ManualClock();
      const credential = "c".repeat(64);
      const binding = {
        generation: randomUUID(),
        runtimeId: "owned-metadata-redispatch",
        containerId: "a".repeat(64),
        artifactHash: "b".repeat(64),
        bootId: randomUUID(),
      };
      const attempts = new Map<string, ControlCommand[]>();
      let workCalls = 0;
      let lookups = 0;
      const endpoint: ControlEndpoint = {
        ready: true,
        async dispatch(command, suppliedCredential) {
          assert.equal(suppliedCredential, credential);

          if (command.kind === "boot") {
            return {
              commandId: command.commandId,
              ok: true,
              value: { ...binding, allocations: [{ serverId: profile.id, units: 13 }] },
            };
          }

          const previous = attempts.get(command.kind) ?? [];
          previous.push(command);
          attempts.set(command.kind, previous);

          if (previous.length === 1) {
            clock.advance(20);

            return {
              commandId: command.commandId,
              ok: false,
              disposition: "not_started",
              code: "OVERLOADED",
            };
          }

          assert.equal(previous.length, 2);
          assert.deepEqual(command, previous[0]);
          assert.equal(
            createHash("sha256").update(JSON.stringify(command)).digest("hex"),
            createHash("sha256").update(JSON.stringify(previous[0])).digest("hex"),
          );

          if (command.kind === "begin" || command.kind === "begin_registered") {
            const { generation, operationId, sourceId } = command.body;

            return {
              commandId: command.commandId,
              ok: true,
              value: { generation, operationId, sourceId },
            };
          }

          return { commandId: command.commandId, ok: true, value: { committed: true } };
        },
        async lookup() {
          lookups++;

          return null;
        },
      };
      const server = new ControlServer(endpoint, clock, {
        cert: await readFile(join(profile.directory, "server.crt"), "utf8"),
        key: await readFile(join(profile.directory, "server.key"), "utf8"),
      });
      await server.listen("127.0.0.1", 0);
      const address = server.server.address();
      assert.ok(address && typeof address === "object");
      const authority = new AuthorityClient({
        endpoint: `https://127.0.0.1:${address.port}`,
        servername: "localhost",
        ca: await readFile(join(profile.directory, "ca.crt"), "utf8"),
        credential,
        binding,
        clock,
        ...(enabled ? { metadataRedispatch: "once_after_not_started" as const } : {}),
      });
      const physical = new PhysicalOperations(authority, clock, binding.generation);

      try {
        await authority.verify();
        const result = await physical.run("data", "startup", 200, async (context) => {
          workCalls++;
          await context.acquired({
            serverId: profile.id,
            generation: binding.generation,
            operation: "controlled-HTTPS-work",
          });

          return { state: "settled", value: "ready" };
        });

        assert.equal(result.state, "settled");
        assert.equal("error" in result, !enabled);
        assert.equal(workCalls, enabled ? 1 : 0);
        assert.equal(lookups, 0);
        assert.equal(authority.metadataDispatches().redispatchAttempts, enabled ? 3 : 0);
        assert.equal(authority.metadataDispatches().controlAttempts, enabled ? 7 : 2);
        assert.deepEqual(physical.snapshot(), { active: 0, debt: 0 });
        assert.equal(authority.healthy(), true);
        await setImmediate();
        assert.deepEqual(server.diagnostics().queues, {
          envelopes: { active: 0, queued: 0 },
          readers: { active: 0, queued: 0 },
          operations: { active: 0, queued: 0 },
        });
      } finally {
        try {
          authority.close();
        } finally {
          server.server.closeAllConnections();
          await server.close();
        }
      }
    },
  );
}
