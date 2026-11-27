export interface M5ProfileSeal {
  readonly profile: "pg17" | "pg18" | "control";
  readonly serverId: string;
  readonly containerId: string;
  readonly imageId: string;
  readonly port: number;
  readonly postgresVersion: number;
  readonly systemIdentifier: string;
  readonly runtimeId: string;
  readonly endpoint: string;
}
export function readM5ProfileSeal(name: "pg17" | "pg18" | "control"): Promise<M5ProfileSeal>;
export function parseM5ProfileSeal(name: "pg17" | "pg18" | "control", raw: unknown): M5ProfileSeal;
