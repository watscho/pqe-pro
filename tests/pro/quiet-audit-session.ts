import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { fork, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { captureControlV6SourceFreeze } from "./control-v6-native-guards.ts";
import {
  quietAuditLimits,
  quietAuditAllocationBudgets,
  type QuietAuditCustody,
  type QuietAuditProfile,
  type QuietAuditTarget,
} from "./quiet-audit-contracts.ts";
import { createQuietAuditDocker } from "./quiet-audit-docker.ts";
import type { QuietBootstrapContract } from "./quiet-audit-installation-policy.ts";
import {
  captureQuietOnlineFacts,
  inspectQuietOfflineHeadroom,
  quietOnlineFactsSchema,
  verifyQuietRestored,
  verifyQuietStartup,
  verifyQuietSourceCensus,
  observeQuietRestorationQuiescence,
  permitsQuietOnRestart,
  proveQuietBootstrapAllocation,
  type QuietOnlineFacts,
} from "./quiet-audit-headroom.ts";
import {
  decodeQuietAuditFile,
  assertQuietAuditCapability,
  decodeQuietAuditTarget,
  encodeQuietAuditFile,
  encodeQuietAuditTarget,
  ownedQuietOffFile,
  quietAuditHash,
  quietAuditHelperSchema,
  quietAuditOperatorPath,
  quietAuditOperatorSchema,
  quietAuditStateSchema,
  quietAuditWatchdogScript,
  readQuietPrivateJson,
  recordQuietHelperExit,
  writeQuietPrivateJson,
  type QuietAuditOperator,
} from "./quiet-audit-state.ts";

const execute = promisify(execFile);
const profiles = ["control", "pg18"] as const;
const quietStageSchema = z.enum([
  "control-v6-native",
  "control-lookup-settlement",
  "bootstrap-control-v6",
  "bootstrap-control-outcome-lookup",
  "bootstrap-control-v7",
  "bootstrap-control-outcome-lookup-v2",
  "bootstrap-registered-session-v1",
  "bootstrap-control-v8",
  "bootstrap-registered-session-v2",
]);
const watchdogMessageSchema = z.strictObject({
  type: z.enum(["armed", "disarmed", "failed"]),
  runId: z.uuid(),
});

async function processStartedAt(pid: number): Promise<string> {
  const value = (
    await execute("ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 2000,
      maxBuffer: 4096,
    })
  ).stdout.trim();
  assert.ok(value.length > 0 && value.length <= 256, "QUIET_AUDIT_PROCESS_IDENTITY");
  return value;
}

async function assertSource(expected: string) {
  assert.equal(
    (await captureControlV6SourceFreeze()).sha256,
    expected,
    "QUIET_AUDIT_SOURCE_CHANGED",
  );
}

export function quietAuditFailureCode(error: unknown): string {
  if (error instanceof Error) {
    const firstLine = error.message.split("\n")[0];
    if (firstLine && /^QUIET_[A-Z0-9_]{1,100}$/u.test(firstLine)) {
      return firstLine;
    }
  }
  return "QUIET_AUDIT_UNCONFIRMED";
}

function exchangeWatchdog(
  child: ChildProcess,
  runId: string,
  request: "arm" | "disarm",
  type: "armed" | "disarmed",
) {
  return new Promise<void>((accept, reject) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.connected) {
      reject(new Error("QUIET_AUDIT_WATCHDOG_NOT_LIVE"));
      return;
    }
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      child.off("message", message);
      child.off("exit", exit);
      child.off("error", failed);
      if (error) {
        reject(error);
      } else {
        accept();
      }
    };
    const message = (raw: unknown) => {
      const parsed = watchdogMessageSchema.safeParse(raw);
      if (!parsed.success || parsed.data.runId !== runId || parsed.data.type === "failed") {
        finish(new Error("QUIET_AUDIT_WATCHDOG_PROTOCOL"));
        return;
      }
      if (parsed.data.type === type) {
        finish();
      }
    };
    const exit = () => finish(new Error("QUIET_AUDIT_WATCHDOG_EXITED"));
    const failed = () => finish(new Error("QUIET_AUDIT_WATCHDOG_FAILED"));
    const timer = setTimeout(
      () => finish(new Error("QUIET_AUDIT_WATCHDOG_ACK_UNCONFIRMED")),
      quietAuditLimits.restoreMs,
    );
    child.on("message", message);
    child.once("exit", exit);
    child.once("error", failed);
    child.send({ type: request, runId }, (error) => {
      if (error) {
        finish(new Error("QUIET_AUDIT_WATCHDOG_IPC_UNCONFIRMED"));
      }
    });
  });
}

function observeWatchdogExit(child: ChildProcess): Promise<void> {
  return new Promise((accept, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      if (child.exitCode === 0) {
        accept();
      } else {
        reject(new Error("QUIET_AUDIT_WATCHDOG_EXIT_UNCONFIRMED"));
      }
      return;
    }
    const finish = (code: number | null) => {
      clearTimeout(timer);
      child.off("exit", finish);
      if (code === 0) {
        accept();
      } else {
        reject(new Error("QUIET_AUDIT_WATCHDOG_EXIT_UNCONFIRMED"));
      }
    };
    const timer = setTimeout(() => finish(null), quietAuditLimits.restoreMs);
    child.once("exit", finish);
  });
}

export interface QuietAuditSession {
  readonly runId: string;
  readonly directory: string;
  readonly bootstrapContract?: QuietBootstrapContract | undefined;
  check(): Promise<void>;
  verifyBootstrapAllocations(): Promise<void>;
  complete(): Promise<void>;
  restoreAfterFailure(): Promise<void>;
}

/** No normal application or load command belongs to this capability. */
export async function prepareQuietAuditSession(input: {
  readonly stage: string;
  readonly checkOwner: () => Promise<void>;
  readonly allowUninstalled?: boolean;
}): Promise<QuietAuditSession | undefined> {
  assert.equal(process.env.PQE_PRO_QUALIFICATION_SET, activeQualification.qualificationSet);
  const stage = quietStageSchema.parse(input.stage);
  let bootstrapContract: QuietBootstrapContract | undefined;

  if (stage === "bootstrap-control-v8") {
    bootstrapContract = "operations_v8";
  } else if (stage === "bootstrap-registered-session-v2") {
    bootstrapContract = "registered_session_borrow_v2";
  }

  await input.checkOwner();
  const frozen = await captureControlV6SourceFreeze();
  const runId = randomUUID();
  const directory = resolve(".runtime/quiet-audit", runId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const statePath = join(directory, "state.json");
  const events = await open(join(directory, "events.jsonl"), "wx", 0o600);
  let observations = 0;
  let operator: QuietAuditOperator | undefined;
  let operatorBody: string | undefined;
  let watchdog: ChildProcess | undefined;
  let watchdogFailed = false;
  let restoration: Promise<void> | undefined;
  let finishing: Promise<void> | undefined;
  let completed = false;

  const saveState = async () => {
    assert.ok(state);
    await writeQuietPrivateJson(statePath, quietAuditStateSchema.parse(state), true);
  };
  const custody: QuietAuditCustody = {
    runId,
    sourceSha256: frozen.sha256,
    bootstrapContract,
    async check() {
      await input.checkOwner();
      await assertSource(frozen.sha256);
      if (operatorBody) {
        assert.equal(await readFile(quietAuditOperatorPath, "utf8"), operatorBody);
      }
      if (watchdog) {
        assert.ok(
          watchdog.pid && watchdog.exitCode === null && !watchdogFailed,
          "QUIET_AUDIT_WATCHDOG_NOT_LIVE",
        );
        process.kill(watchdog.pid, 0);
      }
    },
    async record(stage, facts) {
      observations++;
      assert.ok(
        observations <= quietAuditLimits.maximumObservations,
        "QUIET_AUDIT_OBSERVATION_BOUND",
      );
      if (stage === "helper-exit-confirmed") {
        await recordQuietHelperExit(directory, runId, facts);
      }
      if (stage === "helper-created" || stage === "helper-fenced") {
        assert.ok(state);
        const helper = quietAuditHelperSchema.parse(facts.helper);
        assert.equal(helper.runId, runId);
        if (stage === "helper-created") {
          assert.equal(
            state.helpers.some((value) => value.containerId === helper.containerId),
            false,
          );
          state.helpers.push(helper);
          assert.ok(state.helpers.length <= quietAuditLimits.maximumHelpers);
        } else {
          state.helpers = state.helpers.filter((value) => value.containerId !== helper.containerId);
        }
        state.observations = observations;
        await saveState();
      }
      const publicFacts = {
        stage,
        observedAt: new Date().toISOString(),
        profile: profiles.find((value) => value === facts.profile) ?? null,
        helper:
          stage === "helper-created" || stage === "helper-fenced"
            ? quietAuditHelperSchema.parse(facts.helper)
            : null,
        sha256:
          typeof facts.sha256 === "string" && /^[a-f0-9]{64}$/u.test(facts.sha256)
            ? facts.sha256
            : null,
      };
      await events.writeFile(JSON.stringify(publicFacts) + "\n");
      await events.sync();
    },
  };
  const docker = createQuietAuditDocker(custody);
  const targets: QuietAuditTarget[] = [];
  const onlineFacts: { profile: QuietAuditProfile; value: QuietOnlineFacts }[] = [];
  try {
    const census = await verifyQuietSourceCensus(custody);
    await writeQuietPrivateJson(join(directory, "source-census-before.json"), census);
    for (const profile of profiles) {
      const target = await docker.pin(profile);
      targets.push(target);
      onlineFacts.push({ profile, value: await captureQuietOnlineFacts(target, custody, "on") });
    }
  } catch (error) {
    await events.close();
    if (
      input.allowUninstalled &&
      error instanceof Error &&
      error.message === "QUIET_AUDIT_CONTRACTS_NOT_INSTALLED"
    ) {
      return undefined;
    }
    throw error;
  }

  const state = quietAuditStateSchema.parse({
    version: 1,
    runId,
    ownerPid: process.pid,
    sourceSha256: frozen.sha256,
    bootstrapContract,
    phase: "pinned",
    targets: targets.map(encodeQuietAuditTarget),
    offConfigs: targets.map((target) => ({
      profile: target.profile,
      file: encodeQuietAuditFile(ownedQuietOffFile(target, runId)),
    })),
    helpers: [],
    onlineFacts,
    observations,
    restorationConfirmed: false,
    restorationReceipt: null,
  });
  await writeQuietPrivateJson(statePath, state);
  try {
    watchdog = fork(quietAuditWatchdogScript, [statePath], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: [],
    });
    watchdog.on("error", () => {
      watchdogFailed = true;
    });
    assert.ok(watchdog.pid, "QUIET_AUDIT_WATCHDOG_PID");
    operator = quietAuditOperatorSchema.parse({
      version: 1,
      qualificationSet: activeQualification.qualificationSet,
      runId,
      ownerPid: process.pid,
      ownerStartedAt: await processStartedAt(process.pid),
      watchdogPid: watchdog.pid,
      watchdogStartedAt: await processStartedAt(watchdog.pid),
      watchdogSha256: quietAuditHash(await readFile(quietAuditWatchdogScript)),
      sourceSha256: frozen.sha256,
      bootstrapContract,
      directory,
    });
    await writeQuietPrivateJson(quietAuditOperatorPath, operator);
    operatorBody = await readFile(quietAuditOperatorPath, "utf8");
    await exchangeWatchdog(watchdog, runId, "arm", "armed");
    state.phase = "armed";
    await saveState();

    for (const target of targets) {
      state.phase = "stopping";
      await saveState();
      await docker.stopClean(target);
      state.phase = "offline";
      await saveState();
      const inspection = await docker.createHelper(target, "inspection");
      const original = onlineFacts.find((value) => value.profile === target.profile);
      assert.ok(original);
      const proof = await inspectQuietOfflineHeadroom(
        target,
        inspection,
        docker,
        quietOnlineFactsSchema.parse(original.value),
        custody,
        quietAuditAllocationBudgets[target.profile],
      );
      await writeQuietPrivateJson(join(directory, `${target.profile}-offline.json`), proof);
      await docker.fenceHelper(target, inspection);
      const writer = await docker.createHelper(target, "configuration");
      const off = ownedQuietOffFile(target, runId);
      await docker.publishConfig(target, writer, target.originalConfig.sha256, off);
      await docker.fenceHelper(target, writer);
      state.phase = "starting_off";
      await saveState();
      await docker.start(target);
      const actual = await verifyQuietStartup(target, proof, custody, off.sha256);
      await writeQuietPrivateJson(join(directory, `${target.profile}-startup.json`), actual);
    }
    state.phase = "quiet";
    await saveState();
  } catch (error) {
    await writeQuietPrivateJson(join(directory, "preparation-failure.json"), {
      code: quietAuditFailureCode(error),
    }).catch(() => undefined);
    if (operator) {
      try {
        await finish(false);
      } catch (cleanup) {
        watchdog?.unref();
        watchdog?.channel?.unref();
        await events.close().catch(() => undefined);
        throw new AggregateError([error, cleanup], "QUIET_AUDIT_PREPARATION_AND_RESTORE_FAILED", {
          cause: cleanup,
        });
      }
    } else {
      watchdog?.kill("SIGTERM");
      if (watchdog) {
        await observeWatchdogExit(watchdog).catch(() => undefined);
      }
      await events.close();
    }
    throw error;
  }

  async function restore(requireSettled: boolean) {
    restoration ??= restoreQuietAuditFromState(statePath, requireSettled);
    await restoration;
  }

  async function finishConfirmed(requireSettled: boolean) {
    if (completed) {
      return;
    }
    await restore(requireSettled);
    assert.ok(watchdog && operator && operatorBody);
    let ownershipConfirmed = requireSettled;
    if (!requireSettled) {
      try {
        for (const target of targets) {
          const original = onlineFacts.find((value) => value.profile === target.profile);
          assert.ok(original);
          await verifyQuietRestored(
            target,
            quietOnlineFactsSchema.parse(original.value),
            custody,
            {},
          );
        }
        ownershipConfirmed = true;
      } catch {
        ownershipConfirmed = false;
      }
    }
    if (ownershipConfirmed) {
      const census = await verifyQuietSourceCensus(custody);
      await writeQuietPrivateJson(join(directory, "source-census-after.json"), census);
    }
    await exchangeWatchdog(watchdog, runId, "disarm", "disarmed");
    await observeWatchdogExit(watchdog);
    if (!ownershipConfirmed) {
      await events.close();
      completed = true;
      throw new Error("QUIET_AUDIT_ON_RESTORED_OWNERSHIP_UNCONFIRMED");
    }
    await input.checkOwner();
    assert.equal(await readFile(quietAuditOperatorPath, "utf8"), operatorBody);
    await rename(quietAuditOperatorPath, join(directory, "operator.original.json"));
    const parent = await open(dirname(quietAuditOperatorPath), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    await events.close();
    completed = true;
  }

  async function finish(requireSettled: boolean) {
    finishing ??= finishConfirmed(requireSettled).catch(async (error: unknown) => {
      watchdog?.unref();
      watchdog?.channel?.unref();
      await events.close().catch(() => undefined);
      throw error;
    });
    await finishing;
  }

  return {
    runId,
    directory,
    bootstrapContract,
    async check() {
      assert.equal(completed, false, "QUIET_AUDIT_SESSION_COMPLETED");
      await custody.check();
      await assertQuietAuditCapability(new Set([process.pid]));
    },
    async verifyBootstrapAllocations() {
      assert.equal(completed, false, "QUIET_AUDIT_SESSION_COMPLETED");
      assert.ok(bootstrapContract !== undefined, "QUIET_AUDIT_BOOTSTRAP_REQUIRED");
      await custody.check();
      await assertQuietAuditCapability(new Set([process.pid]));

      for (const target of targets) {
        const before = quietOnlineFactsSchema.parse(
          await readQuietPrivateJson(join(directory, `${target.profile}-startup.json`)),
        );
        const after = await captureQuietOnlineFacts(target, custody, "off");

        assert.equal(before.profile, target.profile, "QUIET_BOOTSTRAP_PROFILE_CHANGED");
        assert.equal(before.serverId, target.serverId, "QUIET_BOOTSTRAP_SERVER_CHANGED");
        assert.equal(
          after.systemIdentifier,
          before.systemIdentifier,
          "QUIET_BOOTSTRAP_SYSTEM_CHANGED",
        );
        assert.equal(
          after.postmasterStartedAt,
          before.postmasterStartedAt,
          "QUIET_BOOTSTRAP_POSTMASTER_CHANGED",
        );
        assert.equal(after.schemaSha256, before.schemaSha256, "QUIET_BOOTSTRAP_SCHEMA_CHANGED");

        const proof = proveQuietBootstrapAllocation(
          bootstrapContract,
          target.profile,
          before.checkpoint,
          after.checkpoint,
        );

        await writeQuietPrivateJson(
          join(directory, `${target.profile}-bootstrap-allocation.json`),
          proof,
        );
        await custody.record("bootstrap_allocation_confirmed", {
          profile: target.profile,
          serverId: target.serverId,
          contract: bootstrapContract,
          consumed: proof.consumed,
          bound: proof.bound,
          reserve: proof.reserve,
        });
      }
    },
    complete: () => finish(true),
    restoreAfterFailure: () => finish(false),
  };
}

/** Restore maintenance without clearing any execution/source reservation. */
export async function restoreQuietAuditFromState(statePath: string, requireSettled: boolean) {
  const started = performance.now();
  let state = quietAuditStateSchema.parse(await readQuietPrivateJson(statePath));
  const directory = dirname(statePath);
  const attempt = randomUUID();
  let restorationObservations = 0;
  assert.equal(directory, resolve(".runtime/quiet-audit", state.runId));
  const custody: QuietAuditCustody = {
    runId: state.runId,
    sourceSha256: state.sourceSha256,
    bootstrapContract: state.bootstrapContract,
    async check() {
      const operator = quietAuditOperatorSchema.parse(
        await readQuietPrivateJson(quietAuditOperatorPath, 8192),
      );
      assert.equal(operator.runId, state.runId);
      assert.equal(operator.sourceSha256, state.sourceSha256);
      assert.equal(
        operator.bootstrapContract,
        state.bootstrapContract,
        "QUIET_AUDIT_BOOTSTRAP_BINDING",
      );
      assert.equal(operator.ownerPid, state.ownerPid);
      assert.equal(operator.directory, directory);
    },
    async record(stage, facts) {
      restorationObservations++;
      assert.ok(
        restorationObservations <= quietAuditLimits.maximumObservations,
        "QUIET_AUDIT_OBSERVATION_BOUND",
      );
      if (stage === "helper-exit-confirmed") {
        await recordQuietHelperExit(directory, state.runId, facts);
      }
      if (stage === "helper-created" || stage === "helper-fenced") {
        const helper = quietAuditHelperSchema.parse(facts.helper);
        if (stage === "helper-created") {
          state.helpers.push(helper);
        } else {
          state.helpers = state.helpers.filter((value) => value.containerId !== helper.containerId);
        }
        state = quietAuditStateSchema.parse(state);
        await writeQuietPrivateJson(statePath, state, true);
      }
    },
  };
  const docker = createQuietAuditDocker(custody);
  state.phase = "restoring";
  state.restorationConfirmed = false;
  state.restorationReceipt = null;
  await writeQuietPrivateJson(statePath, state, true);
  const targets = state.targets.map(decodeQuietAuditTarget);
  const blocked = new Set<QuietAuditProfile>();
  const failures: unknown[] = [];
  for (const helper of [...state.helpers]) {
    const target = targets.find((value) => value.profile === helper.profile);
    assert.ok(target);
    try {
      await docker.fenceHelper(target, helper);
    } catch (error) {
      blocked.add(target.profile);
      failures.push(error);
    }
  }
  const restoredProfiles = new Set<QuietAuditProfile>();
  for (const target of targets) {
    if (blocked.has(target.profile)) {
      continue;
    }
    let helper;
    try {
      helper = await docker.createHelper(target, "configuration");
      const actual = await docker.readConfig(target, helper);
      const off = state.offConfigs.find((value) => value.profile === target.profile);
      assert.ok(off);
      const ownedOff = decodeQuietAuditFile(off.file);
      assert.deepEqual(ownedOff, ownedQuietOffFile(target, state.runId));
      assert.ok(
        actual.sha256 === target.originalConfig.sha256 || actual.sha256 === ownedOff.sha256,
        "QUIET_AUDIT_FOREIGN_CONFIG",
      );
      if (actual.sha256 !== target.originalConfig.sha256) {
        await docker.publishConfig(target, helper, ownedOff.sha256, target.originalConfig);
      }
      const container = await docker.assertTarget(target);
      if (!container.running) {
        await docker.start(target);
      } else {
        try {
          const quiescence = await observeQuietRestorationQuiescence(target, custody);
          const original = state.onlineFacts.find((value) => value.profile === target.profile);
          assert.ok(original);
          const baseline = quietOnlineFactsSchema.parse(original.value);
          assert.equal(quiescence.profile, target.profile, "QUIET_AUDIT_RESTART_PROFILE_CHANGED");
          assert.equal(quiescence.serverId, target.serverId, "QUIET_AUDIT_RESTART_SERVER_CHANGED");
          assert.equal(
            quiescence.systemIdentifier,
            baseline.systemIdentifier,
            "QUIET_AUDIT_RESTART_SYSTEM_CHANGED",
          );
          assert.equal(
            quiescence.schemaSha256,
            baseline.schemaSha256,
            "QUIET_AUDIT_RESTART_SCHEMA_CHANGED",
          );
          assert.equal(
            quiescence.profileSettingsSha256,
            target.settingsSha256,
            "QUIET_AUDIT_RESTART_SETTINGS_CHANGED",
          );
          assert.equal(
            quiescence.configSha256,
            target.originalConfig.sha256,
            "QUIET_AUDIT_RESTART_CONFIG_CHANGED",
          );

          if (quiescence.mode === "off" || quiescence.pendingRestart) {
            if (!permitsQuietOnRestart(quiescence)) {
              await writeQuietPrivateJson(
                join(directory, `${target.profile}-on-restart-blocked-${attempt}.json`),
                quiescence,
              );
              throw new Error("QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");
            }
            const source = await verifyQuietSourceCensus(custody);
            const current = await docker.assertTarget(target);
            assert.equal(current.running, true, "QUIET_AUDIT_RESTART_POSTMASTER_NOT_RUNNING");
            assert.ok(current.pid > 0, "QUIET_AUDIT_RESTART_POSTMASTER_PID");
            assert.equal(current.pid, container.pid, "QUIET_AUDIT_RESTART_POSTMASTER_CHANGED");
            assert.equal(
              current.startedAt,
              container.startedAt,
              "QUIET_AUDIT_RESTART_BIRTH_CHANGED",
            );
            const currentTarget: QuietAuditTarget = Object.freeze({
              ...target,
              postmasterStartedAt: quiescence.postmasterStartedAt,
              processStartedAt: current.startedAt,
            });
            await writeQuietPrivateJson(
              join(directory, `${target.profile}-on-restart-intent-${attempt}.json`),
              {
                version: 1,
                runId: state.runId,
                quiescence,
                source,
                current,
                originalConfigSha256: target.originalConfig.sha256,
                debtReleased: false,
              },
            );
            const exited = await docker.stopClean(currentTarget);
            const started = await docker.start(currentTarget);
            await writeQuietPrivateJson(
              join(directory, `${target.profile}-on-restart-completed-${attempt}.json`),
              {
                version: 1,
                runId: state.runId,
                exited,
                started,
                debtReleased: false,
              },
            );
          }
        } catch (error) {
          try {
            const current = await docker.assertTarget(target);
            if (current.running) {
              await docker.reload(target);
            } else {
              await docker.start(target);
            }
          } catch (physicalFailure) {
            throw new AggregateError(
              [error, physicalFailure],
              "QUIET_AUDIT_ON_RESTORATION_FAILED",
              {
                cause: physicalFailure,
              },
            );
          }
          throw error;
        }
      }
      const original = state.onlineFacts.find((value) => value.profile === target.profile);
      assert.ok(original);
      const restored = await verifyQuietRestored(
        target,
        quietOnlineFactsSchema.parse(original.value),
        custody,
        { allowUnsettledOwnership: true },
      );
      const config = await docker.readConfig(target, helper);
      assert.deepEqual(config, target.originalConfig, "QUIET_AUDIT_ORIGINAL_CONFIG_UNCONFIRMED");
      await writeQuietPrivateJson(
        join(directory, `${target.profile}-restored-${attempt}.json`),
        restored,
      );
      restoredProfiles.add(target.profile);
    } catch (error) {
      failures.push(error);
    } finally {
      if (helper) {
        try {
          await docker.fenceHelper(target, helper);
        } catch (error) {
          failures.push(error);
        }
      }
    }
  }
  if (requireSettled && restoredProfiles.size === targets.length) {
    for (const target of targets) {
      try {
        const original = state.onlineFacts.find((value) => value.profile === target.profile);
        assert.ok(original);
        await verifyQuietRestored(
          target,
          quietOnlineFactsSchema.parse(original.value),
          custody,
          {},
        );
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (performance.now() - started > quietAuditLimits.restoreMs) {
    failures.push(new Error("QUIET_AUDIT_RESTORATION_BOUND_EXCEEDED"));
  }
  if (failures.length > 0 || state.helpers.length > 0 || restoredProfiles.size !== targets.length) {
    state.phase = "failed_guarded";
    try {
      await writeQuietPrivateJson(join(directory, `restoration-failure-${attempt}.json`), {
        version: 1,
        runId: state.runId,
        restoredProfiles: [...restoredProfiles],
        restorationObservations,
        failures: failures.map(quietAuditFailureCode),
        guardsRetained: true,
        debtReleased: false,
      });
    } catch (error) {
      failures.push(error);
    }
    try {
      await writeQuietPrivateJson(statePath, state, true);
    } catch (error) {
      failures.push(error);
    }
    throw new AggregateError(failures, "QUIET_AUDIT_RESTORATION_UNCONFIRMED", {
      cause: failures[0],
    });
  }
  state.phase = "restored";
  state.restorationConfirmed = true;
  state.restorationReceipt = join(directory, `restoration-${attempt}.json`);
  await writeQuietPrivateJson(state.restorationReceipt, {
    version: 1,
    runId: state.runId,
    sourceSha256: state.sourceSha256,
    originalOnRestored: true,
    normalCompletion: requireSettled,
    debtReleased: false,
  });
  await writeQuietPrivateJson(statePath, state, true);
}
