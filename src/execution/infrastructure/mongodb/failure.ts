import * as z from "zod";
import { SourceFailure } from "../../application/source-failure.ts";

const refusalSchema = z.object({
  code: z.number().int().nonnegative(),
  codeName: z
    .string()
    .regex(/^\w{1,64}$/u)
    .optional(),
});
/**
 * Codes that say that the account or the registered query is wrong. Every other named code counts
 * as a failure of the server. Codes without a name of their own come as `Location…`; the server
 * uses them to refuse a query, so they belong here too.
 */
const mistakes: ReadonlySet<string> = new Set([
  "AuthenticationFailed",
  "BadValue",
  "CommandNotFound",
  "ConversionFailure",
  "FailedToParse",
  "IndexNotFound",
  "InvalidNamespace",
  "InvalidOptions",
  "InvalidPipelineOperator",
  "MechanismUnavailable",
  "NamespaceNotFound",
  "NoQueryExecutionPlans",
  "TypeMismatch",
  "Unauthorized",
  "UserNotFound",
]);
/** The member no longer serves this kind of read, or stops; other members must be asked. */
const departures: ReadonlySet<string> = new Set([
  "InterruptedAtShutdown",
  "InterruptedDueToReplStateChange",
  "NotPrimaryNoSecondaryOk",
  "NotPrimaryOrSecondary",
  "NotWritablePrimary",
  "PrimarySteppedDown",
  "ShutdownInProgress",
]);

/** A reason for the host; it names registered things and codes of the server, never a value. */
export function refused(reason: string): SourceFailure {
  return new SourceFailure("rejected", "UPSTREAM_ERROR", { cause: new Error(reason) });
}
export function unusable(reason?: string): SourceFailure {
  return new SourceFailure(
    "invalid_response",
    "INVALID_RESULT",
    reason === undefined ? undefined : { cause: new Error(reason) },
  );
}
export const outage = (): SourceFailure => new SourceFailure("transport", "UPSTREAM_ERROR");

/** An answer with `ok: 0`. The message of the server quotes the query, so only its code goes on. */
export class MongodbRefusal extends SourceFailure {
  readonly departed: boolean;

  constructor(answer: unknown, label: string) {
    const parsed = refusalSchema.safeParse(answer);
    const name = parsed.data?.codeName ?? "";
    if (name === "MaxTimeMSExpired") {
      super("server", "UPSTREAM_TIMEOUT");
    } else if (mistakes.has(name) || name.startsWith("Location")) {
      super("rejected", "UPSTREAM_ERROR", {
        cause: new Error(`MONGODB_REFUSED: ${label} ${String(parsed.data?.code)} ${name}`),
      });
    } else {
      super("server", "UPSTREAM_ERROR");
    }
    this.departed = departures.has(name);
  }
}
