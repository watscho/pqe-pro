import { z } from "zod";

const maximumCount = 2147483647;
const count = z.number().int().min(0).max(maximumCount);
const endpointSchema = z.enum(["/v1/query/json", "/v1/query/ndjson", "/v1/enrichment"]);
const statusSchema = z.union([
  z.literal(429),
  z.literal(500),
  z.literal(502),
  z.literal(503),
  z.literal(504),
]);
const resourceSchema = z.strictObject({
  endpoint: endpointSchema,
  status: statusSchema,
  responses: count,
  consoleLogs: count,
});
type Resource = z.infer<typeof resourceSchema>;
const networkCodeSchema = z.enum([
  "ERR_ABORTED",
  "ERR_FAILED",
  "ERR_TIMED_OUT",
  "ERR_NETWORK_CHANGED",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_ABORTED",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_EMPTY_RESPONSE",
  "ERR_HTTP2_PROTOCOL_ERROR",
  "ERR_HTTP2_SERVER_REFUSED_STREAM",
  "ERR_HTTP2_PING_FAILED",
  "ERR_INCOMPLETE_CHUNKED_ENCODING",
  "UNCLASSIFIED",
]);
const networkCounterSchema = z.strictObject({
  endpoint: endpointSchema,
  code: networkCodeSchema,
  count,
});
type NetworkCounter = z.infer<typeof networkCounterSchema>;
const firstNetworkFailureSchema = networkCounterSchema.omit({ count: true }).extend({
  observedAtMs: z.number().nonnegative(),
});
type FirstNetworkFailure = z.infer<typeof firstNetworkFailureSchema>;
const networkSnapshotSchema = z.strictObject({
  page: z.number().int().min(0).max(2),
  overflow: z.boolean(),
  counters: z.array(networkCounterSchema).max(45),
  firstNonAbort: firstNetworkFailureSchema.nullable(),
});

export const browserObservationSnapshotSchema = z
  .strictObject({
    version: z.literal(1),
    unexpectedPageErrors: count.max(32),
    unexpectedConsoleErrors: count.max(32),
    counterOverflow: z.boolean(),
    resources: z.array(resourceSchema.extend({ page: z.number().int().min(0).max(2) })).max(45),
    network: z.array(networkSnapshotSchema).max(3).optional(),
  })
  .superRefine((value, context) => {
    const seen = new Set<string>();

    for (const resource of value.resources) {
      const key = `${resource.page}:${resource.endpoint}:${resource.status}`;

      if (seen.has(key)) {
        context.addIssue({ code: "custom", message: "BROWSER_OBSERVATION_DUPLICATE" });
      }

      seen.add(key);
    }

    const networkPages = new Set<number>();

    for (const network of value.network ?? []) {
      const keys = network.counters.map((counter) => `${counter.endpoint}:${counter.code}`);

      if (
        networkPages.has(network.page) ||
        new Set(keys).size !== keys.length ||
        network.firstNonAbort?.code === "ERR_ABORTED"
      ) {
        context.addIssue({ code: "custom", message: "BROWSER_NETWORK_OBSERVATION_INVALID" });
      }

      networkPages.add(network.page);
    }
  });
export type BrowserObservationSnapshot = z.infer<typeof browserObservationSnapshotSchema>;

/** HTTP failures retain workload failure accounting; successful reply corruption remains invalid. */
export function httpFailureOutcome(status: number): "failed" | "rejected" | undefined {
  if (status === 429 || status === 503) {
    return "rejected";
  }

  if (status === 500 || status === 502 || status === 504) {
    return "failed";
  }

  return undefined;
}

function ownedEndpoint(raw: string, origin: string): Resource["endpoint"] | undefined {
  try {
    const url = new URL(raw);

    if (url.origin !== origin || url.search || url.hash) {
      return undefined;
    }

    const parsed = endpointSchema.safeParse(url.pathname);

    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Retain bounded owned-route/status/code counters, never original browser strings or URLs. */
export class BrowserHttpObservations {
  readonly #origin: string;
  readonly #resources = new Map<string, Resource>();
  readonly #network = new Map<string, NetworkCounter>();
  #firstNetworkFailure: FirstNetworkFailure | null = null;
  #networkOverflow = false;
  #overflow = false;

  constructor(origin: string) {
    const url = new URL(origin);

    if (url.protocol !== "https:" || url.hostname !== "127.0.0.1" || url.origin !== origin) {
      throw new Error("BROWSER_OBSERVATION_ORIGIN");
    }

    this.#origin = origin;
  }

  #increment(
    endpoint: Resource["endpoint"],
    status: Resource["status"],
    field: "responses" | "consoleLogs",
  ) {
    const key = `${endpoint}:${status}`;
    let resource = this.#resources.get(key);

    if (!resource) {
      if (this.#resources.size >= 15) {
        this.#overflow = true;
        return;
      }

      resource = { endpoint, status, responses: 0, consoleLogs: 0 };
      this.#resources.set(key, resource);
    }

    if (resource[field] === maximumCount) {
      this.#overflow = true;
      return;
    }

    resource[field] += 1;
  }

  response(url: string, status: number): void {
    if (httpFailureOutcome(status) === undefined) {
      return;
    }

    const endpoint = ownedEndpoint(url, this.#origin);
    const parsedStatus = statusSchema.safeParse(status);

    if (endpoint && parsedStatus.success) {
      this.#increment(endpoint, parsedStatus.data, "responses");
    }
  }

  console(text: string, argumentsCount: number, url: string, lineNumber: number): boolean {
    if (argumentsCount !== 0 || lineNumber !== 0 || text.length > 256) {
      return false;
    }

    const match =
      /^Failed to load resource: the server responded with a status of (429|500|502|503|504)(?: \([^\r\n)]{0,64}\))?$/u.exec(
        text,
      );
    const endpoint = ownedEndpoint(url, this.#origin);

    if (match?.[1] === undefined || !endpoint) {
      return false;
    }

    const status = statusSchema.parse(Number(match[1]));
    this.#increment(endpoint, status, "consoleLogs");

    return true;
  }

  /** Diagnostic only: transport failures retain their original attempt and console classifications. */
  requestFailed(url: string, errorText: string | undefined, observedAtMs: number): void {
    const endpoint = ownedEndpoint(url, this.#origin);

    if (!endpoint) {
      return;
    }

    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      this.#networkOverflow = true;
      return;
    }

    const candidate =
      errorText !== undefined && errorText.length <= 96 && errorText.startsWith("net::")
        ? errorText.slice(5)
        : undefined;
    const parsed = networkCodeSchema.safeParse(candidate);
    const code = parsed.success ? parsed.data : "UNCLASSIFIED";
    const key = `${endpoint}:${code}`;
    const counter = this.#network.get(key);

    if (counter) {
      if (counter.count === maximumCount) {
        this.#networkOverflow = true;
      } else {
        counter.count += 1;
      }
    } else if (this.#network.size < 45) {
      this.#network.set(key, { endpoint, code, count: 1 });
    } else {
      this.#networkOverflow = true;
    }

    if (code !== "ERR_ABORTED" && this.#firstNetworkFailure === null) {
      this.#firstNetworkFailure = { endpoint, code, observedAtMs };
    }
  }

  networkSnapshot() {
    return {
      overflow: this.#networkOverflow,
      counters: [...this.#network.values()].map((counter) => Object.freeze({ ...counter })),
      firstNonAbort: this.#firstNetworkFailure
        ? Object.freeze({ ...this.#firstNetworkFailure })
        : null,
    };
  }

  get overflow(): boolean {
    return this.#overflow;
  }

  snapshot(): readonly Readonly<Resource>[] {
    return [...this.#resources.values()].map((resource) => Object.freeze({ ...resource }));
  }
}

export function browserObservationSnapshot(
  errors: readonly ("BROWSER_PAGE_ERROR" | "BROWSER_CONSOLE_ERROR")[],
  observations: readonly BrowserHttpObservations[],
): BrowserObservationSnapshot {
  if (errors.length > 32 || observations.length > 3) {
    throw new Error("BROWSER_OBSERVATION_BOUND");
  }

  return browserObservationSnapshotSchema.parse({
    version: 1,
    unexpectedPageErrors: errors.filter((code) => code === "BROWSER_PAGE_ERROR").length,
    unexpectedConsoleErrors: errors.filter((code) => code === "BROWSER_CONSOLE_ERROR").length,
    counterOverflow: observations.some((observation) => observation.overflow),
    resources: observations.flatMap((observation, page) =>
      observation.snapshot().map((resource) => ({ page, ...resource })),
    ),
    network: observations.map((observation, page) => ({ page, ...observation.networkSnapshot() })),
  });
}

export function browserObservationsClean(value: BrowserObservationSnapshot): boolean {
  return (
    value.unexpectedPageErrors === 0 &&
    value.unexpectedConsoleErrors === 0 &&
    !value.counterOverflow &&
    value.resources.every((resource) => resource.consoleLogs <= resource.responses)
  );
}
