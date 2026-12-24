import * as z from "zod";

/** Non-empty input text bounded in UTF-8 bytes and free of control characters. */
export function boundedText(maxBytes: number) {
  return z
    .string()
    .min(1)
    .refine(
      (value) => new TextEncoder().encode(value).byteLength <= maxBytes && !/\p{Cc}/u.test(value),
      "Invalid text length or control character",
    );
}

/** A signed cursor is base64url segments joined by dots; nothing else reaches the codec. */
export const cursorToken = z.string().regex(/^[A-Za-z0-9_.-]{1,2048}$/u);
