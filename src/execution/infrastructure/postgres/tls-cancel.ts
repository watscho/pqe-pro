import { createConnection } from "node:net";
import { connect as tlsConnect, checkServerIdentity, type TLSSocket } from "node:tls";
import { z } from "zod";
import type { PoolClient } from "pg";
import type { Clock } from "../../application/ports.ts";
import { systemClock } from "../clock.ts";

const int32 = z.number().int().min(-2147483648).max(2147483647);
export interface CancelIdentity {
  readonly pid: number;
  readonly secret: number;
}
export function backendKey(client: PoolClient): CancelIdentity {
  return {
    pid: int32.positive().parse(Reflect.get(client, "processID")),
    secret: int32.parse(Reflect.get(client, "secretKey")),
  };
}
export interface VerifiedTlsEndpoint {
  readonly host: string;
  readonly port: number;
  readonly servername: string;
  readonly ca: string;
}

/** SSLRequest then verified TLS; connection closure alone is deliberately not settlement proof. */
export function sendTlsCancel(
  endpoint: VerifiedTlsEndpoint,
  identity: CancelIdentity,
  timeoutMs: number,
  clock: Pick<Clock, "schedule"> = systemClock,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1000) {
    return Promise.reject(new Error("INVALID_CANCEL_TIMEOUT"));
  }
  return new Promise<void>((resolve, reject) => {
    const raw = createConnection({ host: endpoint.host, port: endpoint.port });
    let tls: TLSSocket | undefined;
    let completed = false;
    const stopTimer = clock.schedule(
      () => finish(new Error("CANCEL_TRANSPORT_TIMEOUT")),
      timeoutMs,
    );
    const finish = (error?: Error) => {
      if (completed) {
        return;
      }
      completed = true;
      stopTimer();
      raw.destroy();
      tls?.destroy();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    raw.once("error", finish);
    raw.once("connect", () => {
      const request = Buffer.alloc(8);
      request.writeInt32BE(8);
      request.writeInt32BE(80877103, 4);
      raw.write(request);
    });
    raw.once("data", (data: Buffer) => {
      if (data.length !== 1 || data[0] !== 0x53) {
        finish(new Error("CANCEL_TLS_REQUIRED"));
        return;
      }
      tls = tlsConnect({
        socket: raw,
        ca: endpoint.ca,
        servername: endpoint.servername,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        checkServerIdentity: (_host, certificate) =>
          checkServerIdentity(endpoint.servername, certificate),
      });
      tls.once("error", finish);
      tls.once("secureConnect", () => {
        if (!tls?.authorized) {
          finish(new Error("CANCEL_TLS_UNVERIFIED"));
          return;
        }
        const request = Buffer.alloc(16);
        request.writeInt32BE(16);
        request.writeInt32BE(80877102, 4);
        request.writeInt32BE(int32.positive().parse(identity.pid), 8);
        request.writeInt32BE(int32.parse(identity.secret), 12);
        tls.end(request);
      });
      tls.once("end", () => finish());
      tls.once("close", (hadError) => {
        if (!completed) {
          finish(new Error(hadError ? "CANCEL_TLS_FAILED" : "CANCEL_TLS_CLOSED_WITHOUT_EOF"));
        }
      });
    });
    raw.once("close", () => {
      if (!tls && !completed) {
        finish(new Error("CANCEL_TLS_CLOSED"));
      }
    });
  });
}
