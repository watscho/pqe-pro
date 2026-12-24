import * as z from "zod";

export const physicalFailureSchema = z
  .strictObject({
    version: z.literal(1),
    operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u),
    sourceId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
    kind: z.enum(["startup", "cancel", "probe"]),
    stage: z.enum(["begin", "before_work", "work", "acquired_ack", "settle"]),
    elapsedMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
    remainingMs: z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    workStarted: z.boolean(),
    identityKnown: z.boolean(),
    cause: z.enum(["authority", "deadline", "other"]),
    authorityDisposition: z.enum(["not_started", "uncertain"]).nullable(),
    authorityCode: z
      .enum([
        "OVERLOADED",
        "GENERATION_FENCED",
        "STALE_AUTHORITY_EPOCH",
        "CONTROL_REJECTED",
        "CONTROL_UNAVAILABLE",
      ])
      .nullable(),
  })
  .refine((value) => !value.identityKnown || value.workStarted)
  .refine(
    (value) =>
      (value.authorityDisposition === null) === (value.authorityCode === null) &&
      (value.cause === "authority") === (value.authorityCode !== null),
  )
  .refine(
    (value) =>
      !["begin", "before_work"].includes(value.stage) ||
      (!value.workStarted && !value.identityKnown),
  );

export type PhysicalFailure = Readonly<z.infer<typeof physicalFailureSchema>>;
