import type { ExecutionTracing } from "../execution/application/execution-tracing.ts";

export interface OpenTelemetrySpan {
  setAttribute(name: string, value: string): unknown;
  setStatus(status: { readonly code: 2 }): unknown;
  end(): void;
}

/** Pass the host's Tracer and the context and trace APIs from @opentelemetry/api. */
export interface OpenTelemetryTracingOptions<Context, Span extends OpenTelemetrySpan> {
  readonly tracer: {
    startSpan(
      name: string,
      options: { readonly attributes: Readonly<Record<string, string>> },
      parent: Context,
    ): Span;
  };
  readonly context: { active(): Context };
  readonly trace: { setSpan(context: Context, span: Span): Context };
}

function finish(
  span: OpenTelemetrySpan,
  attributes: Readonly<Record<string, string>>,
  error: boolean,
): void {
  try {
    for (const [name, value] of Object.entries(attributes)) {
      span.setAttribute(name, value);
    }
    if (error) {
      span.setStatus({ code: 2 }); // OpenTelemetry SpanStatusCode.ERROR
    }
  } finally {
    span.end();
  }
}

export function openTelemetryTracing<Context, Span extends OpenTelemetrySpan>(
  options: OpenTelemetryTracingOptions<Context, Span>,
): ExecutionTracing {
  const { tracer, context, trace } = options;
  return {
    start(mode) {
      const active = context.active();
      const execution = tracer.startSpan(
        "pqe.execution",
        { attributes: { "pqe.execution.mode": mode } },
        active,
      );
      let parent: Context;
      try {
        parent = trace.setSpan(active, execution);
      } catch (error) {
        execution.end();
        throw error;
      }
      return {
        startSource(source, kind) {
          const span = tracer.startSpan(
            "pqe.source.call",
            { attributes: { "pqe.source.id": source, "pqe.task.kind": kind } },
            parent,
          );
          return {
            end({ outcome, reason }) {
              finish(
                span,
                { "pqe.source.outcome": outcome, "pqe.source.reason": reason },
                outcome === "failed" || outcome === "rejected",
              );
            },
          };
        },
        end(query, outcome, cleanup) {
          finish(
            execution,
            {
              "pqe.query.id": query,
              "pqe.execution.outcome": outcome,
              "pqe.cleanup.disposition": cleanup,
            },
            outcome === "failed" || outcome === "preinitial_failed" || cleanup === "quarantined",
          );
        },
      };
    },
  };
}
