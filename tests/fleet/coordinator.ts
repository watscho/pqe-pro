import { z } from "zod";
import { LocalPostgresFleet } from "../../src/catalog/infrastructure/local-postgres-fleet.ts";
import { loadPostgresConfig } from "../../src/catalog/infrastructure/postgres-config.ts";
import type { FleetCheckpoint } from "../../src/catalog/infrastructure/local-fleet-ownership.ts";
import { requestSchema } from "./contracts.ts";

if (!process.send) {
  throw new Error("FLEET_IPC_REQUIRED");
}
const boot = z
  .strictObject({
    file: z.string(),
    fleetId: z.uuid(),
    initialize: z.boolean(),
    recoverStaleOwner: z.boolean().default(false),
    barrier: z
      .enum(["writer_registered", "owner_published", "journal_synced", "journal_renamed"])
      .optional(),
  })
  .parse(JSON.parse(process.argv[2] ?? "null"));
const send = (value: unknown) => {
  if (process.connected) {
    process.send?.(value);
  }
};
let fleet: LocalPostgresFleet | undefined;
let closing = false;
let gated = false;
let release: (() => void) | undefined;
let failCheckpoint: (() => void) | undefined;
async function checkpoint(point: FleetCheckpoint): Promise<void> {
  if (gated || boot.barrier !== point) {
    return;
  }
  gated = true;
  let rejectGate: ((error: Error) => void) | undefined;
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    rejectGate = reject;
    failCheckpoint = () => {
      reject(new Error("FLEET_CHECKPOINT_INJECTED_FAILURE"));
    };
  });
  const onDisconnect = () => {
    rejectGate?.(new Error("PARENT_DISCONNECTED_AT_CHECKPOINT"));
  };
  process.once("disconnect", onDisconnect);
  const timer = setTimeout(() => {
    rejectGate?.(new Error("FLEET_CHECKPOINT_TIMEOUT"));
  }, 5000);
  send({ type: "event", data: { checkpoint: point } });
  try {
    await gate;
  } finally {
    clearTimeout(timer);
    release = undefined;
    failCheckpoint = undefined;
    process.off("disconnect", onDisconnect);
  }
}
process.on("message", (raw) => {
  void (async () => {
    const { id, action, data } = requestSchema.parse(raw);
    if (closing) {
      throw new Error("COORDINATOR_CLOSING");
    }
    let value: unknown;
    if (action === "releaseCheckpoint") {
      if (!release) {
        throw new Error("COORDINATOR_NOT_AT_CHECKPOINT");
      }
      release();
      value = true;
    } else if (action === "failCheckpoint") {
      if (!failCheckpoint) {
        throw new Error("COORDINATOR_NOT_AT_CHECKPOINT");
      }
      failCheckpoint();
      value = true;
    } else {
      const current = fleet;
      if (!current) {
        throw new Error("COORDINATOR_NOT_READY");
      }
      if (action === "snapshot") {
        value = await current.observe();
      } else if (action === "ownership") {
        value = current.ownership();
      } else if (action === "reserve") {
        value = await current.reserve(z.number().int().parse(data));
      } else if (action === "transition") {
        const parsed = z
          .strictObject({
            generation: z.uuid(),
            action: z.enum(["claim", "drain", "noteDebt", "exited"]),
            value: z.number().int().optional(),
          })
          .parse(data);
        value = await current.transition(parsed.generation, parsed.action, parsed.value);
      } else if (action === "reconcile") {
        value = await current.reconcile(z.uuid().parse(data));
      } else if (action === "abandon") {
        value = await current.abandon(z.uuid().parse(data));
      } else if (action === "close") {
        closing = true;
        await current.close();
        send({ type: "reply", id, ok: true, data: true });
        process.disconnect?.();
        return;
      } else {
        throw new Error("UNKNOWN_COORDINATOR_ACTION");
      }
    }
    send({ type: "reply", id, ok: true, data: value });
  })().catch((error: unknown) => {
    const parsed = requestSchema.safeParse(raw);
    send({
      type: "reply",
      id: parsed.success ? parsed.data.id : 0,
      ok: false,
      code: error instanceof Error ? error.message.slice(0, 150) : "COORDINATOR_FAILURE",
    });
  });
});
process.once("disconnect", () => {
  if (!closing && fleet) {
    closing = true;
    void fleet.close().catch(() => {
      process.exitCode = 1;
    });
  }
});
try {
  fleet = await LocalPostgresFleet.open(
    await loadPostgresConfig(),
    boot.file,
    boot.fleetId,
    boot.initialize,
    { recoverStaleOwner: boot.recoverStaleOwner, checkpoint },
  );
  send({
    type: "ready",
    data: { pid: process.pid, journal: fleet.snapshot(), ownership: fleet.ownership() },
  });
} catch (error) {
  const code =
    error instanceof Error && error.message.startsWith("FLEET_")
      ? error.message
      : "FLEET_COORDINATOR_STARTUP_FAILED";
  send({ type: "event", data: { startupRejected: code } });
  process.stderr.write(code + "\n");
  process.exitCode = 1;
  process.disconnect?.();
}
