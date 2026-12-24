import { TaskFailure } from "./task-boundary.ts";

/**
 * Trusted adapter classification; business rejection and invalid data are separate from
 * transport/server health. A `cause` reaches the host's log: it must hold no credentials, parameters
 * or upstream body, and an `UPSTREAM_ERROR` has one only if the host's own request was wrong.
 */
export class SourceFailure extends TaskFailure {
  readonly category: "transport" | "server" | "invalid_response" | "rejected";

  constructor(
    category: SourceFailure["category"],
    code: "UPSTREAM_ERROR" | "UPSTREAM_TIMEOUT" | "INVALID_RESULT" | "RESPONSE_LIMIT",
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.category = category;
  }
}
