import * as z from "zod";

const elapsed = z.number().min(0).max(86400000);

/** The transport reports the logical result and the first cleanup disposition together. */
export const terminalRecordSchema = z
  .strictObject({
    requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
    route: z.enum(["stream", "json", "enrichment"]),
    transport: z.enum(["finished", "interrupted"]),
    logical: z.enum(["full", "partial", "failed", "cancelled", "preinitial_failed"]),
    cleanup: z.enum(["released", "quarantined"]),
    elapsedMs: elapsed,
    rootElapsedMs: elapsed.nullable(),
    requestedGroups: z.number().int().min(0).max(4),
  })
  .refine((record) => record.rootElapsedMs === null || record.rootElapsedMs <= record.elapsedMs);
export type TerminalRecord = Readonly<z.infer<typeof terminalRecordSchema>>;
