import type { createApplication } from "./server.ts";
import type { Simulator } from "./simulator.ts";

export const shutdownPolicy = Object.freeze({ drainMs: 1500, hardMs: 5000 });
export function installGracefulShutdown(
  app: ReturnType<typeof createApplication>,
  simulator: Simulator,
  options: {
    drainMs?: number;
    onDraining?: () => void;
    onClosed?: (value: { hardCutoff: boolean; ownedRequests: number; catalogDebt: number }) => void;
  } = {},
) {
  const drainMs = options.drainMs ?? shutdownPolicy.drainMs;
  if (!Number.isInteger(drainMs) || drainMs < 0 || drainMs >= shutdownPolicy.hardMs) {
    throw new Error("INVALID_SHUTDOWN_POLICY");
  }
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (closing) {
      return closing;
    }
    app.drain();
    options.onDraining?.();
    closing = (async () => {
      let hardCutoff = false;
      const closed = new Promise<void>((resolve) => app.server.close(() => resolve()));
      const cutoff = setTimeout(() => {
        app.cancel();
        simulator.release();
      }, drainMs);
      const hard = setTimeout(() => {
        hardCutoff = true;
        app.cancel();
        simulator.release();
        app.server.closeAllConnections();
        simulator.server.closeAllConnections();
      }, shutdownPolicy.hardMs);
      try {
        await closed;
        // Server finish precedes the request handler's finally/physical cleanup.
        await app.waitForIdle();
        await app.close();
        simulator.release();
        const simulatorClosed = new Promise<void>((resolve) =>
          simulator.server.close(() => resolve()),
        );
        // The application has ended, so nothing waits for an answer. After cancellations its HTTP
        // client opens connections that never carry a request; close() does not count them as idle
        // and would wait four seconds until the client gives them up.
        simulator.server.closeAllConnections();
        await simulatorClosed;
        const current = app.snapshot().catalog;
        options.onClosed?.({
          hardCutoff,
          ownedRequests: app.ownedRequests(),
          catalogDebt: current.kind === "postgres" ? current.debt : 0,
        });
      } finally {
        clearTimeout(cutoff);
        clearTimeout(hard);
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    })();
    return closing;
  };
  const onSignal = () => {
    void shutdown().catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : "SHUTDOWN_FAILED"}\n`);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return { shutdown };
}
