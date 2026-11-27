import { request } from "node:https";
import { connect } from "node:tls";
import type { IncomingHttpHeaders } from "node:http";
import { parseBoundedJson } from "../../src/shared/application/bounded-json.ts";

interface TestResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

/** Bounded qualification client; unlike the source port it exposes non-success status codes. */
export function rawHttps(
  origin: string,
  path: string,
  ca: string,
  options: {
    readonly body?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly format?: "json" | "text";
    readonly deadlineMs?: number;
  } = {},
): Promise<TestResponse> {
  if (!/^https:\/\/127\.0\.0\.1:[0-9]+$/u.test(origin)) {
    throw new Error("TEST_CLIENT_REQUIRES_OWNED_LOOPBACK_ORIGIN");
  }
  const body = options.body === undefined ? undefined : Buffer.from(options.body);
  const deadlineMs = options.deadlineMs ?? 3000;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 3000) {
    throw new Error("TEST_HTTP_DEADLINE_LIMIT");
  }
  if (body && body.byteLength > 20000) {
    throw new Error("TEST_REQUEST_LIMIT");
  }
  return new Promise<TestResponse>((resolve, reject) => {
    let value: TestResponse | undefined;
    let failure: Error | undefined;
    let responseEnded = false;
    const req = request(new URL(path, origin), {
      method: body ? "POST" : "GET",
      agent: false,
      ca,
      servername: "localhost",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      maxHeaderSize: 8192,
      headers: {
        accept: "application/json",
        ...(body
          ? { "content-type": "application/json", "content-length": String(body.byteLength) }
          : {}),
        ...options.headers,
      },
    });
    const timer = setTimeout(() => req.destroy(new Error("TEST_HTTP_DEADLINE")), deadlineMs);
    req.on("error", () => {
      failure ??= new Error("TEST_HTTP_REQUEST_FAILED");
    });
    req.once("response", (response) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("error", () => {
        failure ??= new Error("TEST_HTTP_RESPONSE_FAILED");
        req.destroy();
      });
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > 65536) {
          failure = new Error("TEST_RESPONSE_LIMIT");
          response.destroy();
          req.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.once("end", () => {
        responseEnded = true;
        try {
          value = {
            status: response.statusCode ?? 0,
            headers: response.headers,
            body:
              options.format === "text"
                ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                    Buffer.concat(chunks, bytes),
                  )
                : parseBoundedJson(
                    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                      Buffer.concat(chunks, bytes),
                    ),
                    { maxDepth: 12, maxKeys: 4096, maxArrayItems: 200 },
                  ),
          };
        } catch {
          failure = new Error("TEST_INVALID_JSON_RESPONSE");
        }
      });
      response.once("close", () => {
        if (!responseEnded) {
          failure ??= new Error("TEST_RESPONSE_INTERRUPTED");
          req.destroy();
        }
      });
    });
    req.once("close", () => {
      clearTimeout(timer);
      if (!failure && value) {
        resolve(value);
      } else {
        reject(failure ?? new Error("TEST_RESPONSE_MISSING"));
      }
    });
    req.end(body);
  });
}

/** TLS handshakes finish before partial HTTP bodies simultaneously occupy preparation admission. */
export async function partialRequest(origin: string, ca: string) {
  const endpoint = new URL(origin);
  if (endpoint.hostname !== "127.0.0.1" || endpoint.protocol !== "https:") {
    throw new Error("TEST_CLIENT_REQUIRES_OWNED_LOOPBACK_ORIGIN");
  }
  const connection = connect({
    host: endpoint.hostname,
    port: Number(endpoint.port),
    ca,
    servername: "localhost",
    rejectUnauthorized: true,
    minVersion: "TLSv1.2",
  });
  const closed = new Promise<void>((resolve) => connection.once("close", () => resolve()));
  const handshakeTimeout = setTimeout(
    () => connection.destroy(new Error("TEST_TLS_DEADLINE")),
    1000,
  );
  const connected = new Promise<void>((resolve, reject) => {
    connection.once("secureConnect", resolve);
    connection.on("error", () => {
      reject(new Error("TEST_TLS_CONNECTION_FAILED"));
    });
    connection.once("close", () => reject(new Error("TEST_TLS_CLOSED_BEFORE_HANDSHAKE")));
  });
  try {
    await connected;
  } catch (error) {
    connection.destroy();
    await closed;
    throw error;
  } finally {
    clearTimeout(handshakeTimeout);
  }
  // Socket errors remain owned after the handshake; cancellation may reset these incomplete requests.
  const timer = setTimeout(() => connection.destroy(), 3000);
  connection.once("close", () => clearTimeout(timer));
  return {
    send() {
      connection.write(
        "POST /v1/query/json HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{",
      );
    },
    async close() {
      connection.destroy();
      await closed;
    },
  };
}
