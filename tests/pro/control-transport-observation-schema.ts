import { z } from "zod";

/** Socket counters are cumulative observations, never dispatch or physical settlement proof. */
export const controlTransportObservationSchema = z.strictObject({
  event: z.literal("worker_control_transport_error"),
  commandId: z.uuid(),
  path: z.enum(["/v1/control", "/v1/lookup"]),
  errorCode: z.enum([
    "ECONNRESET",
    "EPIPE",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ABORT_ERR",
    "ERR_STREAM_PREMATURE_CLOSE",
    "ERR_STREAM_DESTROYED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "CERT_HAS_EXPIRED",
    "OTHER",
  ]),
  reusedSocket: z.boolean(),
  socketAssigned: z.boolean(),
  socketBytesWritten: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  requestFinished: z.boolean(),
  requestDestroyed: z.boolean(),
  responseStarted: z.boolean(),
  recordedAtUnixMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export type ControlTransportObservation = z.infer<typeof controlTransportObservationSchema>;
