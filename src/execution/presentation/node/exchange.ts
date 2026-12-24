import type { CallContext } from "../../application/generic-contracts.ts";

/** Reports a chunk that the writer took, and what still waits in its buffer. */
export type WriteObserver = (record: {
  readonly bytes: number;
  readonly bufferedBytes: number;
}) => void;

/** One request with its response, independent of the kind of server that received it. */
export interface QueryExchange {
  readonly method: string | undefined;
  readonly url: string | undefined;
  /** The status and the headers were handed over. */
  readonly started: boolean;
  /** The response was handed over completely. */
  readonly finished: boolean;
  /** Nothing can be handed over any more. */
  readonly closed: boolean;
  /** A request header by its name in lower case. */
  header(name: string): string | undefined;
  /** The bounded JSON body. The deadline of `context` ends a read that still waits. */
  readBody(context: CallContext): Promise<unknown>;
  setHeader(name: string, value: string): void;
  /** Asks the server to close the connection after this response, where that is ours to decide. */
  endConnection(): void;
  /** Lets the connection stay silent for this long, where its idle limit is ours to decide. */
  allowSilence(ms: number): void;
  start(status: number, headers: Readonly<Record<string, string>>): void;
  /** Settles once the chunk was taken; fails after `idleMs` without progress. */
  write(bytes: Uint8Array, idleMs: number, observe?: WriteObserver): Promise<void>;
  finish(graceMs: number): Promise<void>;
  /** Interrupts the response. Repeated calls do nothing. */
  destroy(): void;
  /** Calls `listener` when the client leaves or the response ends. Returns the way to stop it. */
  onClose(listener: () => void): () => void;
  /** Gives up what was not read of the request. */
  releaseRequest(): void;
}
