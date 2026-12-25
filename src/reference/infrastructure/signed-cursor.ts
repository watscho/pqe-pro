import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { parseBoundedJson } from "../../shared/application/bounded-json.ts";
import type { CursorCodec } from "../../shared/application/cursor.ts";
import { snapshot, type Schema } from "../../execution/domain/query-model.ts";
const envelope = z.strictObject({
  version: z.literal(1),
  kid: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u),
  expiresAt: z.number().int().positive(),
  bindingHash: z.string().regex(/^[a-f0-9]{64}$/u),
  payload: z.unknown(),
});
export function signedCursor<T>(
  schema: Schema<T>,
  options: {
    readonly active: string;
    readonly keys: ReadonlyMap<string, Uint8Array>;
    readonly ttlMs: number;
    readonly now: () => number;
  },
): CursorCodec<T> {
  if (
    options.keys.size < 1 ||
    options.keys.size > 4 ||
    !options.keys.has(options.active) ||
    !Number.isSafeInteger(options.ttlMs) ||
    options.ttlMs <= 0 ||
    options.ttlMs > 86400000
  ) {
    throw new Error("INVALID_CURSOR_KEYRING");
  }
  const active = options.active;
  const ttlMs = options.ttlMs;
  const now = options.now;
  const keys = new Map<string, Buffer>();
  for (const [kid, value] of options.keys) {
    envelope.shape.kid.parse(kid);
    if (value.byteLength < 32 || value.byteLength > 64) {
      throw new Error("INVALID_CURSOR_KEY");
    }
    keys.set(kid, Buffer.from(value));
  }
  const signature = (body: string, kid: string) => {
    const key = keys.get(kid);
    if (!key) {
      throw new Error("INVALID_CURSOR");
    }
    return createHmac("sha256", key).update(body).digest();
  };
  return Object.freeze({
    seal(payload: T, binding: string): string {
      const body = Buffer.from(
        JSON.stringify(
          envelope.parse({
            version: 1,
            kid: active,
            expiresAt: now() + ttlMs,
            bindingHash: createHash("sha256").update(binding).digest("hex"),
            payload: snapshot(schema, payload, 768),
          }),
        ),
      ).toString("base64url");
      const token = `${body}.${signature(body, active).toString("base64url")}`;
      if (token.length > 2048) {
        throw new Error("CURSOR_LIMIT");
      }
      return token;
    },
    open(token: string, binding: string): T {
      if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)) {
        throw new Error("INVALID_CURSOR");
      }
      const [body, signed] = token.split(".");
      if (!body || !signed) {
        throw new Error("INVALID_CURSOR");
      }
      const actual = Buffer.from(signed, "base64url");
      if (actual.toString("base64url") !== signed) {
        throw new Error("INVALID_CURSOR");
      }
      // The MAC is checked against every key of the bounded keyring before any byte of the body is
      // decoded or parsed, so unsigned input never reaches the JSON parser or the schemas.
      let verifiedKid: string | undefined;
      for (const kid of keys.keys()) {
        const mac = signature(body, kid);
        if (mac.length === actual.length && timingSafeEqual(mac, actual)) {
          verifiedKid ??= kid;
        }
      }
      if (verifiedKid === undefined) {
        throw new Error("INVALID_CURSOR");
      }
      let value: z.infer<typeof envelope>;
      let payload: T;
      try {
        value = envelope.parse(
          parseBoundedJson(Buffer.from(body, "base64url").toString("utf8"), {
            maxDepth: 6,
            maxKeys: 32,
            maxArrayItems: 16,
          }),
        );
        payload = snapshot(schema, value.payload, 768);
      } catch {
        throw new Error("INVALID_CURSOR");
      }
      if (
        value.kid !== verifiedKid ||
        value.bindingHash !== createHash("sha256").update(binding).digest("hex") ||
        value.expiresAt <= now()
      ) {
        throw new Error("INVALID_CURSOR");
      }
      return payload;
    },
  });
}
