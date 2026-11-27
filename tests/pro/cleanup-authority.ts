export interface CleanupControllerState {
  readonly generation: string;
  readonly stopped: boolean;
  readonly replacementUsed: boolean;
}

interface CleanupAuthorityPorts {
  state(): CleanupControllerState;
  isCurrent(generation: string): Promise<boolean>;
  fence(generation: string): Promise<void>;
  takeover(generation: string): Promise<void>;
}

/** Fixture ownership only: one joined handoff, no failed command replay or reservation release. */
export class CleanupAuthority {
  readonly #ports: CleanupAuthorityPorts;
  #pending: Promise<void> | undefined;
  #closed = false;
  #failed = false;

  constructor(ports: CleanupAuthorityPorts) {
    this.#ports = ports;
  }

  ensureOwner(): Promise<void> {
    if (this.#closed || this.#failed) {
      return Promise.reject(new Error("CLEANUP_AUTHORITY_UNAVAILABLE"));
    }

    if (this.#pending) {
      return this.#pending;
    }

    const operation = Promise.resolve().then(async () => {
      try {
        await this.#ensureCurrent();
      } catch (error) {
        this.#failed = true;
        throw error;
      }
    });
    this.#pending = operation;
    const settled = () => {
      if (this.#pending === operation) {
        this.#pending = undefined;
      }
    };
    void operation.then(settled, settled);

    return operation;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#pending?.catch(() => undefined);
  }

  #unchanged(expected: CleanupControllerState): void {
    const current = this.#ports.state();
    if (
      current.generation !== expected.generation ||
      current.stopped !== expected.stopped ||
      current.replacementUsed !== expected.replacementUsed
    ) {
      throw new Error("CLEANUP_AUTHORITY_CHANGED");
    }
  }

  async #ensureCurrent(): Promise<void> {
    const original = { ...this.#ports.state() };
    if (!original.stopped) {
      const current = await this.#ports.isCurrent(original.generation);
      this.#unchanged(original);

      if (current) {
        return;
      }
    }

    if (original.replacementUsed) {
      throw new Error("CLEANUP_AUTHORITY_REPLACEMENT_EXHAUSTED");
    }

    if (!original.stopped) {
      await this.#ports.fence(original.generation);
    }

    this.#unchanged({ ...original, stopped: true });
    await this.#ports.takeover(original.generation);
    const replacement = { ...this.#ports.state() };
    if (
      replacement.generation === original.generation ||
      replacement.stopped ||
      !replacement.replacementUsed ||
      !(await this.#ports.isCurrent(replacement.generation))
    ) {
      throw new Error("CLEANUP_AUTHORITY_UNCONFIRMED");
    }

    this.#unchanged(replacement);
  }
}
