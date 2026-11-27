import type { Client } from "pg";

/**
 * Maintained interop contract for the runtime-validated qualification helper.
 * Quiescent scope requires onReadBoundary before any SQL to maintain writer exclusion.
 * Digest statements cover 32 CTID blocks; bounded count transactions contain at most 32 such ranges.
 * The callback runs before the first read, after rollback restores settings and at completion.
 * It preserves the complete digest format without claiming one global MVCC snapshot.
 */
export function fingerprintOwnedRows(
  client: Pick<Client, "query">,
  relation: string,
  exclusions?: {
    readonly excludeGeneration?: string;
    readonly excludeCommands?: readonly string[];
    readonly excludeInstallationVersion?:
      | "pro-control-operation-functions-v7"
      | "pro-control-outcome-lookup-v2"
      | "pro-control-registered-session-borrow-v1";
  },
  onReadBoundary?: () => Promise<void>,
  transactionScope?: "helper" | "caller" | "quiescent",
): Promise<{
  readonly rows: string;
  readonly digest: string;
  readonly rowOrder: "heap_tuple_binary_xmin_v3";
}>;
