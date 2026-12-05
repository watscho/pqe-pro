import { classifyDatabaseError } from "./database-diagnostic.ts";

export type ProviderStartupStage =
  | "store_verify"
  | "store_claim"
  | "store_reconcile"
  | "provider_construct"
  | "application_listen"
  | "metrics_listen";

export type ControlStartupStage =
  | "store_verify"
  | "authority_election"
  | "control_construct"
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
  | "authority_already_owned"
  | "transaction_not_started"
  | "transaction_uncertain"
  | "other";

function ownValue(error: Error, key: string): unknown {
  return Object.getOwnPropertyDescriptor(error, key)?.value;
}

function category(error: Error): StartupCause {
  const message = ownValue(error, "message");
  const facts = classifyDatabaseError(error);

  // A statement or lock timeout is an SQL timeout; every other transport fact comes from one table.
  if (
    message === "Query read timeout" ||
    facts.sqlState === "57014" ||
    facts.sqlState === "55P03"
  ) {
    return "sql_timeout";
  }
  if (facts.category === "timeout") {
    return "connection_timeout";
  }
  if (facts.category === "tls") {
    return "tls_verification";
  }
  if (facts.category === "connection") {
    return "connection_failure";
  }
  if (
    message === "PROVIDER_STORE_IDENTITY_GUARD" ||
    message === "FOREIGN_PROVIDER_IDENTITY" ||
    message === "CONTROL_STORE_IDENTITY_GUARD"
  ) {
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
  if (message === "AUTHORITY_ALREADY_OWNED") {
    return "authority_already_owned";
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

function startupCause(failure: unknown) {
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

  return { cause, transactionDisposition };
}

/** Emit only fixed categories; never copy messages, stacks, SQL, configuration or provider bodies. */
export function providerStartupDiagnostic(stage: ProviderStartupStage, failure: unknown) {
  return Object.freeze({ event: "provider_startup_failed", stage, ...startupCause(failure) });
}

/** The control process records the same fixed categories for its own startup stages. */
export function controlStartupDiagnostic(stage: ControlStartupStage, failure: unknown) {
  return Object.freeze({ event: "control_startup_failed", stage, ...startupCause(failure) });
}
