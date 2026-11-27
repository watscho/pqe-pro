import { TaskFailure } from "./task-boundary.ts";

/** Trusted adapter classification; business rejection and invalid data are separate from transport/server health. */
export class SourceFailure extends TaskFailure {
  readonly category: "transport" | "server" | "invalid_response" | "rejected";

  constructor(
    category: SourceFailure["category"],
    code: "UPSTREAM_ERROR" | "UPSTREAM_TIMEOUT" | "INVALID_RESULT" | "RESPONSE_LIMIT",
  ) {
    super(code);
    this.category = category;
  }
}
