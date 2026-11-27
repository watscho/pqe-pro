export type ProviderStartupStage =
  | "store_verify"
  | "store_claim"
  | "store_reconcile"
  | "provider_construct"
  | "application_listen"
  | "metrics_listen";

type StartupCause =
  | "connection_timeout"
  | "connection_failure"
  | "tls_verification"
  | "sql_timeout"
  | "identity_guard"
  | "durability_guard"
  | "stale_owner"
  | "transaction_not_started"
  | "transaction_uncertain"
  | "other";

function ownValue(error: Error, key: string): unknown {
  return Object.getOwnPropertyDescriptor(error, key)?.value;
}

function category(error: Error): StartupCause {
  const message = ownValue(error, "message");
  const code = ownValue(error, "code");

  if (
    message === "timeout expired" ||
    message === "timeout exceeded when trying to connect" ||
    message === "Connection terminated due to connection timeout" ||
    code === "ETIMEDOUT"
  ) {
    return "connection_timeout";
  }
  if (message === "Query read timeout" || code === "57014" || code === "55P03") {
    return "sql_timeout";
  }
  if (
    code === "CERT_HAS_EXPIRED" ||
    code === "CERT_NOT_YET_VALID" ||
    code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT"
  ) {
    return "tls_verification";
  }
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    message === "Connection terminated unexpectedly"
  ) {
    return "connection_failure";
  }
  if (message === "PROVIDER_STORE_IDENTITY_GUARD" || message === "FOREIGN_PROVIDER_IDENTITY") {
    return "identity_guard";
  }
  if (
    message === "CONTROL_STORE_DURABILITY_GUARD" ||
    message === "PROVIDER_STORE_DURABILITY_GUARD"
  ) {
    return "durability_guard";
  }
  if (message === "STALE_PROVIDER_OWNER" || message === "UNTRUSTED_PROVIDER_FENCE") {
    return "stale_owner";
  }
  if (message === "PROVIDER_STORE_REJECTED") {
    const disposition = ownValue(error, "disposition");
    if (disposition === "uncertain") {
      return "transaction_uncertain";
    }
    if (disposition === "not_started") {
      return "transaction_not_started";
    }
  }
  return "other";
}

/** Emit only fixed categories; never copy messages, stacks, SQL, configuration or provider bodies. */
export function providerStartupDiagnostic(stage: ProviderStartupStage, failure: unknown) {
  const visited = new Set<Error>();
  let current: unknown = failure;
  let cause: StartupCause = "other";
  let transactionDisposition: "not_started" | "uncertain" | null = null;

  for (let depth = 0; depth < 6; depth++) {
    if (!(current instanceof Error) || visited.has(current)) {
      break;
    }
    visited.add(current);
    const next = category(current);
    if (next !== "other") {
      cause = next;
    }
    if (next === "transaction_uncertain") {
      transactionDisposition = "uncertain";
    } else if (next === "transaction_not_started" && transactionDisposition === null) {
      transactionDisposition = "not_started";
    }
    current = ownValue(current, "cause");
  }

  return Object.freeze({ event: "provider_startup_failed", stage, cause, transactionDisposition });
}
