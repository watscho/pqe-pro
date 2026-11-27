import { z } from "zod";
import { observer } from "../postgres/helpers.ts";

if (!process.send) {
  throw new Error("WATCHDOG_IPC_REQUIRED");
}
const target = z
  .strictObject({
    pid: z.number().int().positive(),
    backendStart: z.string(),
    applicationName: z.string().startsWith("pqe.fleet."),
  })
  .parse(JSON.parse(process.argv[2] ?? "null"));
const client = await observer();
client.on("error", () => {
  /* Explicit no-op: this callback has no owned work. */
});
let done = false;
async function resume(): Promise<void> {
  if (done) {
    return;
  }
  done = true;
  clearTimeout(timer);
  try {
    const value = await client.query<{ present: boolean }>(
      "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz AND application_name=$3 AND datname=current_database() AND usename='pqe_reader') AS present",
      [target.pid, target.backendStart, target.applicationName],
    );
    if (value.rows[0]?.present) {
      process.kill(target.pid, "SIGCONT");
    }
    if (process.connected) {
      process.send?.({ type: "event", data: { resumed: value.rows[0]?.present ?? false } });
    }
  } finally {
    await client.end();
    if (process.connected) {
      process.disconnect?.();
    }
  }
}
const timer = setTimeout(() => {
  void resume();
}, 15_000);
process.once("disconnect", () => {
  void resume();
});
process.once("SIGTERM", () => {
  void resume();
});
process.on("message", () => {
  void resume();
});
process.send({ type: "ready", data: { pid: process.pid, target: target.pid } });
