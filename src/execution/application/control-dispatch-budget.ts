import { AuthorityError } from "./authority-error.ts";
import type { Clock } from "./ports.ts";

/** Trusted, process-local admission budget; never part of a command or its durable hash. */
export interface ControlDispatchBudget {
  readonly clock: Clock;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
}

export function assertControlDispatchOpen(budget: ControlDispatchBudget | undefined): void {
  if (!budget) {
    return;
  }

  const now = budget.clock.now();

  if (!Number.isFinite(now) || !Number.isFinite(budget.deadlineAtMs)) {
    throw new AuthorityError("not_started", "CONTROL_REJECTED");
  }

  if (budget.signal.aborted || now >= budget.deadlineAtMs) {
    throw new AuthorityError("not_started", "OVERLOADED");
  }
}
