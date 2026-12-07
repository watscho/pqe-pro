import type { CallContext, TelemetryPhase } from "./generic-contracts.ts";
import type { CleanupReport, LogicalOutcome } from "./generic-engine.ts";

export type ExecutionTraceMode = "stream" | "aggregate" | "enrichment";
export type SourceCallTraceResult = Pick<TelemetryPhase, "outcome" | "reason">;

export interface SourceCallTrace {
  end(result: SourceCallTraceResult): void;
}

export interface ExecutionTrace {
  startSource(source: string, kind: CallContext["kind"]): SourceCallTrace;
  end(
    query: string,
    outcome: LogicalOutcome["status"],
    cleanup: CleanupReport["disposition"],
  ): void;
}

/** Observes engine-owned executions. Operations are synchronous and must return promptly. */
export interface ExecutionTracing {
  start(mode: ExecutionTraceMode): ExecutionTrace;
}

export function observeTrace<T>(observe: () => T): T | undefined {
  try {
    return observe();
  } catch {
    // Tracing has no authority over execution or resource ownership.
    return undefined;
  }
}
