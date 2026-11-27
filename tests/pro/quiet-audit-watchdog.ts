import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { quietAuditLimits } from "./quiet-audit-contracts.ts";
import { restoreQuietAuditFromState } from "./quiet-audit-session.ts";
import {
  quietAuditOperatorPath,
  quietAuditOperatorSchema,
  quietAuditStateSchema,
  readQuietPrivateJson,
  writeQuietPrivateJson,
  type QuietAuditOperator,
} from "./quiet-audit-state.ts";

const execute = promisify(execFile);
const commandSchema = z.strictObject({ type: z.enum(["arm", "disarm"]), runId: z.uuid() });
const statePath = z.string().min(1).max(4096).parse(process.argv[2]);
assert.equal(process.argv.length, 3, "QUIET_AUDIT_WATCHDOG_ARGUMENTS");
const directory = dirname(resolve(statePath));
let operator: QuietAuditOperator | undefined;
let armed = false;
let disarmed = false;
let restoring: Promise<void> | undefined;
let deadline: ReturnType<typeof setTimeout> | undefined;
let failure: Promise<void> | undefined;
let messages = Promise.resolve();

async function ownerExists(): Promise<boolean> {
  assert.ok(operator);
  try {
    process.kill(operator.ownerPid, 0);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ESRCH") {
      return false;
    }
    throw error;
  }
  try {
    const current = (
      await execute("ps", ["-p", String(operator.ownerPid), "-o", "lstart="], {
        timeout: 2000,
        maxBuffer: 4096,
      })
    ).stdout.trim();
    return current === operator.ownerStartedAt;
  } catch (error) {
    try {
      process.kill(operator.ownerPid, 0);
    } catch (observation) {
      if (observation instanceof Error && Reflect.get(observation, "code") === "ESRCH") {
        return false;
      }
      throw observation;
    }
    throw error;
  }
}

async function waitForOwnerExit(milliseconds: number): Promise<boolean> {
  const end = performance.now() + milliseconds;
  while (await ownerExists()) {
    if (performance.now() >= end) {
      return false;
    }
    await new Promise<void>((accept) => setTimeout(accept, 100));
  }
  return true;
}

async function notify(type: "armed" | "disarmed" | "failed") {
  assert.ok(operator && process.connected, "QUIET_AUDIT_WATCHDOG_IPC_CLOSED");
  const send = process.send?.bind(process);
  assert.ok(send, "QUIET_AUDIT_WATCHDOG_IPC_CLOSED");
  const runId = operator.runId;
  await new Promise<void>((accept, reject) => {
    send({ type, runId }, undefined, undefined, (error: Error | null) => {
      if (error) {
        reject(new Error("QUIET_AUDIT_WATCHDOG_IPC_UNCONFIRMED"));
      } else {
        accept();
      }
    });
  });
}

async function restoreAfterOwnerExit(
  cause: "bounded_quiet_interval_expired" | "ipc_lost" | "watchdog_protocol_failure",
) {
  restoring ??= (async () => {
    assert.ok(operator);
    if (await ownerExists()) {
      process.kill(operator.ownerPid, "SIGTERM");
      if (!(await waitForOwnerExit(15000))) {
        assert.equal(await ownerExists(), true);
        process.kill(operator.ownerPid, "SIGKILL");
      }
    }
    assert.equal(await waitForOwnerExit(15000), true, "QUIET_AUDIT_OWNER_EXIT_UNCONFIRMED");
    clearTimeout(deadline);
    await writeQuietPrivateJson(
      join(directory, `watchdog-restoration-intent-${process.pid}.json`),
      {
        version: 1,
        runId: operator.runId,
        ownerPid: operator.ownerPid,
        originalOwnerExitConfirmed: true,
        cause,
        debtReleased: false,
      },
    );
    await restoreQuietAuditFromState(statePath, false);
    await writeQuietPrivateJson(join(directory, `watchdog-restored-${process.pid}.json`), {
      version: 1,
      runId: operator.runId,
      originalOnRestored: true,
      sourceOwnershipCertified: false,
      guardsRetained: true,
      debtReleased: false,
    });
  })();
  await restoring;
}

async function handle(raw: unknown) {
  const command = commandSchema.parse(raw);
  if (command.type === "arm") {
    assert.equal(armed, false, "QUIET_AUDIT_WATCHDOG_ALREADY_ARMED");
    operator = quietAuditOperatorSchema.parse(
      await readQuietPrivateJson(quietAuditOperatorPath, 8192),
    );
    const state = quietAuditStateSchema.parse(await readQuietPrivateJson(statePath));
    assert.equal(operator.runId, command.runId);
    assert.equal(operator.runId, state.runId);
    assert.equal(operator.ownerPid, process.ppid);
    assert.equal(operator.watchdogPid, process.pid);
    assert.equal(operator.directory, directory);
    assert.equal(resolve(statePath), join(directory, "state.json"));
    assert.equal(state.ownerPid, operator.ownerPid);
    assert.equal(state.sourceSha256, operator.sourceSha256);
    assert.equal(
      state.bootstrapContract,
      operator.bootstrapContract,
      "QUIET_AUDIT_BOOTSTRAP_BINDING",
    );
    assert.equal(state.phase, "pinned");
    assert.equal(await ownerExists(), true);
    await writeQuietPrivateJson(join(directory, "watchdog-armed.json"), {
      version: 1,
      runId: operator.runId,
      ownerPid: operator.ownerPid,
      watchdogPid: process.pid,
      maximumQuietMs: quietAuditLimits.totalQuietMs,
      restorationReserveMs: quietAuditLimits.restoreMs,
      sourceSha256: state.sourceSha256,
      bootstrapContract: state.bootstrapContract,
    });
    armed = true;
    deadline = setTimeout(() => {
      void restoreAfterOwnerExit("bounded_quiet_interval_expired").then(
        () => process.exit(0),
        fail,
      );
    }, quietAuditLimits.totalQuietMs - quietAuditLimits.restoreMs);
    await notify("armed");
    return;
  }

  assert.ok(operator && armed && !restoring, "QUIET_AUDIT_WATCHDOG_DISARM_STATE");
  assert.equal(operator.runId, command.runId);
  const state = quietAuditStateSchema.parse(await readQuietPrivateJson(statePath));
  assert.equal(state.phase, "restored");
  assert.equal(state.restorationConfirmed, true);
  assert.equal(state.helpers.length, 0);
  assert.ok(state.restorationReceipt);
  assert.equal(dirname(state.restorationReceipt), directory);
  assert.match(
    state.restorationReceipt.slice(directory.length + 1),
    /^restoration-[a-f0-9-]{36}\.json$/u,
  );
  const receipt = z
    .strictObject({
      version: z.literal(1),
      runId: z.uuid(),
      sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      originalOnRestored: z.literal(true),
      normalCompletion: z.boolean(),
      debtReleased: z.literal(false),
    })
    .parse(await readQuietPrivateJson(state.restorationReceipt, 8192));
  assert.equal(receipt.runId, operator.runId);
  assert.equal(receipt.sourceSha256, operator.sourceSha256);
  clearTimeout(deadline);
  disarmed = true;
  await notify("disarmed");
  process.disconnect();
}

async function fail() {
  failure ??= (async () => {
    clearTimeout(deadline);
    if (armed && !disarmed) {
      await restoreAfterOwnerExit("watchdog_protocol_failure").catch(() => undefined);
    }
    if (operator) {
      await writeQuietPrivateJson(join(directory, `watchdog-failure-${process.pid}.json`), {
        version: 1,
        runId: operator.runId,
        code: "QUIET_AUDIT_WATCHDOG_FAILED",
        guardsRetained: true,
        debtReleased: false,
      }).catch(() => undefined);
    }
    await notify("failed").catch(() => undefined);
    process.exitCode = 1;
    if (process.connected) {
      process.disconnect();
    }
  })();
  await failure;
}

process.on("message", (raw: unknown) => {
  messages = messages.then(() => handle(raw)).catch(fail);
});
process.on("disconnect", () => {
  if (disarmed) {
    return;
  }
  if (!armed) {
    process.exitCode = 1;
    return;
  }
  void restoreAfterOwnerExit("ipc_lost").then(() => process.exit(0), fail);
});
