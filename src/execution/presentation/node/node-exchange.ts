import type { IncomingMessage, ServerResponse } from "node:http";
import type { CallContext } from "../../application/generic-contracts.ts";
import type { Clock } from "../../application/ports.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { systemClock } from "../../infrastructure/clock.ts";
import type { QueryExchange, WriteObserver } from "./exchange.ts";
import { readJsonBody } from "./request-body.ts";

function headerOf(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(", ") : value;
}
export function readRequestBody(request: IncomingMessage, context: CallContext): Promise<unknown> {
  return readJsonBody(
    (name) => headerOf(request, name),
    request,
    context,
    () => request.destroy(),
  );
}
export async function writeBounded(
  response: ServerResponse,
  bytes: Uint8Array,
  idleMs: number,
  accepted?: (record: { readonly bytes: number; readonly bufferedBytes: number }) => void,
  clock: Pick<Clock, "schedule"> = systemClock,
): Promise<void> {
  if (response.destroyed || response.writableEnded || bytes.byteLength > 524288) {
    throw new TaskFailure("WRITE_FAILED");
  }
  const immediate = response.write(bytes);
  try {
    accepted?.(Object.freeze({ bytes: bytes.byteLength, bufferedBytes: response.writableLength }));
  } catch {
    /* Writer observation cannot change backpressure ownership. */
  }
  if (immediate) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const dispose = () => {
      stopTimer();
      response.off("drain", drain);
      response.off("close", failed);
      response.off("error", failed);
    };
    const drain = () => {
      dispose();
      resolve();
    };
    const failed = () => {
      dispose();
      response.destroy();
      reject(new TaskFailure("WRITE_FAILED"));
    };
    const stopTimer = clock.schedule(failed, idleMs);
    response.once("drain", drain);
    response.once("close", failed);
    response.once("error", failed);
    if (response.destroyed) {
      failed();
    }
  });
}
async function finish(
  response: ServerResponse,
  graceMs: number,
  clock: Pick<Clock, "schedule">,
): Promise<void> {
  if (response.destroyed) {
    throw new TaskFailure("WRITE_FAILED");
  }
  if (response.writableFinished) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const dispose = () => {
      stopTimer();
      response.off("finish", finished);
      response.off("close", failed);
      response.off("error", failed);
    };
    const finished = () => {
      dispose();
      resolve();
    };
    const failed = () => {
      dispose();
      response.destroy();
      reject(new TaskFailure("WRITE_FAILED"));
    };
    const stopTimer = clock.schedule(failed, graceMs);
    response.once("finish", finished);
    response.once("close", failed);
    response.once("error", failed);
    response.end();
  });
}

export class NodeExchange implements QueryExchange {
  readonly #request: IncomingMessage;
  readonly #response: ServerResponse;
  readonly #clock: Pick<Clock, "schedule">;
  readonly #ownListener: boolean;
  /** `ownListener`: the connection comes from `createQueryListener`, not from a server of the host. */
  constructor(
    request: IncomingMessage,
    response: ServerResponse,
    clock: Pick<Clock, "schedule">,
    ownListener: boolean,
  ) {
    this.#request = request;
    this.#response = response;
    this.#clock = clock;
    this.#ownListener = ownListener;
  }
  get method(): string | undefined {
    return this.#request.method;
  }
  get url(): string | undefined {
    return this.#request.url;
  }
  get started(): boolean {
    return this.#response.headersSent;
  }
  get finished(): boolean {
    return this.#response.writableFinished;
  }
  get closed(): boolean {
    return this.#response.destroyed;
  }
  header(name: string): string | undefined {
    return headerOf(this.#request, name);
  }
  readBody(context: CallContext): Promise<unknown> {
    return readRequestBody(this.#request, context);
  }
  setHeader(name: string, value: string): void {
    this.#response.setHeader(name, value);
  }
  endConnection(): void {
    this.#response.setHeader("connection", "close");
  }
  allowSilence(ms: number): void {
    const { socket } = this.#request;
    // Node restores the limit of the server with the next request on this connection.
    if (this.#ownListener && (socket.timeout ?? 0) < ms) {
      socket.setTimeout(ms);
    }
  }
  start(status: number, headers: Readonly<Record<string, string>>): void {
    this.#response.writeHead(status, headers);
  }
  write(bytes: Uint8Array, idleMs: number, observe?: WriteObserver): Promise<void> {
    return writeBounded(this.#response, bytes, idleMs, observe, this.#clock);
  }
  finish(graceMs: number): Promise<void> {
    return finish(this.#response, graceMs, this.#clock);
  }
  destroy(): void {
    this.#response.destroy();
  }
  onClose(listener: () => void): () => void {
    this.#request.once("aborted", listener);
    this.#response.once("close", listener);
    return () => {
      this.#request.off("aborted", listener);
      this.#response.off("close", listener);
    };
  }
  releaseRequest(): void {
    if (!this.#request.complete) {
      this.#request.destroy();
    }
  }
}
