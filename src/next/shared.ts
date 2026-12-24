import { connection } from "./connection.ts";

interface Closable {
  close(): Promise<void>;
}
interface Slot {
  create: () => Promise<Closable>;
  running?: { readonly create: Slot["create"]; readonly instance: Promise<Closable> } | undefined;
}

const key = Symbol.for("@pqe-pro/next/shared");
const host = globalThis as Record<symbol, Map<string, Slot> | undefined>;

export interface SharedPqe<P extends Closable> {
  (): Promise<P>;
  /** For the shutdown of the process. Without a running instance there is nothing to close. */
  close(): Promise<void>;
}

/**
 * One instance per process, although Next.js evaluates a module once for each route, page and
 * `instrumentation.ts`. `create` runs at the first use, but never during a build: a page that asks
 * for the instance becomes dynamic. A failed start is not kept: the next use tries again.
 *
 * In development the newest code wins. After an edit, or once Next.js has compiled another route,
 * the next use creates a new instance, and the one before it drains and closes.
 *
 * An application with several instances gives each its own `name`.
 */
export function sharedPqe<P extends Closable>(
  create: () => Promise<P>,
  name = "default",
): SharedPqe<P> {
  const slots = (host[key] ??= new Map<string, Slot>());
  const slot = slots.get(name) ?? { create };
  slots.set(name, slot);
  if (process.env.NODE_ENV !== "production") {
    // An edited module looks the same from here as its copy for another route, so both count.
    slot.create = create;
  }
  const current = () => {
    const { running } = slot;
    if (running?.create === slot.create) {
      return running.instance as Promise<P>;
    }
    void running?.instance
      .then((outdated) => outdated.close())
      // Whoever used it has seen a failed start, and its replacement does not depend on the end.
      .catch(() => undefined);

    // An async function also turns an exception of `create` into a rejection.
    const start = async () => slot.create();
    const next = { create: slot.create, instance: start() };
    slot.running = next;
    next.instance.catch(() => {
      if (slot.running === next) {
        slot.running = undefined;
      }
    });
    // All callers under one name pass the same module's `create`.
    return next.instance as Promise<P>;
  };
  const shared = async () => {
    if (process.env.NEXT_PHASE === "phase-production-build") {
      await connection();
      // Reached only by a page that insists on being static.
      throw new Error("PQE_NOT_AVAILABLE_IN_BUILD");
    }
    return current();
  };
  return Object.assign(shared, {
    async close() {
      // Whoever used it has seen a failed start.
      const instance = await slot.running?.instance.catch(() => undefined);
      await instance?.close();
    },
  });
}
