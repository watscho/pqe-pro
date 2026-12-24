import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Transform, type Duplex, type TransformCallback } from "node:stream";
import { Client, type ClientConfig } from "pg";
import * as z from "zod";

const require = createRequire(import.meta.url);
const manifest: unknown = require("pg/package.json");
z.object({ version: z.literal("8.23.1") }).parse(manifest);
const driverRequire = createRequire(require.resolve("pg"));
const poolManifest: unknown = JSON.parse(
  readFileSync(join(dirname(driverRequire.resolve("pg-pool")), "package.json"), "utf8"),
);
const protocolManifest: unknown = JSON.parse(
  readFileSync(join(dirname(driverRequire.resolve("pg-protocol")), "..", "package.json"), "utf8"),
);
if (
  !z.object({ version: z.literal("3.14.0") }).safeParse(poolManifest).success ||
  !z.object({ version: z.literal("1.16.1") }).safeParse(protocolManifest).success
) {
  throw new Error("UNSUPPORTED_POSTGRES_DRIVER_DEPENDENCIES");
}

/** Reject oversized frames and unexpected BackendKeyData before the pinned parser allocates their body. */
export class PostgresFrameGuard extends Transform {
  #header = Buffer.alloc(5);
  #headerUsed = 0;
  #frame: Buffer | undefined;
  #used = 0;
  readonly maxFrameBytes: number;
  constructor(maxFrameBytes = 65536) {
    super({ readableHighWaterMark: 65536, writableHighWaterMark: 65536 });
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 12 || maxFrameBytes > 65536) {
      throw new Error("INVALID_POSTGRES_FRAME_LIMIT");
    }
    this.maxFrameBytes = maxFrameBytes;
  }
  override _transform(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    if (!Buffer.isBuffer(chunk)) {
      callback(new Error("INVALID_POSTGRES_CHUNK"));
      return;
    }
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (!this.#frame) {
          const count = Math.min(5 - this.#headerUsed, chunk.length - offset);
          chunk.copy(this.#header, this.#headerUsed, offset, offset + count);
          this.#headerUsed += count;
          offset += count;
          if (this.#headerUsed !== 5) {
            continue;
          }
          const length = this.#header.readUInt32BE(1);
          if (length < 4 || length + 1 > this.maxFrameBytes) {
            throw new Error("POSTGRES_FRAME_LIMIT");
          }
          // pg 8.23.1 requests protocol 3.0 and only supports the four-byte cancellation key.
          if (this.#header[0] === 0x4b && length !== 12) {
            throw new Error("UNSUPPORTED_BACKEND_KEY_FORMAT");
          }
          this.#frame = Buffer.alloc(length + 1);
          this.#header.copy(this.#frame);
          this.#used = 5;
          this.#headerUsed = 0;
        }
        const count = Math.min(this.#frame.length - this.#used, chunk.length - offset);
        chunk.copy(this.#frame, this.#used, offset, offset + count);
        this.#used += count;
        offset += count;
        if (this.#used === this.#frame.length) {
          this.push(this.#frame);
          this.#frame = undefined;
          this.#used = 0;
        }
      }
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error("INVALID_POSTGRES_FRAME"));
    }
  }
  override _flush(callback: TransformCallback): void {
    callback(this.#frame || this.#headerUsed ? new Error("TRUNCATED_POSTGRES_FRAME") : undefined);
  }
}
function attachFunction(value: unknown): value is (this: object, stream: Duplex) => void {
  return typeof value === "function";
}

/** The only patched pg internal is its parser attachment, guarded by the exact driver version above. */
export class BoundedPostgresClient extends Client {
  #transportFailed = false;
  get transportFailed(): boolean {
    return this.#transportFailed;
  }
  constructor(config?: ClientConfig) {
    super(config);
    this.on("error", () => {
      this.#transportFailed = true;
    });
    const connection = this.connection;
    const attach: unknown = Reflect.get(connection, "attachListeners");
    if (!attachFunction(attach)) {
      throw new Error("UNSUPPORTED_POSTGRES_DRIVER_INTERNALS");
    }
    Reflect.set(connection, "attachListeners", (stream: Duplex) => {
      const guard = new PostgresFrameGuard();
      const data = (chunk: unknown) => {
        if (Buffer.isBuffer(chunk)) {
          guard.write(chunk);
        } else {
          stream.destroy(new Error("INVALID_POSTGRES_CHUNK"));
        }
      };
      const end = () => guard.end();
      stream.on("data", data);
      stream.once("end", end);
      stream.once("close", () => {
        stream.removeListener("data", data);
        stream.removeListener("end", end);
        guard.destroy();
      });
      guard.on("error", (error) => stream.destroy(error));
      attach.call(connection, guard);
    });
  }
}
