import type { Client } from "pg";
import type { z } from "zod";

export const quiescenceFactsSchema: z.ZodObject<{
  mutex: z.ZodBoolean;
  clients: z.ZodNumber;
  transactions: z.ZodNumber;
  prepared: z.ZodNumber;
  maintenance: z.ZodNumber;
  maintenanceKinds: z.ZodType<
    {
      kind: "autovacuum" | "parallel" | "io" | "logical" | "other";
      databaseScope: "current" | "other" | "none";
      count: number;
    }[]
  >;
  generations: z.ZodBoolean;
  operations: z.ZodBoolean;
}>;

export function fingerprintQuiescenceFactsSql(registeredReaders?: boolean): string;

export function assertFingerprintQuiescenceCensus(
  facts: z.infer<typeof quiescenceFactsSchema>,
): void;

/** The caller retains exact file ownership and the current session's mutex6 throughout the scan. */
export function fingerprintQuiescenceGuard(
  client: Pick<Client, "query">,
  profile: "control" | "pg18",
  verifyOwnership: () => Promise<void>,
  allowEmptyControl?: boolean,
): Promise<void>;

export function bootstrapFailureFacts(error: unknown): Readonly<Record<string, unknown>>;
