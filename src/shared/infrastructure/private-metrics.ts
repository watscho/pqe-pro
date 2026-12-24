import { createServer, type Server } from "node:https";
import type { ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import * as z from "zod";

export const privateMetricsConfigSchema = z.strictObject({
  credential: z.string().regex(/^[a-f0-9]{64}$/u),
  listen: z.strictObject({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  }),
});

async function finish(response: ServerResponse, value: string, status: number, type: string) {
  const bytes = Buffer.from(value);
  if (bytes.byteLength > 131072 || response.destroyed) {
    throw new Error("PRIVATE_METRICS_BODY_UNAVAILABLE");
  }
  await new Promise<void>((resolve, reject) => {
    const dispose = () => {
      clearTimeout(timer);
      response.off("finish", complete);
      response.off("close", interrupted);
      response.off("error", interrupted);
    };
    const complete = () => {
      dispose();
      resolve();
    };
    const interrupted = () => {
      dispose();
      response.destroy();
      reject(new Error("PRIVATE_METRICS_TRANSPORT_CLOSED"));
    };
    const timer = setTimeout(interrupted, 1000);
    response.once("finish", complete);
    response.once("close", interrupted);
    response.once("error", interrupted);
    response.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      connection: "close",
    });
    response.end(bytes);
  });
}

/** One original SQL sample at a time on a separate private listener; bearer rejection performs no store I/O. */
export class PrivateMetricsServer {
  readonly server: Server;
  #pending = new Set<Promise<void>>();
  #sampling = false;
  #closing: Promise<void> | undefined;
  #draining = false;
  constructor(options: {
    readonly credential: string;
    readonly tls: { readonly cert: string; readonly key: string };
    readonly readDiagnostics?: () => Readonly<Record<string, unknown>>;
    readonly read: () => Promise<{
      readonly json: Readonly<Record<string, unknown>>;
      readonly prometheus: string;
    }>;
  }) {
    const secret = createHash("sha256")
      .update(
        z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .parse(options.credential),
      )
      .digest();
    this.server = createServer(
      {
        ...options.tls,
        minVersion: "TLSv1.2",
        handshakeTimeout: 1000,
        maxHeaderSize: 4096,
        highWaterMark: 16384,
        connectionsCheckingInterval: 250,
      },
      (request, response) => {
        if (this.#pending.size >= 16) {
          request.destroy();
          response.destroy();
          return;
        }
        const handler = (async () => {
          const json = (value: unknown, status: number) =>
            finish(response, JSON.stringify(value), status, "application/json");
          const authorization = request.headers.authorization;
          const presented = createHash("sha256")
            .update(authorization?.startsWith("Bearer ") ? authorization.slice(7) : "")
            .digest();
          if (!timingSafeEqual(secret, presented)) {
            response.setHeader("www-authenticate", "Bearer");
            await json({ code: "UNAUTHENTICATED" }, 401);
            return;
          }
          const diagnostic =
            request.url === "/diagnostics" && options.readDiagnostics !== undefined;
          if (
            request.method !== "GET" ||
            (!diagnostic && !["/metrics", "/metrics/prometheus"].includes(request.url ?? "")) ||
            request.headers["content-length"] ||
            request.headers["transfer-encoding"]
          ) {
            await json({ code: "METRICS_ROUTE_REJECTED" }, 404);
            return;
          }
          if (diagnostic && !this.#draining) {
            try {
              await json(options.readDiagnostics(), 200);
            } catch {
              if (!response.destroyed && !response.headersSent) {
                await json({ code: "DIAGNOSTICS_UNAVAILABLE" }, 503);
              }
            }
            return;
          }
          if (this.#draining || this.#sampling) {
            await json({ code: "METRICS_OVERLOADED" }, 503);
            return;
          }
          this.#sampling = true;
          try {
            const sample = await options.read();
            if (request.url === "/metrics") {
              await json(sample.json, 200);
            } else {
              await finish(
                response,
                sample.prometheus,
                200,
                "text/plain; version=0.0.4; charset=utf-8",
              );
            }
          } catch {
            if (!response.destroyed && !response.headersSent) {
              await json({ code: "METRICS_UNAVAILABLE" }, 503);
            }
          } finally {
            this.#sampling = false;
          }
        })();
        this.#pending.add(handler);
        void handler.then(
          () => {
            this.#pending.delete(handler);
          },
          () => {
            this.#pending.delete(handler);
            response.destroy();
          },
        );
      },
    );
    this.server.maxConnections = 8;
    this.server.maxRequestsPerSocket = 16;
    this.server.headersTimeout = 1000;
    this.server.requestTimeout = 1000;
    this.server.keepAliveTimeout = 1000;
    this.server.setTimeout(1000, (socket) => socket.destroy());
    this.server.on("clientError", (_error, socket) => socket.destroy());
  }
  async listen(host: string, port: number) {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
  }
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#draining = true;
      const closed = this.server.listening
        ? new Promise<void>((resolve, reject) => {
            this.server.close((error) => {
              if (error) {
                reject(error);
              } else {
                resolve();
              }
            });
          })
        : Promise.resolve();
      this.server.closeIdleConnections();
      await Promise.allSettled([...this.#pending]);
      this.server.closeAllConnections();
      await closed;
    })());
  }
}
