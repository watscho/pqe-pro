export const runLockPath: string;
export interface RunLockOptions {
  readonly path?: string;
  readonly expected?: string;
  readonly parent?: (pid: number) => Promise<number>;
}
export interface RunLock {
  readonly owned: boolean;
  release(): Promise<void>;
}
export function isAncestor(
  pid: number,
  parent?: (pid: number) => Promise<number>,
): Promise<boolean>;
export function assertRunLockFree(options?: RunLockOptions): Promise<void>;
export function claimRunLock(target: string, options?: RunLockOptions): Promise<RunLock>;
