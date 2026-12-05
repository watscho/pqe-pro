export interface ObservedVersions {
  readonly postgres: string | null;
  readonly driver: string;
  readonly postgresBinaries: "PQE_PG_BIN" | "PATH";
  readonly node: string;
  readonly os: string;
}
export function driverVersion(root?: string): Promise<string>;
export function observedVersions(serverVersion: unknown, root?: string): Promise<ObservedVersions>;
export function renderVersions(versions: unknown): string;
