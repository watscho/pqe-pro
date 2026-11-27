import { z } from "zod";

export const connectionTimingPhase = z.enum([
  "tcp_start",
  "tcp_ready",
  "tls_start",
  "tls_created",
  "tls_ready",
  "startup_queued",
  "auth_sasl",
  "auth_continue",
  "auth_final",
  "auth_ok",
  "auth_response_queued",
  "backend_key_received",
  "ready_received",
  "transport_error",
  "transport_close",
  "observation_cutoff",
]);

const duration = z.number().min(0).max(60000);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const connectionTimingSchema = z.strictObject({
  event: z.literal("worker_postgres_connection_timing"),
  outcome: z.enum(["ready", "closed_before_ready", "error", "observation_cutoff"]),
  events: z
    .array(
      z.strictObject({
        phase: connectionTimingPhase,
        elapsedMs: duration,
        userUs: counter,
        systemUs: counter,
      }),
    )
    .min(1)
    .max(32),
  maxEventLoopDelayMs: duration,
  throttledPeriods: counter.nullable(),
  throttledUs: counter.nullable(),
  truncated: z.boolean(),
});

export type ConnectionTiming = z.infer<typeof connectionTimingSchema>;
