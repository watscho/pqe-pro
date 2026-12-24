import * as z from "zod";

export const authorityErrorCodeSchema = z.enum([
  "OVERLOADED",
  "GENERATION_FENCED",
  "STALE_AUTHORITY_EPOCH",
  "CONTROL_REJECTED",
  "CONTROL_UNAVAILABLE",
]);
export const authorityCommandDiagnosticSchema = z.strictObject({
  rpcOutcome: z.enum([
    "timeout",
    "transport",
    "server",
    "rejected",
    "malformed",
    "uncertain_reply",
    "mismatched_reply",
    "unknown",
  ]),
  rpcElapsedMs: z.number().min(0).max(86400000),
  lookupOutcome: z.enum([
    "timeout",
    "transport",
    "server",
    "rejected",
    "malformed",
    "missing",
    "mismatched_reply",
    "unknown",
  ]),
  lookupElapsedMs: z.number().min(0).max(86400000),
});
export type AuthorityCommandDiagnostic = Readonly<z.infer<typeof authorityCommandDiagnosticSchema>>;
export interface AuthorityErrorOptions extends ErrorOptions {
  readonly diagnostic?: unknown;
}

function copyDiagnostic(
  options: AuthorityErrorOptions | undefined,
): AuthorityCommandDiagnostic | undefined {
  try {
    if (options === undefined) {
      return undefined;
    }

    const option = Object.getOwnPropertyDescriptor(options, "diagnostic");
    if (!option || !("value" in option)) {
      return undefined;
    }

    const raw: unknown = option.value;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return undefined;
    }

    const keys = Reflect.ownKeys(raw);
    const allowed = ["rpcOutcome", "rpcElapsedMs", "lookupOutcome", "lookupElapsedMs"];
    if (keys.length !== allowed.length) {
      return undefined;
    }

    const candidate: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string" || !allowed.includes(key)) {
        return undefined;
      }

      const field = Object.getOwnPropertyDescriptor(raw, key);
      if (!field || !("value" in field)) {
        return undefined;
      }

      candidate[key] = field.value;
    }

    const parsed = authorityCommandDiagnosticSchema.safeParse(candidate);

    return parsed.success ? Object.freeze(parsed.data) : undefined;
  } catch {
    return undefined;
  }
}

export class AuthorityError extends Error {
  readonly disposition: "not_started" | "uncertain";
  readonly code: z.infer<typeof authorityErrorCodeSchema>;
  readonly diagnostic: AuthorityCommandDiagnostic | undefined;
  constructor(
    disposition: AuthorityError["disposition"],
    code: AuthorityError["code"],
    options?: AuthorityErrorOptions,
  ) {
    super(code, options);
    this.disposition = disposition;
    this.code = code;
    this.diagnostic = copyDiagnostic(options);
  }
}
