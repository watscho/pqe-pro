import { z } from "zod";

const codeSchema = z.enum(["BROWSER_PAGE_ERROR", "BROWSER_CONSOLE_ERROR"]);
export type BrowserObservationCode = z.infer<typeof codeSchema>;
interface Facts {
  readonly first: BrowserObservationCode;
  readonly pageErrors: number;
  readonly consoleErrors: number;
}
const failures = new WeakMap<object, Readonly<Facts>>();

/** Original browser strings are discarded; a failed browser gate retains its fixed categories. */
export class BrowserObservationError extends Error {
  constructor(errors: readonly BrowserObservationCode[]) {
    const validated = z.array(codeSchema).min(1).max(32).parse(errors);
    const first = validated[0];
    if (first === undefined) {
      throw new Error("BROWSER_FAILURE_RECORD_REQUIRED");
    }

    super("BROWSER_RUNTIME_ERRORS");
    failures.set(
      this,
      Object.freeze({
        first,
        pageErrors: validated.filter((code) => code === "BROWSER_PAGE_ERROR").length,
        consoleErrors: validated.filter((code) => code === "BROWSER_CONSOLE_ERROR").length,
      }),
    );
  }
}

export function sanitizedBrowserObservationFailure(error: unknown) {
  const facts = typeof error === "object" && error !== null ? failures.get(error) : undefined;

  if (!facts) {
    return null;
  }

  return { code: "BROWSER_RUNTIME_ERRORS" as const, browser: facts };
}
