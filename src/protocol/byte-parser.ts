import { parseBoundedJson } from "../shared/application/bounded-json.ts";

/** Bounded framing only. Event schemas/protocol state are separate layers. */
export interface FramingLimits {
  readonly maxEventBytes: number;
  readonly maxResponseBytes: number;
  readonly maxEvents: number;
}

export type FramingErrorCode =
  | "INVALID_LIMITS"
  | "RESPONSE_TOO_LARGE"
  | "EVENT_TOO_LARGE"
  | "TOO_MANY_EVENTS"
  | "EMPTY_EVENT"
  | "BOM_NOT_ALLOWED"
  | "INVALID_UTF8"
  | "INVALID_JSON"
  | "TRUNCATED_EVENT";

export class PqeFramingError extends Error {
  override readonly name = "PqeFramingError";
  readonly code: FramingErrorCode;

  constructor(code: FramingErrorCode) {
    super(code);
    this.code = code;
  }
}

export async function* parseNdjson(
  chunks: AsyncIterable<Uint8Array>,
  limits: FramingLimits,
): AsyncGenerator<unknown, void, unknown> {
  const validPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

  if (
    !validPositiveInteger(limits.maxEventBytes) ||
    !validPositiveInteger(limits.maxResponseBytes) ||
    !validPositiveInteger(limits.maxEvents) ||
    limits.maxEventBytes > 65_536 ||
    limits.maxResponseBytes > 524_288 ||
    limits.maxEvents > 6
  ) {
    throw new PqeFramingError("INVALID_LIMITS");
  }

  // Reserve one byte for LF; CR, if present, counts towards the line limit.
  const lineBuffer = new Uint8Array(limits.maxEventBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let used = 0;
  let responseBytes = 0;
  let eventCount = 0;

  for await (const chunk of chunks) {
    responseBytes += chunk.byteLength;
    if (responseBytes > limits.maxResponseBytes) {
      throw new PqeFramingError("RESPONSE_TOO_LARGE");
    }

    let offset = 0;
    while (offset < chunk.byteLength) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.byteLength : newline;
      const segment = chunk.subarray(offset, end);

      if (used + segment.byteLength + 1 > limits.maxEventBytes) {
        throw new PqeFramingError("EVENT_TOO_LARGE");
      }
      lineBuffer.set(segment, used);
      used += segment.byteLength;

      if (newline === -1) {
        break;
      }

      let payloadLength = used;
      if (payloadLength > 0 && lineBuffer[payloadLength - 1] === 0x0d) {
        payloadLength -= 1;
      }
      if (payloadLength === 0) {
        throw new PqeFramingError("EMPTY_EVENT");
      }
      if (
        payloadLength >= 3 &&
        lineBuffer[0] === 0xef &&
        lineBuffer[1] === 0xbb &&
        lineBuffer[2] === 0xbf
      ) {
        throw new PqeFramingError("BOM_NOT_ALLOWED");
      }

      let text: string;
      try {
        text = decoder.decode(lineBuffer.subarray(0, payloadLength));
      } catch {
        throw new PqeFramingError("INVALID_UTF8");
      }

      let value: unknown;
      try {
        value = parseBoundedJson(text, { maxDepth: 12, maxKeys: 4096, maxArrayItems: 200 });
      } catch {
        throw new PqeFramingError("INVALID_JSON");
      }

      eventCount += 1;
      if (eventCount > limits.maxEvents) {
        throw new PqeFramingError("TOO_MANY_EVENTS");
      }

      used = 0;
      offset = newline + 1;
      yield value;
    }
  }

  if (used !== 0) {
    throw new PqeFramingError("TRUNCATED_EVENT");
  }
}
