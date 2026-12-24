import type { ErrorReport } from "../../application/error-report.ts";

const windowMs = 10_000;
const maxEntriesPerPlace = 3;
const maxCauses = 4;
const maxStackCharacters = 8192;

function property(value: object, key: string): string {
  const found: unknown = Reflect.get(value, key);
  return typeof found === "string" ? found : "";
}
/**
 * Only messages and stacks. HTTP and database clients attach the request with its credentials to
 * their errors as further properties, and `console.error(error)` would print those.
 */
function describe(error: unknown, causes = maxCauses): string {
  if (typeof error === "string") {
    return error.slice(0, maxStackCharacters);
  }
  // Not `instanceof Error`: an error of another realm, such as a test runner's, is not one here.
  if (typeof error !== "object" || error === null || !property(error, "message")) {
    return `A thrown value without a message: ${error === null ? "null" : typeof error}`;
  }
  const message = property(error, "message");
  const stack = property(error, "stack");
  // A message that was set after construction, as in schema errors, is not part of the stack.
  const text = stack.includes(message)
    ? stack
    : `${property(error, "name") || "Error"}: ${message}\n${stack}`;
  const own = text.slice(0, maxStackCharacters);
  const cause: unknown = Reflect.get(error, "cause");
  return cause === undefined || causes === 0
    ? own
    : `${own}\nCaused by: ${describe(cause, causes - 1)}`;
}

/**
 * The observer of `createPqe` when the host gives none. Entries are limited per place, a query with
 * its stage and group, so that one broken loader neither floods the log nor hides another.
 */
export function errorLog(
  write: (entry: string) => void = (entry) => {
    console.error(entry);
  },
  now: () => number = () => performance.now(),
): (report: ErrorReport) => void {
  // Bounded by the registered queries: a request for an unknown one reports no query.
  const places = new Map<string, { since: number; written: number; omitted: number }>();
  return ({ error, group, query, requestId, stage }) => {
    const place = `${query ?? "no query"}, ${group === null ? stage : `${stage} ${group}`}`;
    let entry = places.get(place);
    let omitted = 0;
    if (!entry || now() - entry.since >= windowMs) {
      omitted = entry?.omitted ?? 0;
      entry = { since: now(), written: 0, omitted: 0 };
      places.set(place, entry);
    }
    if (entry.written === maxEntriesPerPlace) {
      entry.omitted++;
      return;
    }
    entry.written++;
    const skipped = omitted ? `, ${omitted} earlier errors here were left out` : "";
    write(`[pqe] ${place}, request ${requestId}${skipped}\n${describe(error)}`);
  };
}
