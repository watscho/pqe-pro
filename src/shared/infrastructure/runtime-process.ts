import { readPrivateConfiguration } from "./private-configuration.ts";

interface ManagedRuntime {
  listen(): Promise<void>;
  close(): Promise<void>;
  disableOptionalGroups?(): void;
}

/** Process lifecycle owns startup errors and signals; configuration and adapter exceptions never reach logs. */
export async function runConfiguredRuntime<T extends ManagedRuntime>(
  role: "worker" | "provider" | "control",
  create: (raw: unknown) => Promise<T>,
  describe?: (runtime: T) => Readonly<Record<string, unknown>>,
): Promise<void> {
  let runtime: T | undefined;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= runtime?.close() ?? Promise.resolve());
  try {
    const path = process.argv[2];
    if (!path) {
      throw new Error("PRIVATE_CONFIGURATION_REQUIRED");
    }
    runtime = await create(await readPrivateConfiguration(path));
    await runtime.listen();
    const details = describe?.(runtime);
    const stop = () => {
      void close().catch(() => {
        process.stderr.write(
          `REFERENCE_${role.toUpperCase()}_DRAIN_REQUIRES_TRUSTED_OWNER_RECOVERY\n`,
        );
        process.exitCode = 2;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    if (runtime.disableOptionalGroups) {
      process.on("SIGUSR2", () => runtime?.disableOptionalGroups?.());
    }
    process.stdout.write(
      JSON.stringify({ ready: true, role: `pqe-reference-${role}`, ...details }) + "\n",
    );
  } catch {
    await close().catch(() => undefined);
    process.stderr.write(
      `REFERENCE_${role.toUpperCase()}_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY\n`,
    );
    process.exitCode = 2;
  }
}
