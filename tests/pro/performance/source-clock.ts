import { z } from "zod";

export const postgresObservationTimestampSchema = z
  .string()
  .max(64)
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?$/u)
  .refine((value) => Number.isFinite(Date.parse(value)) && Date.parse(value) > 0);

export const signedObservationAgeSchema = z
  .number()
  .min(-Number.MAX_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);

const factsSchema = z
  .strictObject({
    generation: z.uuid(),
    kind: z.enum(["business", "probe"]),
    pid: z.number().int().min(1).max(2147483647),
    backendStartedAt: postgresObservationTimestampSchema,
    sampledAt: postgresObservationTimestampSchema,
    transactionStartedAt: postgresObservationTimestampSchema.nullable(),
    stateChangedAt: postgresObservationTimestampSchema,
    transactionAgeMs: signedObservationAgeSchema.nullable(),
    stateAgeMs: signedObservationAgeSchema,
  })
  .refine(
    (value) =>
      (value.transactionAgeMs !== null && value.transactionAgeMs < 0) || value.stateAgeMs < 0,
    "A clock failure must retain an actual negative age",
  );
type Facts = z.infer<typeof factsSchema>;
const failures = new WeakMap<object, Facts>();

export class SourceObservationClockError extends Error {
  constructor(facts: Facts) {
    super("SOURCE_OBSERVATION_CLOCK");
    failures.set(this, factsSchema.parse(facts));
  }
}

export function sanitizedSourceObservationClockFailure(error: unknown) {
  const facts = typeof error === "object" && error !== null ? failures.get(error) : undefined;

  if (!facts) {
    return null;
  }

  return { code: "SOURCE_OBSERVATION_CLOCK" as const, observation: factsSchema.parse(facts) };
}
