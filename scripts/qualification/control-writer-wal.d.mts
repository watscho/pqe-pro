import type { Client } from "pg";

export interface ControlWriterWalPolicy {
  readonly version: 1;
  readonly scope: "database_role_defaults";
  readonly database: "pqe_pro_control";
  readonly roles: readonly {
    readonly role: string;
    readonly walInitZero: "on";
    readonly walRecycle: "on";
  }[];
}

export function expectedControlWriterWalPolicy(
  qualificationSet: string,
): Readonly<ControlWriterWalPolicy> | null;
export function parseControlWriterWalPolicy(
  raw: unknown,
  qualificationSet: string,
): Readonly<ControlWriterWalPolicy> | null;
export function verifyControlWriterWalPolicy(
  client: Client,
  qualificationSet: string,
): Promise<Readonly<ControlWriterWalPolicy> | null>;
export function installControlWriterWalPolicy(
  client: Client,
  qualificationSet: string,
): Promise<void>;
