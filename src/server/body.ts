import type { IncomingMessage } from "node:http";
import { OperationError, abortReason } from "../execution/application/ports.ts";
import { parseBoundedJson } from "../shared/application/bounded-json.ts";

export async function readJson(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  if (
    !request.headers["content-type"]
      ?.split(";")[0]
      ?.trim()
      .match(/^application\/json$/iu) ||
    request.headers["content-encoding"]
  ) {
    throw new OperationError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  if (Number(request.headers["content-length"] ?? 0) > 16_384) {
    throw new OperationError("REQUEST_TOO_LARGE", 413);
  }
  const onAbort = () => request.destroy(abortReason(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const raw of request) {
      const chunk: unknown = raw;
      if (!Buffer.isBuffer(chunk) && typeof chunk !== "string") {
        throw new OperationError("INVALID_REQUEST", 400);
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > 16_384) {
        throw new OperationError("REQUEST_TOO_LARGE", 413);
      }
      chunks.push(buffer);
    }
    const body = Buffer.concat(chunks, bytes);
    if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) {
      throw new OperationError("INVALID_REQUEST", 400);
    }
    try {
      return parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(body), {
        maxDepth: 8,
        maxKeys: 256,
        maxArrayItems: 50,
      });
    } catch {
      throw new OperationError("INVALID_REQUEST", 400);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
