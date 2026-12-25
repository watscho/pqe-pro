import type { ClientConfig } from "pg";
export type ProfileName = "pg17" | "pg18" | "control";
export type QualificationSet =
  | "component"
  | "candidate-20261026"
  | "candidate-20261027"
  | "candidate-20261027-rc1"
  | "candidate-20261027-rc2"
  | "candidate-20261027-rc3"
  | "candidate-20261028-rc4"
  | "candidate-20261029-rc5"
  | "candidate-20261029-rc6"
  | "candidate-20261029-rc7"
  | "candidate-20261031-rc8"
  | "candidate-20261101-rc9"
  | "candidate-20261104-rc10"
  | "candidate-20261104-rc11"
  | "candidate-20261112-m5-rc12";
export const qualificationSet: QualificationSet;
export function certificateAuthorityArguments(directory: string): string[];
export function commandFailure(
  name: string,
  args: readonly string[],
  result: { readonly status: number | null; readonly stderr?: string },
): Error;
export interface ProfileResources {
  readonly NanoCpus: 1000000000 | 2000000000;
  readonly Memory: 536870912;
  readonly MemorySwap: 1073741824;
  readonly CpuPeriod: 0;
  readonly CpuQuota: 0;
  readonly CpuShares: 0;
  readonly CpusetCpus: "";
  readonly PidsLimit: null;
  readonly ShmSize: 67108864;
}
export function profileResources(name: ProfileName): Readonly<ProfileResources>;
export function parseProfileResources(name: ProfileName, raw: unknown): Readonly<ProfileResources>;
export interface ProfileSettings {
  readonly fsync: "on";
  readonly fullPageWrites: "on";
  readonly synchronousCommit: "on";
  readonly walSyncMethod: "fdatasync" | "open_datasync";
  readonly walInitZero: "on" | "off";
  readonly walRecycle: "on" | "off";
  readonly sharedBuffers: "32MB";
  readonly walBuffers: "1MB";
  readonly trackIoTiming: "off" | "on";
  readonly trackWalIoTiming: "off" | "on";
  readonly commitDelayUs: 0;
  readonly commitSiblings: 5;
}
export function profileSettings(name: ProfileName): Readonly<ProfileSettings>;
export function parseProfileSettings(name: ProfileName, raw: unknown): Readonly<ProfileSettings>;
export function profileTarget(name: ProfileName): Readonly<
  Pick<
    ProfileManifest,
    "name" | "qualificationSet" | "directory" | "port" | "database" | "image"
  > & {
    readonly id?: string;
    readonly dataMountPath: "/var/lib/postgresql" | "/var/lib/postgresql/data";
    readonly dataDirectory: "/var/lib/postgresql/pqe-data" | "/var/lib/postgresql/data/pqe-data";
  }
>;
export interface ProfileManifest {
  readonly version: 1;
  readonly project: "progressive-query-engine";
  readonly name: ProfileName;
  readonly id: string;
  readonly containerId: string;
  readonly image: string;
  readonly port: number;
  readonly database: string;
  readonly directory: string;
  readonly ownerPassword: string;
  readonly readerPassword: string;
  readonly qualificationSet: QualificationSet;
}
export function requireExplicitQualificationSet(): void;
export function readProfile(name: ProfileName): Promise<ProfileManifest>;
export function parseProfileManifest(name: ProfileName, raw: unknown): ProfileManifest;
export function connectionConfig(
  name: ProfileName,
  role?: "pqe_pro_reader" | "pqe_pro_owner",
): Promise<ClientConfig>;
export function guardProfile(name: ProfileName): Promise<ProfileManifest>;
export function main(commandName: "up" | "status" | "down", name: ProfileName): Promise<void>;
