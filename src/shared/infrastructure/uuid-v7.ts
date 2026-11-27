import { randomBytes } from "node:crypto";

const maximumTimestamp = 0xffffffffffff;

/** RFC 9562 UUIDv7 encoding; copies entropy before setting timestamp/version/variant bits. */
export function encodeUuidV7(timestampMs: number, entropy: Uint8Array): string {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > maximumTimestamp) {
    throw new Error("INVALID_UUID_V7_TIMESTAMP");
  }

  if (!(entropy instanceof Uint8Array) || entropy.byteLength !== 16) {
    throw new Error("INVALID_UUID_V7_ENTROPY");
  }

  const bytes = Buffer.from(entropy);
  bytes.writeUIntBE(timestampMs, 0, 6);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x70, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);

  const hex = bytes.toString("hex");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/** Time-local opaque identifiers; timestamp bits never authorize work or determine deadlines. */
export function uuidV7(): string {
  return encodeUuidV7(Date.now(), randomBytes(16));
}
