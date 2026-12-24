import {
  connect,
  constants,
  sensitiveHeaders,
  type ClientHttp2Stream,
  type IncomingHttpHeaders,
} from "node:http2";
import { certificateFailure, SourceFailure } from "../../application/source-failure.ts";
import { deferred } from "../../application/task-boundary.ts";

export const grpcRequestBytes = 16384;
export const grpcResponseBytes = 65536;
const prefixBytes = 5;

interface Response {
  readonly status: number;
  readonly payload: Buffer | undefined;
}

interface UnaryExchange {
  readonly response: Promise<Response>;
  readonly closed: Promise<undefined>;
  readonly dispatched: () => boolean;
  cancel(error: Error): void;
}

export function unary(
  endpoint: string,
  ca: string,
  path: string,
  request: Uint8Array,
  timeoutMs: () => number,
  authorization?: string,
): UnaryExchange {
  const packet = Buffer.allocUnsafe(prefixBytes + request.length);
  packet[0] = 0;
  packet.writeUInt32BE(request.length, 1);
  packet.set(request, prefixBytes);

  const session = connect(endpoint, {
    ca,
    rejectUnauthorized: true,
    minVersion: "TLSv1.2",
    maxHeaderListPairs: 64,
    maxSessionMemory: 1,
    settings: { enablePush: false, maxHeaderListSize: 16384 },
  });
  const closed = deferred<undefined>();
  let stream: ClientHttp2Stream | undefined;
  let sent = false;
  let stopped = false;
  let status: number | undefined;
  let validHeaders = false;
  let payload: Buffer | undefined;
  let bytes = 0;
  const prefix = Buffer.alloc(prefixBytes);
  let prefixUsed = 0;
  const invalid = () => new SourceFailure("invalid_response", "INVALID_RESULT");
  const unavailable = () => new SourceFailure("transport", "UPSTREAM_ERROR");

  let cancel: (reason: Error) => void = () => undefined;
  const response = new Promise<Response>((resolve, reject) => {
    cancel = (reason) => {
      if (stopped) {
        return;
      }
      stopped = true;
      reject(reason);
      if (stream && !stream.closed) {
        stream.close(constants.NGHTTP2_CANCEL);
      } else {
        session.destroy();
      }
    };

    function terminal(headers: IncomingHttpHeaders): void {
      const value = headers["grpc-status"];
      if (status !== undefined || typeof value !== "string" || !/^(?:[0-9]|1[0-6])$/u.test(value)) {
        cancel(invalid());
        return;
      }
      status = Number(value);
    }

    function receive(chunk: Buffer): void {
      if (stopped) {
        return;
      }
      if (!validHeaders || status !== undefined) {
        cancel(invalid());
        return;
      }
      let offset = 0;
      if (!payload) {
        offset = Math.min(prefixBytes - prefixUsed, chunk.length);
        chunk.copy(prefix, prefixUsed, 0, offset);
        prefixUsed += offset;
        if (prefixUsed < prefixBytes) {
          return;
        }
        if (prefix[0] !== 0) {
          cancel(invalid());
          return;
        }
        const size = prefix.readUInt32BE(1);
        if (size > grpcResponseBytes) {
          cancel(new SourceFailure("invalid_response", "RESPONSE_LIMIT"));
          return;
        }
        payload = Buffer.allocUnsafe(size);
      }
      const incoming = chunk.length - offset;
      if (incoming > payload.length - bytes) {
        cancel(invalid());
        return;
      }
      chunk.copy(payload, bytes, offset);
      bytes += incoming;
    }

    session.on("error", (error) => cancel(certificateFailure(error) ?? unavailable()));
    session.once("close", () => {
      cancel(unavailable());
      closed.resolve(undefined);
    });
    session.once("connect", () => {
      if (stopped) {
        return;
      }
      if (session.alpnProtocol !== "h2") {
        cancel(unavailable());
        return;
      }
      const remaining = Math.floor(timeoutMs());
      if (remaining <= 0) {
        cancel(new SourceFailure("transport", "UPSTREAM_TIMEOUT"));
        return;
      }
      try {
        const headers = {
          ":method": "POST",
          ":path": path,
          "content-type": "application/grpc+proto",
          te: "trailers",
          "grpc-timeout": `${remaining}m`,
          "grpc-accept-encoding": "identity",
          ...(authorization
            ? { authorization, [sensitiveHeaders]: [constants.HTTP2_HEADER_AUTHORIZATION] }
            : {}),
        };
        stream = session.request(headers);
        sent = true;
        stream.on("error", () => cancel(unavailable()));
        stream.on("response", (reply, flags) => {
          if (reply[":status"] !== 200) {
            cancel(new SourceFailure("server", "UPSTREAM_ERROR"));
            return;
          }
          const type = reply["content-type"];
          if (
            typeof type !== "string" ||
            !/^application\/grpc(?:\+proto)?(?:\s*;|$)/u.test(type) ||
            (reply["grpc-encoding"] !== undefined && reply["grpc-encoding"] !== "identity")
          ) {
            cancel(invalid());
            return;
          }
          validHeaders = true;
          if (reply["grpc-status"] !== undefined) {
            if (!(flags & constants.NGHTTP2_FLAG_END_STREAM)) {
              cancel(invalid());
              return;
            }
            terminal(reply);
          }
        });
        stream.on("data", receive);
        stream.on("trailers", terminal);
        stream.once("end", () => {
          if (stopped) {
            return;
          }
          if (
            !validHeaders ||
            status === undefined ||
            (status === 0 && !payload) ||
            (prefixUsed !== 0 && bytes !== payload?.length)
          ) {
            cancel(invalid());
            return;
          }
          stopped = true;
          resolve({ status, payload });
        });
        stream.once("close", () => {
          cancel(unavailable());
          session.destroy();
        });
        stream.end(packet);
      } catch {
        cancel(unavailable());
      }
    });
  });
  return { response, closed: closed.promise, cancel, dispatched: () => sent };
}
