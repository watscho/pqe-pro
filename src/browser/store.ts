import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { snapshot } from "../execution/domain/query-model.ts";
import { restForMode } from "../execution/domain/query-modes.ts";
import { ProgressiveReducer, type PublicSnapshot } from "../protocol/progressive.ts";
import { validatePublicSnapshot } from "../protocol/snapshot.ts";
import { parseNdjson } from "../protocol/byte-parser.ts";
import type { PublicProblemCode } from "../protocol/problem.ts";
export interface BrowserRequest<I> {
  readonly query: string;
  readonly input: I;
  readonly defer: readonly string[];
}
export interface BrowserResponse {
  readonly requestId: string;
  readonly chunks: AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}
export interface BrowserTransport<I> {
  open(request: BrowserRequest<I>, signal: AbortSignal): Promise<BrowserResponse>;
}
/**
 * A transport raises this from its response chunks when the network fails after the body started.
 * The store reports it as an interruption, never as a protocol error of the server.
 */
export class TransportInterruption extends Error {
  constructor(cause: unknown) {
    super("TRANSPORT_INTERRUPTED", { cause });
    this.name = "TransportInterruption";
  }
}
/**
 * A transport raises this from open() when the server refused the request before initial with a
 * valid, bounded problem document. Only the HTTP status and the fixed code are kept.
 */
export class TransportRejection extends Error {
  readonly status: number;
  readonly code: PublicProblemCode;

  constructor(status: number, code: PublicProblemCode) {
    super("TRANSPORT_REJECTED");
    this.name = "TransportRejection";
    this.status = status;
    this.code = code;
  }
}
export interface ClientRejection {
  readonly status: number;
  readonly code: PublicProblemCode;
}
export type ClientError =
  | "CANCELLED"
  | "CLIENT_DEADLINE"
  | "CLIENT_INTERRUPTED"
  | "PROTOCOL_ERROR"
  | "REJECTED"
  | "TRANSPORT_ERROR";
function clientError(signal: AbortSignal, parsingProtocol: boolean): ClientError {
  if (signal.aborted) {
    if (signal.reason instanceof Error && signal.reason.message === "CLIENT_DEADLINE") {
      return "CLIENT_DEADLINE";
    }

    return "CANCELLED";
  }

  return parsingProtocol ? "PROTOCOL_ERROR" : "TRANSPORT_ERROR";
}

export interface StoreSnapshot<B extends Entity> {
  readonly generation: number;
  readonly status:
    "idle" | "running" | "complete" | "interrupted" | "cancelled" | "error" | "disposed";
  readonly execution: PublicSnapshot<B>;
  /** Display only while connecting. Never use its cursor or cells for the current run. */
  readonly previousData?: PublicSnapshot<B> | undefined;
  readonly error: ClientError | null;
  /** Set only with error REJECTED. */
  readonly rejection: ClientRejection | null;
}
export interface ClientRun {
  readonly generation: number;
  readonly settled: Promise<void>;
  cancel(): void;
}
export interface ClientRunOptions {
  /**
   * Send the input only if no newer run starts within this time. The client budget includes it.
   * 0 sends at once. The default is 300 for a contract with the mode `search`, otherwise 0.
   */
  readonly delayMs?: number;
}
export interface StoreOptions<I, B extends Entity, S extends Schemas> {
  readonly contract: PublicContract<I, B, S>;
  readonly groups: readonly Extract<keyof S, string>[];
  readonly transport: BrowserTransport<I>;
  readonly clientBudgetMs: number;
  readonly initialSnapshot?: unknown;
  /** Keep one completed page visible during refresh. Use a fresh store for each access scope. */
  readonly previousData?: boolean;
}
interface WaitingRun {
  /** False while the input still rests. */
  ready: boolean;
  readonly open: () => void;
}
/** Stable external store with bounded runs/subscriptions; physical local I/O remains owned through close. */
export class QueryStore<I, B extends Entity, S extends Schemas> {
  #options: StoreOptions<I, B, S>;
  #restMs: number;
  #state: StoreSnapshot<B>;
  #serverSnapshot: StoreSnapshot<B>;
  #listeners = new Set<{ readonly notify: () => void }>();
  #notification = false;
  /** Every run until it settles, with or without a transport. */
  #runs = new Map<number, { controller: AbortController; settled: Promise<void> }>();
  /** Runs that may own a transport, at most two. */
  #open = 0;
  /** The latest input, while it rests or both transports are still closing. */
  #waiting: WaitingRun | undefined;
  #owners = 0;
  #disposed = false;
  constructor(options: StoreOptions<I, B, S>) {
    this.#restMs = restForMode(options.contract.mode);
    if (
      !Number.isSafeInteger(options.clientBudgetMs) ||
      options.clientBudgetMs <= 0 ||
      options.clientBudgetMs > 30_000 ||
      this.#restMs >= options.clientBudgetMs ||
      (options.previousData !== undefined && typeof options.previousData !== "boolean") ||
      new Set(options.groups).size !== options.groups.length ||
      options.groups.some((name) => !Object.hasOwn(options.contract.groups, name))
    ) {
      throw new Error("INVALID_STORE_OPTIONS");
    }
    this.#options = Object.freeze({
      ...options,
      groups: Object.freeze([...options.groups]),
      transport: Object.freeze({ open: options.transport.open.bind(options.transport) }),
    });
    const execution =
      options.initialSnapshot === undefined
        ? new ProgressiveReducer(options.contract, options.groups, "unstarted").snapshot
        : validatePublicSnapshot(options.contract, options.groups, options.initialSnapshot);
    this.#state = Object.freeze({
      generation: 0,
      status: execution.phase === "complete" ? "complete" : "idle",
      execution,
      error: null,
      rejection: null,
    });
    this.#serverSnapshot = this.#state;
  }
  getSnapshot = (): StoreSnapshot<B> => this.#state;
  getServerSnapshot = (): StoreSnapshot<B> => this.#serverSnapshot;
  diagnostics() {
    return Object.freeze({
      activeRuns: this.#open,
      waitingRuns: this.#waiting ? 1 : 0,
      subscribers: this.#listeners.size,
      owners: this.#owners,
      notificationPending: this.#notification,
    });
  }
  subscribe = (listener: () => void): (() => void) => {
    if (this.#disposed || this.#listeners.size >= 64) {
      throw new Error("STORE_SUBSCRIPTION_LIMIT");
    }
    const subscription = { notify: listener };
    this.#listeners.add(subscription);
    return () => {
      this.#listeners.delete(subscription);
    };
  };
  #previousData(): PublicSnapshot<B> | undefined {
    if (!this.#options.previousData) {
      return undefined;
    }
    const { status, execution, previousData } = this.#state;
    const outcome = execution.completion?.status;
    if (status === "complete" && (outcome === "full" || outcome === "partial")) {
      return execution;
    }
    // Replacements before initial can carry the same page, never a chain of store snapshots.
    return previousData;
  }
  #set(state: StoreSnapshot<B>, previousData?: PublicSnapshot<B>): void {
    // Inherited fields in error and disposal transitions must never revive the previous page.
    this.#state = Object.freeze(this.#options.previousData ? { ...state, previousData } : state);
    if (this.#notification || this.#disposed) {
      return;
    }
    this.#notification = true;
    queueMicrotask(() => {
      this.#notification = false;
      if (this.#disposed) {
        return;
      }
      // Subscribers added by a callback belong to the next notification.
      for (const listener of [...this.#listeners]) {
        if (!this.#listeners.has(listener)) {
          continue;
        }
        try {
          listener.notify();
        } catch {
          /* Host subscriber failures cannot abandon request ownership. */
        }
      }
    });
  }
  /** React StrictMode may release and reacquire within one turn. Actual unmount disposes at the next microtask. */
  retainOwner = (): (() => void) => {
    if (this.#disposed || this.#owners >= 64) {
      throw new Error("STORE_OWNER_LIMIT");
    }
    this.#owners++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.#owners--;
      queueMicrotask(() => {
        if (!this.#owners) {
          this.dispose();
        }
      });
    };
  };
  #checkDisposed(): void {
    if (this.#disposed) {
      throw new Error("STORE_RUN_LIMIT");
    }
  }
  #openWaiting(): void {
    if (this.#waiting?.ready && this.#open < 2) {
      this.#waiting.open();
    }
  }
  /**
   * Replaces the current run. At most two transports are open; while both are closing, only the
   * latest input waits for a free one.
   */
  run = (raw: I, runOptions: ClientRunOptions = {}): ClientRun => {
    this.#checkDisposed();
    const { delayMs = this.#restMs } = runOptions;
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs >= this.#options.clientBudgetMs) {
      throw new Error("INVALID_RUN_OPTIONS");
    }
    const input = snapshot(this.#options.contract.input, raw, 16384);
    // Host schemas can dispose the store during validation.
    this.#checkDisposed();
    const generation = this.#state.generation + 1;
    const previous = [...this.#runs.values()];
    const controller = new AbortController();
    const options = this.#options;
    this.#set(
      {
        generation,
        status: "running",
        execution: new ProgressiveReducer(options.contract, options.groups, "connecting").snapshot,
        error: null,
        rejection: null,
      },
      this.#previousData(),
    );
    // Abort can precede settlement of open(), the next read or close() by an arbitrary interval.
    const clearPreviousData = () => {
      if (generation === this.#state.generation && this.#state.previousData) {
        this.#set(this.#state);
      }
    };
    if (this.#state.previousData) {
      controller.signal.addEventListener("abort", clearPreviousData, { once: true });
    }
    const isCurrent = () =>
      !this.#disposed && generation === this.#state.generation && !controller.signal.aborted;
    const stop = setTimeout(
      () => controller.abort(new Error("CLIENT_DEADLINE")),
      options.clientBudgetMs,
    );
    let opened = false;
    const execute = async () => {
      let response: BrowserResponse | undefined;
      let reducer: ProgressiveReducer<I, B, S> | undefined;
      let protocol = false;
      // §17.3: the end of the body without complete is an interruption, not a protocol error.
      const finish = (current: ProgressiveReducer<I, B, S>) => {
        if (current.snapshot.phase === "complete") {
          this.#set({
            generation,
            status: "complete",
            execution: current.snapshot,
            error: null,
            rejection: null,
          });
          return;
        }
        current.interrupt();
        this.#set({
          generation,
          status: "interrupted",
          execution: current.snapshot,
          error: "CLIENT_INTERRUPTED",
          rejection: null,
        });
      };
      try {
        if (!isCurrent()) {
          return;
        }
        response = await options.transport.open(
          { query: options.contract.id, input, defer: options.groups },
          controller.signal,
        );
        if (!/^[a-zA-Z0-9._:-]{1,64}$/u.test(response.requestId)) {
          throw new Error("INVALID_RESPONSE_ID");
        }
        if (!isCurrent()) {
          return;
        }
        const current = new ProgressiveReducer(
          options.contract,
          options.groups,
          response.requestId,
        );
        reducer = current;
        protocol = true;
        for await (const raw of parseNdjson(response.chunks, {
          maxEventBytes: options.contract.limits.maxEventBytes,
          maxResponseBytes: options.contract.limits.maxResponseBytes,
          maxEvents: options.groups.length + 2,
        })) {
          if (!isCurrent()) {
            break;
          }
          current.accept(raw);
          if (!isCurrent()) {
            break;
          }
          if (current.snapshot.phase !== "complete") {
            this.#set({
              generation,
              status: "running",
              execution: current.snapshot,
              error: null,
              rejection: null,
            });
          }
        }
        if (isCurrent()) {
          finish(current);
        }
      } catch (error) {
        if (reducer && error instanceof TransportInterruption && isCurrent()) {
          finish(reducer);
        } else if (error instanceof TransportRejection && isCurrent()) {
          this.#set({
            ...this.#state,
            status: "error",
            error: "REJECTED",
            rejection: Object.freeze({ status: error.status, code: error.code }),
          });
        } else if (!this.#disposed && generation === this.#state.generation) {
          this.#set({
            ...this.#state,
            status: controller.signal.aborted ? "cancelled" : "error",
            error: clientError(controller.signal, protocol),
          });
        }
      } finally {
        try {
          await response?.close();
        } catch {
          if (!this.#disposed && generation === this.#state.generation) {
            if (controller.signal.aborted) {
              this.#set({
                ...this.#state,
                status: "cancelled",
                error: clientError(controller.signal, protocol),
              });
            } else {
              this.#set({ ...this.#state, status: "error", error: "TRANSPORT_ERROR" });
            }
          }
        }
        clearTimeout(stop);
        controller.signal.removeEventListener("abort", clearPreviousData);
        this.#runs.delete(generation);
        if (opened) {
          this.#open--;
          this.#openWaiting();
        }
        if (
          !this.#disposed &&
          generation === this.#state.generation &&
          controller.signal.aborted &&
          this.#state.status === "running"
        ) {
          this.#set({
            ...this.#state,
            status: "cancelled",
            error: clientError(controller.signal, protocol),
          });
        }
      }
    };
    // Both abort handlers and open() can synchronously cancel, dispose or join this run.
    let start!: () => void;
    const settled = new Promise<void>((resolve) => {
      start = () => resolve(execute());
    });
    this.#runs.set(generation, { controller, settled });
    let rest: ReturnType<typeof setTimeout> | undefined;
    // Leaves the waiting place once: to open a transport, or on abort to settle without one.
    const leave = () => {
      clearTimeout(rest);
      controller.signal.removeEventListener("abort", leave);
      if (this.#waiting === waiting) {
        this.#waiting = undefined;
      }
      if (!controller.signal.aborted) {
        opened = true;
        this.#open++;
      }
      start();
    };
    const waiting: WaitingRun = { ready: delayMs === 0, open: leave };
    this.#waiting = waiting;
    controller.signal.addEventListener("abort", leave, { once: true });
    for (const run of previous) {
      run.controller.abort(new Error("CANCELLED"));
    }
    // An abort handler can have cancelled or replaced this run.
    if (delayMs > 0 && !controller.signal.aborted) {
      rest = setTimeout(() => {
        waiting.ready = true;
        this.#openWaiting();
      }, delayMs);
    }
    this.#openWaiting();
    return Object.freeze({
      generation,
      settled,
      cancel: () => {
        controller.abort(new Error("CANCELLED"));
      },
    });
  };
  cancel = (): void => {
    for (const run of [...this.#runs.values()]) {
      run.controller.abort(new Error("CANCELLED"));
    }
  };
  dispose = (): void => {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#set({ ...this.#state, status: "disposed" });
    this.#listeners.clear();
    this.cancel();
  };
  async settled(): Promise<void> {
    await Promise.all([...this.#runs.values()].map((run) => run.settled));
  }
}
export function createQueryStore<I, B extends Entity, S extends Schemas>(
  options: StoreOptions<I, B, S>,
): QueryStore<I, B, S> {
  return new QueryStore(options);
}
