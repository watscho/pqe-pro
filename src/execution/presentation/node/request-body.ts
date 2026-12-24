import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
import type { CallContext } from "../../application/generic-contracts.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { preparationStructure } from "../../domain/json-structure.ts";

/** `giveUp` must end a read that still waits, because the deadline cannot wait for the client. */
export async function readJsonBody(
  header: (name: string) => string | undefined,
  body: AsyncIterable<unknown>,
  context: CallContext,
  giveUp: () => void,
): Promise<unknown> {
  context.throwIfExpired();
  if (
    header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
    header("content-encoding")
  ) {
    throw new TaskFailure("INVALID_CONTENT_TYPE");
  }
  const length = header("content-length");
  if (length !== undefined && (!/^[0-9]{1,8}$/u.test(length) || Number(length) > 16384)) {
    throw new TaskFailure("REQUEST_LIMIT");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  context.signal.addEventListener("abort", giveUp, { once: true });
  try {
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array)) {
        throw new TaskFailure("INVALID_REQUEST");
      }
      bytes += chunk.byteLength;
      if (bytes > 16384) {
        throw new TaskFailure("REQUEST_LIMIT");
      }
      chunks.push(chunk);
    }
    context.throwIfExpired();
    const text = Buffer.concat(chunks, bytes);
    if (text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf) {
      throw new TaskFailure("INVALID_REQUEST");
    }
    try {
      // §6.2: JSON depth at most 8; the node bound matches the preparation structure check.
      return parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(text), {
        maxDepth: preparationStructure.maxDepth,
        maxKeys: 256,
        maxArrayItems: 50,
        maxNodes: preparationStructure.maxNodes,
      });
    } catch {
      throw new TaskFailure("INVALID_REQUEST");
    }
  } finally {
    context.signal.removeEventListener("abort", giveUp);
  }
}
