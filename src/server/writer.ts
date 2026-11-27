import type { ServerResponse } from "node:http";
import { OperationError, policy } from "../execution/application/ports.ts";
import type { Encoded } from "../execution/application/event-channel.ts";
import type { QueryEvent } from "../protocol/catalog.ts";

export async function writeChunk(response: ServerResponse, bytes: Uint8Array): Promise<void> {
  if (response.destroyed) {
    throw new OperationError("CANCELLED", 499);
  }
  if (response.write(bytes)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      response.off("drain", drain);
      response.off("close", close);
      response.off("error", close);
    };
    const drain = () => {
      cleanup();
      resolve();
    };
    const close = () => {
      cleanup();
      reject(new OperationError("WRITE_FAILED", 499));
    };
    const timer = setTimeout(close, policy.writeIdleMs);
    response.once("drain", drain);
    response.once("close", close);
    response.once("error", close);
  });
}

export async function finishResponse(response: ServerResponse): Promise<void> {
  if (response.destroyed || response.writableFinished) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      response.off("finish", finish);
      response.off("close", close);
      response.off("error", close);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const close = () => {
      cleanup();
      reject(new OperationError("WRITE_FAILED", 499));
    };
    const timer = setTimeout(() => {
      response.destroy();
      close();
    }, policy.terminalGraceMs);
    response.once("finish", finish);
    response.once("close", close);
    response.once("error", close);
    response.end();
  });
}

/** Reuse encoded event JSON; the control adds only the aggregated container. */
export function aggregate(events: readonly Encoded<QueryEvent>[]): Uint8Array {
  const initial = events.find((value) => value.event.type === "initial");
  const complete = events.find((value) => value.event.type === "complete");
  if (!initial || !complete) {
    throw new OperationError("INTERNAL_ERROR", 500);
  }
  const json = (value: Encoded<QueryEvent>) => new TextDecoder().decode(value.bytes).trimEnd();
  const body = new TextEncoder().encode(
    `{"initial":${json(initial)},"patches":[${events
      .filter((value) => value.event.type === "patch")
      .map(json)
      .join(",")}],"complete":${json(complete)}}`,
  );
  if (body.byteLength > 524_288) {
    throw new OperationError("RESPONSE_LIMIT", 500);
  }
  return body;
}
