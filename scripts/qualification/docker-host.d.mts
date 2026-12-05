import type { ExecFileOptions } from "node:child_process";

export const m5QualificationSet: "candidate-20261112-m5-rc12";
export const m5DockerTarget: Readonly<{ context: string; endpoint: string; runtimeId: string }>;
export function assertDockerEnvironment(environment?: NodeJS.ProcessEnv): void;
export function qualificationDockerArguments(
  args: readonly string[],
  environment?: NodeJS.ProcessEnv,
): string[];
export function executeQualificationFile(
  name: string,
  args: readonly string[],
  options?: Omit<ExecFileOptions, "encoding"> & { encoding?: "utf8" | "utf-8" },
): Promise<{ stdout: string; stderr: string }>;
export interface ReferenceDockerHost {
  readonly endpoint: string;
  readonly ID: string;
  readonly Name: string;
  readonly OperatingSystem: string;
  readonly Architecture: string;
  readonly NCPU: number;
  readonly MemTotal: number;
  readonly ServerVersion: string;
  readonly DockerRootDir: string;
  readonly Driver: string;
}
export function isCiComponentMode(environment?: NodeJS.ProcessEnv): boolean;
export function ciReferenceNodeImage(environment?: NodeJS.ProcessEnv): string | undefined;
export function parseReferenceDockerHost(
  endpoint: unknown,
  raw: unknown,
  environment?: NodeJS.ProcessEnv,
): ReferenceDockerHost;
export function inspectReferenceDockerHost(): Promise<ReferenceDockerHost>;
export function qualificationFencerTarget(
  environment?: NodeJS.ProcessEnv,
): Readonly<{ endpoint: string; runtimeId: string }> | undefined;
