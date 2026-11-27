import type { Client } from "pg";

/** Private pg 8.23.1 interop: one validated window; success includes actual ROLLBACK. */
export function fetchFingerprintWindow(
  client: Pick<Client, "query">,
  configuration: {
    readonly cursor: string;
    readonly text: string;
    readonly values: readonly (string | readonly string[] | number)[];
    readonly expectedRows: number;
  },
  consume: (batch: readonly unknown[]) => void,
): Promise<{ readonly rows: number; readonly rollbackConfirmed: true }>;
