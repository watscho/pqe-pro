import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import https, { Agent } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { TLSSocket } from "node:tls";
import { Socket } from "node:net";
import { z } from "zod";
import { AuthorityClient } from "../src/execution/infrastructure/coordination/client.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import type { Clock } from "../src/execution/application/ports.ts";
import type { OperationReceipt } from "../src/execution/application/generic-contracts.ts";
import {
  controlCommandSchema,
  outcomeLookupSchema,
  type ControlCommand,
} from "../src/execution/domain/control-contracts.ts";
import { controlTaskBudgetHeader } from "../src/execution/infrastructure/http/control-budget.ts";

export const generation = "11111111-1111-4111-8111-111111111111";
export const serverId = "22222222-2222-4222-8222-222222222222";
const ca = "test CA: HTTPS is replaced before request construction";
export const binding = {
  generation,
  runtimeId: "owned-runtime",
  containerId: "a".repeat(64),
  artifactHash: "b".repeat(64),
  bootId: "33333333-3333-4333-8333-333333333333",
};

export class FakeRequest extends EventEmitter {
  #closed = false;
  writableFinished = false;
  readonly headers = new Map<string, string>();
  readonly socket = new TLSSocket(new Socket());
  #dispatch: (body: unknown, request: FakeRequest) => void;
  constructor(dispatch: (body: unknown, request: FakeRequest) => void, tlsReady = true) {
    super();
    this.#dispatch = dispatch;
    this.socket.authorized = tlsReady;
    this.once("close", () => this.socket.destroy());
    queueMicrotask(() => {
      this.emit("socket", this.socket);
      if (this.socket.authorized) {
        this.socket.emit("secureConnect");
      }
    });
  }
  setHeader(name: string, value: string): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }
  get destroyed(): boolean {
    return this.#closed;
  }
  end(body: unknown) {
    assert.ok(Buffer.isBuffer(body));
    const input: unknown = JSON.parse(body.toString("utf8"));
    queueMicrotask(() => {
      if (this.#closed) {
        return;
      }

      this.writableFinished = true;
      this.emit("finish");
      this.#dispatch(input, this);
    });
  }
  respond(value: unknown, statusCode = 200) {
    this.respondRaw(Buffer.from(JSON.stringify(value)), statusCode);
  }
  respondRaw(body: Buffer, statusCode = 200) {
    if (this.#closed) {
      return;
    }
    const response = Object.assign(new PassThrough(), {
      statusCode,
      headers: { "content-type": "application/json" },
      complete: true,
    });
    response.once("end", () => this.destroy());
    this.emit("response", response);
    if (!response.destroyed) {
      response.end(body);
    }
  }
  destroy() {
    if (!this.#closed) {
      this.#closed = true;
      queueMicrotask(() => this.emit("close"));
    }
    return this;
  }
}

type ReplyMode =
  | "success"
  | "pending"
  | "lost"
  | "server"
  | "rejected"
  | "malformed"
  | "invalid_json"
  | "mismatched_reply"
  | "uncertain_reply";
type AcquisitionMode = ReplyMode | "STALE_AUTHORITY_EPOCH" | "GENERATION_FENCED";
type LookupMode = Exclude<ReplyMode, "success" | "uncertain_reply"> | "missing" | "found";

export async function fixture(
  t: TestContext,
  fixtureOptions: {
    registeredBorrow?: boolean;
    metadataRedispatch?: boolean;
    onControl?: (command: ControlCommand, request: FakeRequest) => boolean;
    registeredMode?: "lost" | "not_started";
    registeredReceiptReply?: unknown;
    beginMode?: "lost";
    beginReceiptReply?: unknown;
  } = {},
) {
  let now = 0;
  const timers = new Map<() => void, number>();
  const clock: Clock = {
    now: () => now,
    schedule(callback, delay) {
      timers.set(callback, now + delay);
      return () => {
        timers.delete(callback);
      };
    },
  };
  const advance = (milliseconds: number) => {
    now += milliseconds;
    for (const [callback, due] of [...timers]) {
      if (due <= now) {
        timers.delete(callback);
        callback();
      }
    }
  };
  const requests: {
    path: string;
    kind: string;
    commandId: string;
    atMs: number;
    budget: string;
  }[] = [];
  const lookupInputs: z.infer<typeof outcomeLookupSchema>[] = [];
  const registeredInputs: Extract<ControlCommand, { kind: "begin_registered" }>[] = [];
  const beginInputs: Extract<ControlCommand, { kind: "begin" }>[] = [];
  let registeredReceipt: OperationReceipt | undefined;
  let beginReceipt: OperationReceipt | undefined;
  const agents = new Set<Agent>();
  const openRequests = new Set<FakeRequest>();
  let mode: AcquisitionMode = "success";
  let settlementMode: ReplyMode = "success";
  let lookupMode: LookupMode = "missing";
  let pending: { request: FakeRequest; commandId: string } | undefined;
  let pendingLookup: { request: FakeRequest; commandId: string } | undefined;
  let holdBegins = false;
  let tlsReady = true;
  const pendingBegins: {
    request: FakeRequest;
    command: Extract<ControlCommand, { kind: "begin" | "begin_registered" }>;
  }[] = [];
  const replacement = t.mock.method(https, "request", (url: unknown, options: unknown) => {
    assert.ok(url instanceof URL);
    const transport = z
      .object({
        ca: z.literal(ca),
        servername: z.literal("localhost"),
        rejectUnauthorized: z.literal(true),
        minVersion: z.literal("TLSv1.2"),
        agent: z.instanceof(Agent),
      })
      .parse(options);
    assert.equal(transport.agent.maxSockets, 2);
    assert.equal(transport.agent.maxTotalSockets, 2);
    agents.add(transport.agent);
    const request = new FakeRequest((input, ownedRequest) => {
      const taskBudget = z.string().parse(ownedRequest.headers.get(controlTaskBudgetHeader));
      if (url.pathname === "/v1/lookup") {
        lookupInputs.push(outcomeLookupSchema.parse(input));
        const headers = z
          .object({ headers: z.object({ "x-pqe-command-id": z.uuid() }) })
          .parse(options).headers;
        const commandId = headers["x-pqe-command-id"];
        requests.push({
          path: url.pathname,
          kind: "lookup",
          commandId,
          atMs: now,
          budget: taskBudget,
        });
        if (lookupMode === "pending") {
          pendingLookup = { request: ownedRequest, commandId };
          return;
        }
        if (lookupMode === "lost") {
          ownedRequest.destroy();
          return;
        }
        if (lookupMode === "server" || lookupMode === "rejected") {
          ownedRequest.respond(
            { private: "private-lookup-body" },
            lookupMode === "server" ? 503 : 403,
          );
          return;
        }
        if (lookupMode === "malformed") {
          ownedRequest.respond({ commandId, found: "private-lookup-body", value: null });
          return;
        }
        if (lookupMode === "invalid_json") {
          ownedRequest.respondRaw(Buffer.from('{"private-lookup-body":'));
          return;
        }
        if (lookupMode === "mismatched_reply") {
          ownedRequest.respond({
            commandId: "55555555-5555-4555-8555-555555555555",
            found: false,
            value: null,
          });
          return;
        }

        ownedRequest.respond({
          commandId,
          found: lookupMode === "found",
          value:
            lookupMode === "found"
              ? (registeredReceipt ?? beginReceipt ?? { committed: true })
              : null,
        });
        return;
      }
      const command = controlCommandSchema.parse(input);
      requests.push({
        path: url.pathname,
        kind: command.kind,
        commandId: command.commandId,
        atMs: now,
        budget: taskBudget,
      });
      if (fixtureOptions.onControl?.(command, ownedRequest)) {
        return;
      }

      const reply = (value: unknown) =>
        ownedRequest.respond({ commandId: command.commandId, ok: true, value });
      if (command.kind === "boot") {
        reply({ ...binding, allocations: [{ serverId, units: 13 }] });
      } else if (command.kind === "begin") {
        beginInputs.push(command);
        if (holdBegins) {
          pendingBegins.push({ request: ownedRequest, command });
          return;
        }

        const { generation, operationId, sourceId } = command.body;
        if (fixtureOptions.beginMode === "lost") {
          beginReceipt = { generation, operationId, sourceId };
          ownedRequest.destroy();
          return;
        }

        reply(
          "beginReceiptReply" in fixtureOptions
            ? fixtureOptions.beginReceiptReply
            : { generation, operationId, sourceId },
        );
      } else if (command.kind === "begin_registered") {
        registeredInputs.push(command);
        const { generation, sourceId, operationId } = command.body;
        registeredReceipt = { generation, sourceId, operationId };

        if (holdBegins) {
          pendingBegins.push({ request: ownedRequest, command });
          return;
        }

        if (fixtureOptions.registeredMode === "lost") {
          ownedRequest.destroy();
          return;
        }
        if (fixtureOptions.registeredMode === "not_started") {
          ownedRequest.respond({
            commandId: command.commandId,
            ok: false,
            disposition: "not_started",
            code: "OVERLOADED",
          });
          return;
        }

        reply(
          "registeredReceiptReply" in fixtureOptions
            ? fixtureOptions.registeredReceiptReply
            : registeredReceipt,
        );
      } else if (command.kind === "acquired" || command.kind === "settle") {
        const replyMode = command.kind === "acquired" ? mode : settlementMode;
        if (replyMode === "pending") {
          pending = { request: ownedRequest, commandId: command.commandId };
          return;
        }
        if (replyMode === "lost") {
          ownedRequest.destroy();
          return;
        }
        if (replyMode === "server" || replyMode === "rejected") {
          ownedRequest.respond({ private: "private-rpc-body" }, replyMode === "server" ? 503 : 403);
          return;
        }
        if (replyMode === "malformed") {
          ownedRequest.respond({ commandId: command.commandId, ok: "private-rpc-body" });
          return;
        }
        if (replyMode === "invalid_json") {
          ownedRequest.respondRaw(Buffer.from('{"private-rpc-body":'));
          return;
        }
        if (replyMode === "mismatched_reply") {
          ownedRequest.respond({
            commandId: "55555555-5555-4555-8555-555555555555",
            ok: true,
            value: { committed: true },
          });
          return;
        }
        if (replyMode === "uncertain_reply") {
          ownedRequest.respond({
            commandId: command.commandId,
            ok: false,
            disposition: "uncertain",
            code: "CONTROL_UNAVAILABLE",
          });
          return;
        }
        if (replyMode !== "success") {
          ownedRequest.respond({
            commandId: command.commandId,
            ok: false,
            disposition: "not_started",
            code: replyMode,
          });
          return;
        }

        reply({ committed: true });
      } else {
        reply({ committed: true });
      }
    }, tlsReady);
    openRequests.add(request);
    request.once("close", () => openRequests.delete(request));
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => {
    replacement.mock.restore();
    syncBuiltinESMExports();
    for (const request of openRequests) {
      request.destroy();
    }
    // Uncertain ownership deliberately forbids close(); only socket-free test agents are disposed.
    for (const agent of agents) {
      agent.destroy();
    }
  });
  const authority = new AuthorityClient({
    endpoint: "https://127.0.0.1:1",
    servername: "localhost",
    ca,
    credential: "c".repeat(64),
    binding,
    clock,
    ...(fixtureOptions.registeredBorrow ? { registeredBorrow: true } : {}),
    ...(fixtureOptions.metadataRedispatch
      ? { metadataRedispatch: "once_after_not_started" as const }
      : {}),
  });
  await authority.verify();
  const controller = new AbortController();
  const context = callContext({
    requestId: "owned-request",
    operationId: "owned-request:authorization",
    tenantId: "tenant-1",
    kind: "authorization",
    deadlineAtMs: 200,
    signal: controller.signal,
    clock,
  });
  const identity = {
    serverId,
    generation,
    database: "owned_test",
    role: "owned_reader",
    pid: 101,
    backendStart: "2026-10-27 00:00:00+00",
  };
  return {
    authority,
    clock,
    context,
    identity,
    controller,
    requests,
    lookupInputs,
    registeredInputs,
    beginInputs,
    timers,
    advance,
    elapseWithoutTimers(milliseconds: number) {
      now += milliseconds;
    },
    holdTls() {
      tlsReady = false;
    },
    releaseTls() {
      tlsReady = true;
      for (const request of openRequests) {
        if (!request.socket.authorized && !request.destroyed) {
          request.socket.authorized = true;
          request.socket.emit("secureConnect");
        }
      }
    },
    holdBegins() {
      holdBegins = true;
    },
    acknowledgeBegin(replyMode: "success" | "not_started" | "mismatched_reply" = "success") {
      const pendingBegin = pendingBegins.shift();
      assert.ok(pendingBegin);
      const { generation, operationId, sourceId } = pendingBegin.command.body;

      if (replyMode === "not_started") {
        pendingBegin.request.respond({
          commandId: pendingBegin.command.commandId,
          ok: false,
          disposition: "not_started",
          code: "OVERLOADED",
        });
        return;
      }

      pendingBegin.request.respond({
        commandId:
          replyMode === "mismatched_reply"
            ? "55555555-5555-4555-8555-555555555555"
            : pendingBegin.command.commandId,
        ok: true,
        value: { generation, operationId, sourceId },
      });
    },
    openRequests: () => openRequests.size,
    mode(value: AcquisitionMode) {
      mode = value;
    },
    settlementMode(value: ReplyMode) {
      settlementMode = value;
    },
    lookupMode(value: LookupMode) {
      lookupMode = value;
    },
    acknowledgeLookup(value: unknown = { committed: true }) {
      assert.ok(pendingLookup);
      pendingLookup.request.respond({
        commandId: pendingLookup.commandId,
        found: true,
        value,
      });
    },
    acknowledge() {
      assert.ok(pending);
      pending.request.respond({
        commandId: pending.commandId,
        ok: true,
        value: { committed: true },
      });
    },
  };
}
