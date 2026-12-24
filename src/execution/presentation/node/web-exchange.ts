import { uuidV7 } from "../../../shared/infrastructure/uuid-v7.ts";
import type { CallContext } from "../../application/generic-contracts.ts";
import type { Clock } from "../../application/ports.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import type { QueryExchange, WriteObserver } from "./exchange.ts";
import { problemDocument, type ProblemCode } from "./problem.ts";
import { readJsonBody } from "./request-body.ts";

/** A stream that the host takes one chunk at a time from. `asked` settles at its next request. */
interface Demand {
  readonly asked: Promise<void>;
  readonly ask: () => void;
  readonly fail: () => void;
}
function newDemand(): Demand {
  let ask: () => void = () => undefined;
  let fail = ask;
  const asked = new Promise<void>((resolve, reject) => {
    ask = resolve;
    fail = () => {
      reject(new TaskFailure("WRITE_FAILED"));
    };
  });
  // The stream can end while nobody waits for it.
  asked.catch(() => undefined);
  return { asked, ask, fail };
}

async function* chunksOf(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
): AsyncGenerator<Uint8Array> {
  for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
    yield next.value;
  }
}

export function webProblem(code: ProblemCode, requestId: string = uuidV7()): Response {
  const problem = problemDocument(code, requestId);
  return new Response(JSON.stringify(problem), {
    status: problem.status,
    headers: {
      "content-type": "application/problem+json",
      "cache-control": "private, no-store, no-transform",
      "x-pqe-request-id": requestId,
    },
  });
}

/**
 * A Web request and its response. The response stream has no buffer of its own, so the host asks
 * for a chunk only when it has passed on the one before. That request is the proof of delivery.
 */
export class WebExchange implements QueryExchange {
  readonly url: string;
  /** Settles always: with the response, or with 503 if there will be none. */
  readonly response: Promise<Response>;
  readonly #request: Request;
  readonly #clock: Pick<Clock, "schedule">;
  readonly #headers = new Headers();
  readonly #listeners = new Set<() => void>();
  readonly #aborted = () => {
    this.destroy();
  };
  #respond: (response: Response) => void = () => undefined;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  #demand = newDemand();
  #end: "finished" | "closed" | undefined;
  /** `url` is the route without the prefix under which the host mounted it. */
  constructor(request: Request, url: string, clock: Pick<Clock, "schedule">) {
    this.url = url;
    this.response = new Promise((resolve) => {
      this.#respond = resolve;
    });
    this.#request = request;
    this.#clock = clock;
    if (request.signal.aborted) {
      this.destroy();
    } else {
      request.signal.addEventListener("abort", this.#aborted, { once: true });
    }
  }
  get method(): string {
    return this.#request.method;
  }
  get started(): boolean {
    return this.#stream !== undefined;
  }
  get finished(): boolean {
    return this.#end === "finished";
  }
  get closed(): boolean {
    return this.#end === "closed";
  }
  header(name: string): string | undefined {
    return this.#request.headers.get(name) ?? undefined;
  }
  readBody(context: CallContext): Promise<unknown> {
    // Only its reader can end a read that still waits; an iterator would wait for the client.
    const reader = this.#request.body?.getReader();
    this.#reader = reader;
    return readJsonBody(
      (name) => this.header(name),
      chunksOf(reader),
      context,
      () => {
        this.releaseRequest();
      },
    );
  }
  setHeader(name: string, value: string): void {
    this.#headers.set(name, value);
  }
  endConnection(): void {
    /* The connection belongs to the host. */
  }
  allowSilence(): void {
    /* The connection belongs to the host. */
  }
  start(status: number, headers: Readonly<Record<string, string>>): void {
    if (this.#end) {
      throw new TaskFailure("WRITE_FAILED");
    }
    for (const [name, value] of Object.entries(headers)) {
      this.#headers.set(name, value);
    }
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#stream = controller;
        },
        pull: () => {
          this.#demand.ask();
        },
        cancel: () => {
          this.#close();
        },
      },
      { highWaterMark: 0 },
    );
    this.#respond(new Response(body, { status, headers: this.#headers }));
  }
  /** The open stream, once the host has asked for more than it was given. */
  async #asked(limitMs: number): Promise<ReadableStreamDefaultController<Uint8Array>> {
    const demand = this.#demand;
    const stopTimer = this.#clock.schedule(demand.fail, limitMs);
    try {
      await demand.asked;
      if (!this.#stream || this.#end) {
        throw new TaskFailure("WRITE_FAILED");
      }
      return this.#stream;
    } catch (error) {
      this.destroy();
      throw error;
    } finally {
      stopTimer();
    }
  }
  async write(bytes: Uint8Array, idleMs: number, observe?: WriteObserver): Promise<void> {
    if (bytes.byteLength > 524288) {
      throw new TaskFailure("WRITE_FAILED");
    }
    const stream = await this.#asked(idleMs);
    this.#demand = newDemand();
    stream.enqueue(bytes);
    try {
      observe?.(Object.freeze({ bytes: bytes.byteLength, bufferedBytes: 0 }));
    } catch {
      /* Writer observation cannot change backpressure ownership. */
    }
    await this.#asked(idleMs);
  }
  async finish(graceMs: number): Promise<void> {
    const stream = await this.#asked(graceMs);
    this.#end = "finished";
    this.#request.signal.removeEventListener("abort", this.#aborted);
    stream.close();
  }
  #close(): void {
    if (this.#end) {
      return;
    }
    this.#end = "closed";
    this.#request.signal.removeEventListener("abort", this.#aborted);
    this.#demand.fail();
    for (const listener of this.#listeners) {
      listener();
    }
  }
  destroy(): void {
    if (this.#end) {
      return;
    }
    this.#close();
    if (this.#stream) {
      // Hosts take this name for a connection that ended and not for a defect.
      this.#stream.error(new DOMException("The response was interrupted.", "AbortError"));
    } else {
      this.#respond(webProblem("OVERLOADED", this.#headers.get("x-pqe-request-id") ?? uuidV7()));
    }
  }
  onClose(listener: () => void): () => void {
    this.#listeners.add(listener);
    if (this.closed) {
      listener();
    }
    return () => {
      this.#listeners.delete(listener);
    };
  }
  releaseRequest(): void {
    const rest = this.#reader ?? this.#request.body;
    rest?.cancel().catch(() => undefined);
  }
}
