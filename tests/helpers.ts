import type { Clock } from "../src/execution/application/ports.ts";

export class ManualClock implements Clock {
  value = 0;
  #next = 0;
  #timers = new Map<number, { at: number; callback: () => void }>();
  now(): number {
    return this.value;
  }
  schedule(callback: () => void, ms: number): () => void {
    const id = ++this.#next;
    this.#timers.set(id, { at: this.value + ms, callback });
    return () => {
      this.#timers.delete(id);
    };
  }
  advance(ms: number): void {
    const end = this.value + ms;
    while (true) {
      const next = [...this.#timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) {
        break;
      }
      this.value = next[1].at;
      this.#timers.delete(next[0]);
      next[1].callback();
    }
    this.value = end;
  }
}
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
export function deferred<T>() {
  let resolve: (value: T) => void = () => {
    /* Explicit no-op: this callback has no owned work. */
  };
  let reject: (error: unknown) => void = () => {
    /* Explicit no-op: this callback has no owned work. */
  };
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
