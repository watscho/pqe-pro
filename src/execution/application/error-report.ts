import { AdmissionError } from "./admission.ts";
import { AuthorityError } from "./authority-error.ts";
import { QueryRejection, type QueryRejectionCode } from "./query-rejection.ts";
import { TaskFailure } from "./task-boundary.ts";

/** One failure that a correct application does not produce. It names no tenant, user or input. */
export interface ErrorReport {
  /**
   * What host code threw, or why its result was refused, with the reason as `cause`. It may hold
   * private data, so it belongs in the host's own log and never in an answer.
   */
  readonly error: unknown;
  /** The same id as in `x-pqe-request-id`, in the problem document and in every event. */
  readonly requestId: string;
  readonly query: string | null;
  readonly stage: "request" | "identity" | "authorization" | "root" | "group" | "engine";
  readonly group: string | null;
}
/** Runs synchronously inside the request. Its exceptions and rejections are ignored. */
export type ErrorObserver = (report: ErrorReport) => void | Promise<void>;

const expectedRejections: ReadonlySet<QueryRejectionCode> = new Set([
  "INVALID_REQUEST",
  "INVALID_CURSOR",
  "UNSUPPORTED_PROTOCOL",
  "QUERY_NOT_FOUND",
  "UNAUTHENTICATED",
  "FORBIDDEN",
]);
/** Closed on purpose: a code that is missing here is reported, never silent. */
const expectedFailures: ReadonlySet<string> = new Set([
  // Refused requests.
  "AUTHENTICATION_FAILED",
  "IDENTITY_EVIDENCE_LIMIT",
  "INVALID_CONTENT_TYPE",
  "INVALID_GROUPS",
  "INVALID_REQUEST",
  "NOT_ACCEPTABLE",
  "RATE_LIMITED",
  "REQUEST_LIMIT",
  "REQUEST_TOO_LARGE",
  // Capacity and sources that are switched off, closed or down. Telemetry counts them.
  "CIRCUIT_OPEN",
  "ENGINE_NOT_READY",
  "FEATURE_DISABLED",
  "OVERLOADED",
  "SOURCE_CLOSED",
  "SOURCE_DEBT",
  // Deadlines, cancellation and a client that has left.
  "CANCELLED",
  "CHANNEL_CLOSED",
  "DEADLINE_EXCEEDED",
  "GROUP_TIMEOUT",
  "PREPARATION_TIMEOUT",
  "ROOT_TIMEOUT",
  "SERVER_SHUTDOWN",
  "UPSTREAM_TIMEOUT",
  "WRITE_FAILED",
]);
export function expectedFailure(error: unknown): boolean {
  if (error instanceof QueryRejection) {
    return expectedRejections.has(error.code);
  }
  if (error instanceof AdmissionError || error instanceof AuthorityError) {
    return true;
  }
  if (!(error instanceof TaskFailure)) {
    return false;
  }
  // An adapter gives a reason only for a request that the host built wrongly, such as invalid SQL.
  // An outage has none: it would report every request, and telemetry counts it.
  return error.code === "UPSTREAM_ERROR"
    ? error.cause === undefined
    : expectedFailures.has(error.code);
}
export function reportError(host: { readonly onError?: ErrorObserver }, report: ErrorReport): void {
  if (!host.onError || expectedFailure(report.error)) {
    return;
  }
  try {
    const result = host.onError(Object.freeze(report));
    if (result instanceof Promise) {
      void result.catch(() => undefined);
    }
  } catch {
    /* An observer never changes the outcome of a request. */
  }
}
