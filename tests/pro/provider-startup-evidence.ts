import { z } from "zod";

const diagnosticSchema = z.strictObject({
  event: z.literal("provider_startup_failed"),
  stage: z.enum([
    "store_verify",
    "store_claim",
    "store_reconcile",
    "provider_construct",
    "application_listen",
    "metrics_listen",
  ]),
  cause: z.enum([
    "connection_timeout",
    "connection_failure",
    "tls_verification",
    "sql_timeout",
    "identity_guard",
    "durability_guard",
    "stale_owner",
    "transaction_not_started",
    "transaction_uncertain",
    "other",
  ]),
  transactionDisposition: z.enum(["not_started", "uncertain"]).nullable(),
});

/** Discard unknown output instead of persisting provider logs or error messages. */
export function providerStartupLogEvidence(output: string) {
  const records: z.infer<typeof diagnosticSchema>[] = [];
  let genericStartupFailure = false;
  let cleanupUnconfirmed = false;
  let ignoredLines = 0;
  const overLimit = Buffer.byteLength(output) > 16384;

  if (!overLimit) {
    for (const line of output.split("\n").slice(0, 64)) {
      if (!line) {
        continue;
      }
      if (line === "REFERENCE_PROVIDER_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY") {
        genericStartupFailure = true;
        continue;
      }
      if (line === "PROVIDER_STARTUP_STORE_CLEANUP_UNCONFIRMED") {
        cleanupUnconfirmed = true;
        continue;
      }
      try {
        const raw: unknown = JSON.parse(line);
        const record = diagnosticSchema.parse(raw);
        if (records.length < 8) {
          records.push(record);
        } else {
          ignoredLines++;
        }
      } catch {
        ignoredLines++;
      }
    }
  }

  return { records, genericStartupFailure, cleanupUnconfirmed, ignoredLines, overLimit };
}
