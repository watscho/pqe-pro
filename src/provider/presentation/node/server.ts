import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { CooperativeProvider } from "../../application/provider.ts";
import type { Clock } from "../../../execution/application/ports.ts";
import { FairAdmission } from "../../../execution/application/admission.ts";
import { boundary } from "../../../execution/application/task-boundary.ts";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
import { dispatchSchema } from "../../domain/model.ts";

async function completeEmptyGet(request: IncomingMessage, signal: AbortSignal): Promise<void> {
  const abort = () => request.destroy();
  signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const chunk of request) {
      if (!Buffer.isBuffer(chunk) || chunk.byteLength !== 0) {
        throw new Error("INVALID_PROVIDER_GET_BODY");
      }
    }
    if (signal.aborted || !request.complete) {
      throw new Error("PROVIDER_PREPARATION_TIMEOUT");
    }
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class ProviderServer {
  readonly server: Server;
  #provider: CooperativeProvider;
  #clock: Clock;
  #tokenHash: Buffer;
  #preparations: FairAdmission;
  #handlers = new Set<Promise<void>>();
  #draining = false;
  constructor(
    provider: CooperativeProvider,
    clock: Clock,
    tls: { readonly cert: string; readonly key: string },
    credential: string,
  ) {
    if (credential.length < 32 || credential.length > 256) {
      throw new Error("INVALID_PROVIDER_CREDENTIAL");
    }
    this.#provider = provider;
    this.#clock = clock;
    this.#tokenHash = createHash("sha256").update(credential).digest();
    this.#preparations = new FairAdmission(32, 0, 0, clock);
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
        const receivedAt = clock.now();
        const handler = this.#handle(req, res, receivedAt);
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
  async #handle(req: IncomingMessage, res: ServerResponse, receivedAt: number): Promise<void> {
    const json = (value: unknown, status = 200) => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(value));
      }
    };
    // Caller faults are 400 or 401, so the worker never counts them as provider 5xx.
    const invalid = () => {
      json({ error: "INVALID_REQUEST" }, 400);
    };
    const task = boundary(
      this.#clock,
      receivedAt + 200,
      new AbortController().signal,
      "PROVIDER_PREPARATION_TIMEOUT",
    );
    let lease;
    try {
      if (req.method === "GET") {
        if (
          req.headers["content-encoding"] !== undefined ||
          req.headers["transfer-encoding"] !== undefined ||
          ![undefined, "0"].includes(req.headers["content-length"])
        ) {
          invalid();
          return;
        }

        try {
          await completeEmptyGet(req, task.signal);
        } catch (error) {
          if (task.signal.aborted) {
            throw error;
          }

          invalid();
          return;
        }
      }
      if (req.method === "GET" && req.url === "/live") {
        json({ live: true });
        return;
      }
      if (req.method === "GET" && req.url === "/ready") {
        json(
          { ready: !this.#draining && this.#provider.ready },
          !this.#draining && this.#provider.ready ? 200 : 503,
        );
        return;
      }
      if (this.#draining) {
        json({ error: "PROVIDER_DRAINING" }, 503);
        return;
      }
      lease = await this.#preparations.acquire({
        tenant: "provider",
        root: true,
        deadline: receivedAt + 200,
        signal: task.signal,
      });
      const header = z
        .string()
        .max(263)
        .regex(/^Bearer .+$/u)
        .safeParse(req.headers.authorization);
      if (
        !header.success ||
        !timingSafeEqual(
          createHash("sha256").update(header.data.slice(7)).digest(),
          this.#tokenHash,
        )
      ) {
        json({ error: "UNAUTHORIZED" }, 401);
        return;
      }
      if (req.method === "GET" && req.url === "/v1/capabilities") {
        json(this.#provider.capabilities());
        return;
      }
      const match = /^\/v1\/operations\/([a-f0-9]{64})(\/cancel)?$/u.exec(req.url ?? "");
      const operationId = match?.[1];
      if (!operationId) {
        json({ error: "UNKNOWN_OPERATION" }, 404);
        return;
      }
      if (req.method === "GET" && !match[2]) {
        // The store call is bounded by its own pool; the preparation slot covers only the request.
        lease.release();
        lease = undefined;
        task.dispose();
        json(await this.#provider.status(operationId));
        return;
      }
      if (
        req.method !== "POST" ||
        req.headers["content-type"] !== "application/json" ||
        req.headers["content-encoding"]
      ) {
        invalid();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      const abort = () => {
        req.destroy();
      };
      task.signal.addEventListener("abort", abort, { once: true });
      let raw: unknown;
      try {
        for await (const chunk of req) {
          if (!Buffer.isBuffer(chunk)) {
            throw new Error("INVALID_CHUNK");
          }
          bytes += chunk.byteLength;
          if (bytes > 16384) {
            throw new Error("PROVIDER_BODY_LIMIT");
          }
          chunks.push(chunk);
        }
        raw = parseBoundedJson(
          new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)),
          { maxDepth: 12, maxKeys: 4096, maxArrayItems: 200 },
        );
      } catch (error) {
        if (task.signal.aborted) {
          throw error;
        }

        invalid();
        return;
      } finally {
        task.signal.removeEventListener("abort", abort);
      }
      if (task.signal.aborted) {
        throw new Error("PROVIDER_PREPARATION_TIMEOUT");
      }
      if (match[2]) {
        const body = z
          .strictObject({ operationId: z.literal(operationId), generation: z.uuid() })
          .safeParse(raw);
        if (!body.success) {
          invalid();
          return;
        }

        lease.release();
        lease = undefined;
        task.dispose();
        json(await this.#provider.cancel(operationId, body.data.generation));
      } else {
        const body = dispatchSchema.safeParse(raw);
        if (!body.success || body.data.operationId !== operationId) {
          invalid();
          return;
        }

        lease.release();
        lease = undefined;
        task.dispose();
        json(await this.#provider.dispatch(raw, receivedAt));
      }
    } catch {
      json({ error: "PROVIDER_UNAVAILABLE" }, 503);
    } finally {
      task.dispose();
      lease?.release();
      if (!req.complete) {
        req.destroy();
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
    this.#preparations.drain();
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
    const drain = async () => {
      try {
        await this.#provider.drain();
      } finally {
        await Promise.allSettled([...this.#handlers]);
        this.server.closeIdleConnections();
      }
    };
    const [jobs, listener] = await Promise.allSettled([drain(), closed]);
    if (jobs.status === "rejected") {
      throw jobs.reason;
    }
    if (listener.status === "rejected") {
      throw listener.reason;
    }
  }
}
