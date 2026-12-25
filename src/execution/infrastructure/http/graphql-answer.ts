import * as z from "zod";
import { SourceFailure } from "../../application/source-failure.ts";

/** Where an answer failed. The message of the service stays out: it can quote variables. */
export interface GraphqlError {
  /** Field names, aliases and list positions; empty if the service named no place. */
  readonly path: readonly (string | number)[];
  readonly code: string | null;
}

/** Codes that speak about the service, as HTTP 429 and 5xx do. GraphQL standardises none. */
const serviceErrors: readonly string[] = [
  "INTERNAL_SERVER_ERROR",
  "RATE_LIMIT",
  "RATE_LIMITED",
  "SERVICE_UNAVAILABLE",
  "THROTTLED",
];
export const graphqlCode = z.string().regex(/^[\w.-]{1,64}$/u);
const place = z.union([
  z.string().regex(/^[_A-Za-z][_0-9A-Za-z]{0,127}$/u),
  z.number().int().nonnegative(),
]);
const position = z.object({ line: z.number().int(), column: z.number().int() });
/** Optional parts that a service fills in its own way count as missing. */
const lenient = <T>(schema: z.ZodType<T>) => schema.optional().catch(undefined);
const answerSchema = z.object({
  data: z.record(z.string(), z.unknown()).nullish(),
  errors: z
    .array(
      z.object({
        path: lenient(z.array(place)),
        locations: lenient(z.array(position)),
        extensions: lenient(z.object({ code: lenient(graphqlCode) })),
        /** GitHub puts its codes here. */
        type: lenient(graphqlCode),
      }),
    )
    .min(1)
    .nullish(),
});

/** A schema for calls with `partial: true`: what arrived, next to the places that failed. */
export function graphqlPartial<T>(
  data: z.ZodType<T>,
): z.ZodType<{ readonly data: T; readonly errors: readonly GraphqlError[] }> {
  const error = z.strictObject({
    path: z.array(z.union([z.string(), z.number()])),
    code: z.string().nullable(),
  });
  return z.strictObject({ data, errors: z.array(error) });
}

/**
 * The first error that affects the value at `path`: at the value, inside it, or around it. An error
 * without a place affects every value.
 */
export function graphqlErrorAt(
  errors: readonly GraphqlError[],
  ...path: readonly (string | number)[]
): GraphqlError | undefined {
  return errors.find((error) =>
    error.path.slice(0, path.length).every((step, index) => step === path[index]),
  );
}

export interface AnswerRules {
  readonly operation: string;
  readonly partial: boolean;
  /** Codes of the service that count as its failures, next to the usual ones. */
  readonly serviceErrors: readonly string[];
}

/** Turns the body of a GraphQL answer into `data`, both parts of a partial one, or a failure. */
export function readGraphqlAnswer(body: unknown, rules: AnswerRules): unknown {
  const { success, data: answer } = answerSchema.safeParse(body);
  if (!success || !(answer.data ?? answer.errors)) {
    throw new SourceFailure("invalid_response", "INVALID_RESULT", {
      cause: new Error(`NOT_A_GRAPHQL_RESPONSE: ${rules.operation}`),
    });
  }
  const { data } = answer;
  const errors = (answer.errors ?? []).map(({ path, locations, extensions, type }) => ({
    path: path ?? [],
    code: extensions?.code ?? type ?? null,
    location: locations?.[0],
  }));
  if (data && !errors.length) {
    return rules.partial ? { data, errors } : data;
  }
  // `data` is missing if the query was refused before it ran. If it ran, a field failed.
  const refused = data === undefined;
  const cause = errors.find(({ code }) =>
    code === null ? refused : !serviceErrors.includes(code) && !rules.serviceErrors.includes(code),
  );
  // If the service failed and nothing arrived, there is no part to keep.
  if (data && rules.partial && (cause ?? Object.values(data).some((value) => value !== null))) {
    return { data, errors: errors.map(({ path, code }) => ({ path, code })) };
  }
  if (!cause) {
    throw new SourceFailure("server", "UPSTREAM_ERROR");
  }
  const { path, code, location } = cause;
  const where = location ? `${String(location.line)}:${String(location.column)}` : "";
  const reason = refused ? "GRAPHQL_REQUEST_REFUSED" : "GRAPHQL_FIELD_FAILED";
  const details = [rules.operation, refused ? where : path.join("."), code];
  throw new SourceFailure("rejected", "UPSTREAM_ERROR", {
    cause: new Error(`${reason}: ${details.filter(Boolean).join(" ")}`),
  });
}
