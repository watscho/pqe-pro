import type { Schema } from "../domain/query-model.ts";

/**
 * One fixed SQL statement that a consumer registers with a PostgreSQL source. The adapter runs only
 * registered statements, by id, and checks the parameters and every row against these schemas.
 */
export interface SqlVariant {
  readonly id: string;
  readonly text: string;
  readonly parameters: Schema<readonly unknown[]>;
  readonly row: Schema<unknown>;
  readonly maxRows: number;
  readonly maxBytes: number;
}
