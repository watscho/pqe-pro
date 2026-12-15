import { createConnection } from "node:net";
import { createRequire } from "node:module";
import { z } from "zod";
import type { PoolClient } from "pg";

const require = createRequire(import.meta.url);
const manifest: unknown = require("pg/package.json");
z.object({ version: z.literal("8.23.1") }).parse(manifest);
const signedInt = z.number().int().min(-2_147_483_648).max(2_147_483_647);

/** Pinned pg 8.23.1 BackendKeyData fields; isolated from application/domain code. */
export function cancellationIdentity(client: PoolClient): { pid: number; secret: number } {
  return {
    pid: signedInt.positive().parse(Reflect.get(client, "processID")),
    secret: signedInt.parse(Reflect.get(client, "secretKey")),
  };
}

/** PostgreSQL 17 CancelRequest. Socket closure is not query settlement proof. */
export async function sendCancel(
  host: "127.0.0.1",
  port: number,
  identity: { pid: number; secret: number },
): Promise<void> {
  const frame = Buffer.alloc(16);
  frame.writeInt32BE(16, 0);
  frame.writeInt32BE(80_877_102, 4);
  frame.writeInt32BE(identity.pid, 8);
  frame.writeInt32BE(identity.secret, 12);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host, port });
    let error: Error | undefined;
    const timer = setTimeout(() => socket.destroy(new Error("CANCEL_TRANSPORT_TIMEOUT")), 250);
    socket.once("connect", () => socket.end(frame));
    socket.once("error", (value) => {
      error = value;
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
