import { channel } from "node:diagnostics_channel";
import { ClientRequest, IncomingMessage } from "node:http";
import { z } from "zod";
import { phaseRecordSchema } from "../../src/telemetry/phase.ts";

/** scripts/ci-annotate-tap.mjs copies diagnostics with this prefix into the failure annotation. */
export const failureDiagnosticPrefix = "failure diagnostic: ";

const maximumFailures = 16;
const knownRoutes = new Set([
  "/v1/query/json",
  "/v1/query/ndjson",
  "/v1/enrichment",
  "/metrics",
  "/health/ready",
]);
const requestIdSchema = z.uuid();
const recentPhasesSchema = z.object({
  telemetry: z.object({ recentPhases: z.array(phaseRecordSchema).max(32) }),
});

export interface HttpFailure {
  readonly generation: string;
  readonly route: string;
  readonly status: number;
  readonly requestId: string | null;
}

/**
 * Records route, status and request ID of every non-200 response from the watched workers.
 * Headers, bodies and credentials are never read.
 */
export function observeHttpFailures(record: (failure: HttpFailure) => void) {
  const generations = new Map<string, string>();
  const responses = channel("http.client.response.finish");
  let recorded = 0;
  const observe = (message: unknown) => {
    if (
      recorded >= maximumFailures ||
      typeof message !== "object" ||
      message === null ||
      !("request" in message) ||
      !(message.request instanceof ClientRequest) ||
      !("response" in message) ||
      !(message.response instanceof IncomingMessage)
    ) {
      return;
    }
    const host = message.request.getHeader("host");
    const status = message.response.statusCode;
    const generation = typeof host === "string" ? generations.get(host) : undefined;
    if (!generation || status === undefined || status === 200) {
      return;
    }
    recorded++;
    const { path } = message.request;
    const requestId = requestIdSchema.safeParse(message.response.headers["x-pqe-request-id"]);
    record({
      generation,
      route: knownRoutes.has(path) ? path : "other",
      status,
      requestId: requestId.success ? requestId.data : null,
    });
  };
  responses.subscribe(observe);
  return {
    watch(worker: { readonly origin: string; readonly binding: { readonly generation: string } }) {
      generations.set(new URL(worker.origin).host, worker.binding.generation);
    },
    stop() {
      responses.unsubscribe(observe);
    },
  };
}

/** The worker's own recent phases of one request, as `phase/kind outcome reason elapsedMs`. */
export function requestPhases(metrics: unknown, requestId: string | null): readonly string[] {
  const parsed = recentPhasesSchema.safeParse(metrics);
  if (!parsed.success || requestId === null) {
    return [];
  }
  return parsed.data.telemetry.recentPhases
    .filter((record) => record.requestId === requestId)
    .map(
      (record) =>
        `${record.phase}/${record.kind} ${record.outcome} ${record.reason} ${record.elapsedMs.toFixed(1)}`,
    );
}
