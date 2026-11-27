import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { cpuUsage } from "node:process";
import { z } from "zod";
import {
  controlCommandSchema,
  outcomeLookupSchema,
  operationReceiptSchema,
} from "../../domain/control-contracts.ts";
import { authorityErrorCodeSchema } from "../../application/authority-error.ts";
import type { ControlEndpoint } from "../../application/coordination-service.ts";
import { FairAdmission } from "../../application/admission.ts";
import { isOwnershipBookkeeping } from "../../application/control-admission.ts";
import type { Clock } from "../../application/ports.ts";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
import { boundary } from "../../application/task-boundary.ts";
import { ControlAdmissionDiagnostics } from "./control-admission-diagnostic.ts";
import {
  ControlResponseMilestones,
  type ControlResponseMilestonesSnapshot,
} from "./control-response-milestones.ts";
import {
  controlTaskBudgetHeader,
  parseControlTaskBudget,
} from "../../infrastructure/http/control-budget.ts";

const commandIdSchema = z.uuid();
const authorizationHeaderSchema = z.string().regex(/^Bearer [a-f0-9]{64}$/u);
const activeControlRequests = 2;
const queuedControlRequests = 16;

function processCpuMicroseconds(): number {
  const usage = cpuUsage();

  return usage.user + usage.system;
}

const registeredReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: operationReceiptSchema }),
  z.strictObject({
    ok: z.literal(false),
    disposition: z.enum(["not_started", "uncertain"]),
    code: authorityErrorCodeSchema,
  }),
]);

function parseEnvelope(path: string | undefined, raw: unknown, id: string) {
  if (path === "/v1/lookup") {
    return { kind: "lookup" as const, body: outcomeLookupSchema.parse(raw) };
  }

  const command = controlCommandSchema.parse(raw);
  if (command.commandId !== id) {
    throw new Error("CONTROL_COMMAND_ID_MISMATCH");
  }

  return { kind: "command" as const, command };
}

async function completeEmptyGet(request: IncomingMessage, signal: AbortSignal): Promise<void> {
  const abort = () => request.destroy();
  signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const chunk of request) {
      if (!Buffer.isBuffer(chunk) || chunk.byteLength !== 0) {
        throw new Error("INVALID_CONTROL_GET_BODY");
      }
    }
    if (signal.aborted || !request.complete) {
      throw new Error("CONTROL_READ_TIMEOUT");
    }
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function readBody(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const abort = () => {
    request.destroy();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (
      request.headers["content-encoding"] ||
      request.headers["content-type"] !== "application/json"
    ) {
      throw new Error("INVALID_CONTROL_CONTENT_TYPE");
    }
    for await (const chunk of request) {
      if (!Buffer.isBuffer(chunk)) {
        throw new Error("INVALID_CONTROL_CHUNK");
      }
      bytes += chunk.byteLength;
      if (bytes > 16384) {
        throw new Error("CONTROL_BODY_LIMIT");
      }
      chunks.push(chunk);
    }
    if (signal.aborted) {
      throw new Error("CONTROL_READ_TIMEOUT");
    }
    return parseBoundedJson(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)),
      { maxDepth: 8, maxKeys: 256, maxArrayItems: 64 },
    );
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
export class ControlServer {
  readonly server: Server;
  #service: ControlEndpoint;
  #clock: Clock;
  #envelopes: FairAdmission;
  #readers: FairAdmission;
  #gate: FairAdmission;
  #handlers = new Set<Promise<void>>();
  #admissionDiagnostics = new ControlAdmissionDiagnostics();
  #draining = false;
  constructor(
    service: ControlEndpoint,
    clock: Clock,
    tls: { readonly cert: string; readonly key: string },
  ) {
    this.#service = service;
    this.#clock = clock;
    this.#envelopes = new FairAdmission(activeControlRequests + queuedControlRequests, 0, 0, clock);
    this.#readers = new FairAdmission(activeControlRequests, queuedControlRequests, 0, clock);
    this.#gate = new FairAdmission(
      activeControlRequests,
      queuedControlRequests,
      1,
      clock,
      "root_priority",
    );
    this.server = createServer(
      {
        cert: tls.cert,
        key: tls.key,
        minVersion: "TLSv1.2",
        handshakeTimeout: 1000,
        maxHeaderSize: 8192,
        highWaterMark: 16384,
        connectionsCheckingInterval: 250,
      },
      (req, res) => {
        const handler = this.#handle(req, res);
        this.#handlers.add(handler);
        void handler.then(
          () => {
            this.#handlers.delete(handler);
          },
          () => {
            this.#handlers.delete(handler);
            res.destroy();
          },
        );
      },
    );
    this.server.maxConnections = 64;
    this.server.maxRequestsPerSocket = 32;
    this.server.headersTimeout = 2000;
    this.server.requestTimeout = 3000;
    this.server.keepAliveTimeout = 5000;
    this.server.setTimeout(2000, (socket) => socket.destroy());
    this.server.on("clientError", (_error, socket) => socket.destroy());
  }
  #queues() {
    return {
      envelopes: { active: this.#envelopes.active, queued: this.#envelopes.queued },
      readers: { active: this.#readers.active, queued: this.#readers.queued },
      operations: { active: this.#gate.active, queued: this.#gate.queued },
    };
  }
  diagnostics() {
    return this.#admissionDiagnostics.snapshot(this.#queues());
  }
  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const receivedAt = this.#clock.now();
    const serverDeadline = receivedAt + 150;
    const header = request.headers["x-pqe-command-id"];
    const parsedId = commandIdSchema.safeParse(header);
    const id = parsedId.success ? parsedId.data : null;
    const responseOwner = {};
    const responseMilestones =
      id === null
        ? undefined
        : new ControlResponseMilestones(
            this.#clock,
            receivedAt,
            (value) => this.#admissionDiagnostics.response(responseOwner, value),
            processCpuMicroseconds,
          );
    const responseFinished = () => responseMilestones?.mark("finishMs");
    const responseClosed = () => {
      response.removeListener("finish", responseFinished);
      response.removeListener("close", responseClosed);
      responseMilestones?.mark("closeMs");
    };
    if (responseMilestones) {
      response.once("finish", responseFinished);
      response.once("close", responseClosed);
    }

    const send = (
      value: unknown,
      status = 200,
      disposition: ControlResponseMilestonesSnapshot["replyDisposition"] = "other",
    ) => {
      const skipped = response.destroyed || response.writableEnded;
      responseMilestones?.send(disposition, skipped);
      if (!skipped) {
        response.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(value));
      }
    };
    const task = boundary(
      this.#clock,
      serverDeadline,
      new AbortController().signal,
      "CONTROL_ADMISSION_TIMEOUT",
    );
    let envelopeLease;
    let readerLease;
    let lease;
    let dispatched = false;
    let timingScope: { readonly kind: string; readonly operationId: string | null } | undefined;
    let operationAdmissionStarted: number | undefined;
    let operationAdmittedAt: number | undefined;
    let activeAtQueue = 0;
    let queuedAtQueue = 0;
    let operationDispatched = false;
    try {
      if (request.method === "GET") {
        if (
          request.headers["content-encoding"] !== undefined ||
          request.headers["transfer-encoding"] !== undefined ||
          ![undefined, "0"].includes(request.headers["content-length"])
        ) {
          throw new Error("INVALID_CONTROL_GET_BODY");
        }
        await completeEmptyGet(request, task.signal);
      }
      if (request.method === "GET" && request.url === "/live") {
        send({ live: true });
        return;
      }
      if (request.method === "GET" && request.url === "/ready") {
        send(
          { ready: !this.#draining && this.#service.ready },
          !this.#draining && this.#service.ready ? 200 : 503,
        );
        return;
      }
      if (
        this.#draining ||
        !id ||
        request.method !== "POST" ||
        !["/v1/control", "/v1/lookup"].includes(request.url ?? "")
      ) {
        send({ error: "CONTROL_REJECTED" }, 400);
        return;
      }
      let admissionStage: "envelope" | "reader" = "envelope";
      let admissionStarted = this.#clock.now();

      try {
        envelopeLease = await this.#envelopes.acquire({
          tenant: "control",
          root: true,
          deadline: Math.min(this.#clock.now() + 100, serverDeadline),
          signal: task.signal,
        });
        admissionStage = "reader";
        admissionStarted = this.#clock.now();
        readerLease = await this.#readers.acquire({
          tenant: "control",
          root: true,
          deadline: Math.min(this.#clock.now() + 100, serverDeadline),
          signal: task.signal,
        });
      } catch {
        this.#admissionDiagnostics.rejected(
          admissionStage,
          this.#clock.now() - admissionStarted,
          this.#queues(),
        );
        send(
          { commandId: id, ok: false, disposition: "not_started", code: "OVERLOADED" },
          200,
          "not_started",
        );
        return;
      }

      const credential = authorizationHeaderSchema.parse(request.headers.authorization).slice(7);

      const raw = await readBody(request, task.signal);

      const budget = parseControlTaskBudget(request.headers[controlTaskBudgetHeader]);
      const remoteDeadline = budget === undefined ? undefined : receivedAt + budget;
      const dispatchDeadline = Math.min(serverDeadline, remoteDeadline ?? serverDeadline);
      const envelope = parseEnvelope(request.url, raw, id);
      if (envelope.kind === "lookup") {
        timingScope = { kind: "lookup", operationId: null };
      } else {
        const command = envelope.command;
        let operationId: string | null = null;

        if (command.kind === "begin" || command.kind === "begin_registered") {
          operationId = command.body.operationId;
        } else if (command.kind === "acquired" || command.kind === "settle") {
          operationId = command.body.receipt.operationId;
        }

        timingScope = { kind: command.kind, operationId };
      }

      const ownsOrRecoversOperation =
        envelope.kind === "lookup" || isOwnershipBookkeeping(envelope.command);
      operationAdmissionStarted = this.#clock.now();
      activeAtQueue = this.#gate.active;
      queuedAtQueue = this.#gate.queued;

      // A looser remote budget must not postpone this queue's earlier hard expiry.
      const admission = this.#gate.acquire({
        tenant: "control",
        root: ownsOrRecoversOperation,
        deadline: Math.min(this.#clock.now() + 100, dispatchDeadline),
        signal: task.signal,
      });

      // The operation queue owns the bounded parsed envelope before its reader is released.
      readerLease.release();
      readerLease = undefined;

      try {
        lease = await admission;
        operationAdmittedAt = this.#clock.now();
      } catch {
        this.#admissionDiagnostics.rejected(
          "operation",
          this.#clock.now() - operationAdmissionStarted,
          this.#queues(),
        );
        send(
          { commandId: id, ok: false, disposition: "not_started", code: "OVERLOADED" },
          200,
          "not_started",
        );
        return;
      }

      if (task.signal.aborted || this.#clock.now() >= dispatchDeadline) {
        this.#admissionDiagnostics.rejected(
          "operation",
          this.#clock.now() - operationAdmissionStarted,
          this.#queues(),
        );
        send(
          { commandId: id, ok: false, disposition: "not_started", code: "OVERLOADED" },
          200,
          "not_started",
        );
        return;
      }

      operationDispatched = true;

      if (envelope.kind === "lookup") {
        const value = await this.#service.lookup(envelope.body, credential);
        send({ commandId: id, found: value !== null, value }, 200, "lookup");
      } else {
        dispatched = true;
        const dispatchStarted = this.#clock.now();
        const result = await this.#service.dispatch(envelope.command, credential, {
          clock: this.#clock,
          deadlineAtMs: dispatchDeadline,
          signal: task.signal,
        });

        if (!result.ok && result.code === "OVERLOADED") {
          this.#admissionDiagnostics.rejected(
            "dispatch",
            this.#clock.now() - dispatchStarted,
            this.#queues(),
          );
        }

        if (envelope.command.kind === "begin_registered") {
          const reply = registeredReplySchema.parse(result);
          const expected = envelope.command.body;

          if (
            reply.ok &&
            (reply.value.generation !== expected.generation ||
              reply.value.operationId !== expected.operationId ||
              reply.value.sourceId !== expected.sourceId)
          ) {
            throw new Error("REGISTERED_OPERATION_REPLY_MISMATCH");
          }

          send({ commandId: id, ...reply }, 200, reply.ok ? "committed" : reply.disposition);
        } else {
          send({ commandId: id, ...result }, 200, result.ok ? "committed" : result.disposition);
        }
      }
    } catch {
      send(
        {
          commandId: id,
          ok: false,
          disposition: dispatched ? "uncertain" : "not_started",
          code: "CONTROL_REJECTED",
        },
        200,
        dispatched ? "uncertain" : "not_started",
      );
    } finally {
      try {
        if (timingScope && operationAdmissionStarted !== undefined) {
          const finishedAt = this.#clock.now();
          const admittedAt = operationAdmittedAt ?? finishedAt;

          responseMilestones?.mark("handlerFinishedMs", finishedAt);
          const responseTiming = responseMilestones?.snapshot();
          this.#admissionDiagnostics.operation(
            {
              ...timingScope,
              ...(id ? { commandId: id } : {}),
              ...(responseTiming ? { response: responseTiming } : {}),
              envelopeMs: operationAdmissionStarted - receivedAt,
              queueMs: admittedAt - operationAdmissionStarted,
              dispatchMs: finishedAt - admittedAt,
              totalMs: finishedAt - receivedAt,
              activeAtQueue,
              queuedAtQueue,
              dispatched: operationDispatched,
            },
            responseOwner,
          );
        }
      } catch {
        // Observation failure never bypasses the original cleanup and release path.
      }

      task.dispose();
      lease?.release();
      readerLease?.release();
      envelopeLease?.release();
      if (!request.complete) {
        request.destroy();
      }
    }
  }
  async listen(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.removeListener("error", reject);
        resolve();
      });
    });
  }
  async close(): Promise<void> {
    this.#draining = true;
    this.#envelopes.drain();
    this.#readers.drain();
    this.#gate.drain();
    const closed = new Promise<void>((resolve, reject) =>
      this.server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }),
    );
    this.server.closeIdleConnections();
    await Promise.all([...this.#handlers]);
    this.server.closeIdleConnections();
    await closed;
  }
}
