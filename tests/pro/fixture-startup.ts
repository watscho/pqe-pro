import { types } from "node:util";
import type { DatabaseFailure } from "../../src/shared/infrastructure/database-diagnostic.ts";

export type FixtureReleaseStage =
  | "provider_close"
  | "provider_fencing"
  | "postgres_probe_close"
  | "source_probe_close"
  | "coordination_close"
  | "agent_close"
  | "admin_close";

interface FixtureRelease {
  readonly stage: FixtureReleaseStage;
  readonly release: () => void | Promise<void>;
}
export interface FixtureReleaseFailure {
  readonly stage: FixtureReleaseStage;
  readonly error: unknown;
}

/** Attempt every owned release; a failed fence never skips local handle closure. */
export async function attemptFixtureReleases(
  releases: readonly FixtureRelease[],
): Promise<readonly FixtureReleaseFailure[]> {
  const failures: FixtureReleaseFailure[] = [];
  for (const entry of releases) {
    try {
      await entry.release();
    } catch (error) {
      failures.push({ stage: entry.stage, error });
    }
  }
  return failures;
}

export class FixtureStartupCleanupError extends AggregateError {
  readonly cleanupFailures: readonly FixtureReleaseFailure[];
  constructor(cause: unknown, failures: readonly FixtureReleaseFailure[]) {
    super(
      failures.map((failure) => failure.error),
      "FIXTURE_STARTUP_CLEANUP_UNCONFIRMED",
      { cause },
    );
    this.cleanupFailures = failures;
  }
}

/** Retain the bounded first fault before startup releases the store that owns it. */
export class FixtureStoreVerificationError extends Error {
  readonly #databaseFailure: DatabaseFailure | null;

  constructor(cause: unknown, databaseFailure: DatabaseFailure | null) {
    super("CONTROL_STORE_VERIFICATION_FAILED", { cause });
    this.#databaseFailure = databaseFailure;
  }

  snapshot(): DatabaseFailure | null {
    return this.#databaseFailure;
  }
}

/** Cleanup wrappers may add causes; never serialize an arbitrary error or invoke its getters. */
export function sanitizedFixtureVerificationFailure(error: unknown) {
  let current = error;

  for (let depth = 0; depth < 3; depth++) {
    if (typeof current !== "object" || current === null || types.isProxy(current)) {
      return undefined;
    }

    try {
      if (current instanceof FixtureStoreVerificationError) {
        const databaseFailure = FixtureStoreVerificationError.prototype.snapshot.call(current);

        return Object.freeze({
          code: "CONTROL_STORE_VERIFICATION_FAILED" as const,
          databaseFailure,
        });
      }

      const cause = Object.getOwnPropertyDescriptor(current, "cause");
      current = cause && "value" in cause ? cause.value : undefined;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

class FixtureStartup {
  #releases: FixtureRelease[] = [];

  /** Register before any later await. The returned release also owns normal-close idempotence. */
  defer(stage: FixtureReleaseStage, action: () => void | Promise<void>): () => Promise<void> {
    let releasing: Promise<void> | undefined;
    const release = () => (releasing ??= Promise.resolve().then(action));
    this.#releases.push({ stage, release });
    return release;
  }

  transfer(): void {
    this.#releases = [];
  }

  async fail(cause: unknown): Promise<never> {
    const releases = this.#releases;
    this.#releases = [];
    const failures = await attemptFixtureReleases(releases.reverse());
    if (failures.length) {
      throw new FixtureStartupCleanupError(cause, failures);
    }
    throw cause;
  }
}

/** Pre-return ownership transfers only after the factory has produced its complete fixture. */
export async function withFixtureStartup<T>(
  create: (startup: FixtureStartup) => Promise<T>,
): Promise<T> {
  const startup = new FixtureStartup();
  try {
    const fixture = await create(startup);
    startup.transfer();
    return fixture;
  } catch (error) {
    return await startup.fail(error);
  }
}
