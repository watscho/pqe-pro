import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rename } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { z } from "zod";
import { captureControlV6SourceFreeze } from "./control-v6-native-guards.ts";
import { createQuietAuditDocker } from "./quiet-audit-docker.ts";
import { assertQuietOnRestartEvidence } from "./quiet-audit-restoration-evidence.ts";
import { readQuietOnRestartRecords } from "./quiet-audit-restoration-records.ts";
import {
  quietAuditLimits,
  type QuietAuditContainerState,
  type QuietAuditCustody,
} from "./quiet-audit-contracts.ts";
import {
  quietOnlineFactsSchema,
  verifyQuietRestored,
  verifyQuietSourceCensus,
} from "./quiet-audit-headroom.ts";
import {
  decodeQuietAuditTarget,
  quietAuditHash,
  quietAuditOperatorPath,
  quietAuditStateSchema,
  readQuietPrivateJson,
  writeQuietPrivateJson,
} from "./quiet-audit-state.ts";
import {
  assertQuietConformanceGuard,
  assertQuietConformanceOuter,
  captureQuietConformanceGuard,
  decodeQuietConformanceOperator,
  quietConformanceCases,
  quietConformanceFailure,
  quietConformanceFixtureSchema,
  quietConformanceMessageSchema,
  quietConformanceStartedAt,
  type QuietConformanceCase,
  type QuietConformanceGuard,
  type QuietConformanceMessage,
} from "./quiet-audit-conformance-worker.ts";

const workerScript = resolve("tests/pro/quiet-audit-conformance-worker.ts");
const caseMs = 600000;
const operationMs = 420000;
const profiles = ["control", "pg18"] as const;
const deathCases: ReadonlySet<QuietConformanceCase> = new Set([
  "death_before_off",
  "death_after_stop",
  "death_quiet_exhausted_preparation",
  "death_before_disarm",
  "ipc_loss",
]);
type Barrier = Extract<QuietConformanceMessage, { type: "barrier" }>;
type Complete = Extract<QuietConformanceMessage, { type: "complete" }>;
const labels: Readonly<Record<QuietConformanceCase, string>> = Object.freeze({
  success: "QPN1: actual same-container OFF/ON transition and idempotent completion",
  death_before_off: "QPN2: independent restoration after owner death before OFF",
  death_after_stop: "QPN3: independent restoration after positive stop before boot",
  death_quiet_exhausted_preparation:
    "QPN4: owner death in quiet with exhausted preparation observations",
  death_before_disarm: "QPN5: owner death before watchdog disarm acknowledgment",
  ipc_loss: "QPN6: real IPC loss fences live owner before independent ON restoration",
  second_start_failure:
    "QPN7: lost acknowledgment after actual second-target start restores both targets",
  safe_refusals:
    "QPN8: wrong-target and foreign-config candidates refuse without altering actual files",
});

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
      return true;
    }
    throw error;
  }
}

async function waitFor<T>(deadline: number, observation: () => Promise<T | undefined>): Promise<T> {
  for (let index = 0; index < quietAuditLimits.maximumObservations; index++) {
    const value = await observation();
    if (value !== undefined) {
      return value;
    }
    assert.ok(performance.now() < deadline, "QUIET_CONFORMANCE_OBSERVATION_DEADLINE");
    // The returned observation supplies proof; this timer only bounds polling frequency.
    await new Promise<void>((accept) =>
      setTimeout(accept, Math.min(500, Math.max(1, deadline - performance.now()))),
    );
  }
  throw new Error("QUIET_CONFORMANCE_OBSERVATION_BOUND");
}

async function assertOriginalExited(
  pid: number,
  startedAt: string,
  deadline: number,
): Promise<void> {
  await waitFor(deadline, async () => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error instanceof Error && Reflect.get(error, "code") === "ESRCH") {
        return true;
      }
      throw error;
    }
    const current = await quietConformanceStartedAt(pid).catch(() => undefined);
    // A different birth proves the recorded process exited; never signal that reused PID.
    return current !== undefined && current !== startedAt ? true : undefined;
  });
}

function observeWorker(child: ChildProcess) {
  const messages: QuietConformanceMessage[] = [];
  const stderrChunks: Buffer[] = [];
  const stderr = child.stderr;
  assert.ok(stderr, "QUIET_CONFORMANCE_STDERR_PIPE_REQUIRED");
  let stderrBytes = 0;
  let stderrExceeded = false;
  let failure: string | undefined;
  const message = (raw: unknown) => {
    const parsed = quietConformanceMessageSchema.safeParse(raw);
    if (!parsed.success || messages.length >= 8) {
      failure ??= "QUIET_CONFORMANCE_WORKER_PROTOCOL";
    } else {
      messages.push(parsed.data);
    }
  };
  const failed = () => {
    failure ??= "QUIET_CONFORMANCE_WORKER_TRANSPORT";
  };
  const diagnostic = (chunk: Buffer) => {
    const remaining = 16384 - stderrBytes;
    if (remaining > 0) {
      const retained = Buffer.from(chunk.subarray(0, remaining));
      stderrChunks.push(retained);
      stderrBytes += retained.length;
    }
    if (chunk.length > remaining) {
      stderrExceeded = true;
      failure ??= "QUIET_CONFORMANCE_STDERR_BOUND";
      child.kill("SIGKILL");
    }
  };
  child.on("message", message);
  child.on("error", failed);
  stderr.on("data", diagnostic);
  stderr.on("error", failed);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((accept) => {
    child.once("close", (code, signal) => accept({ code, signal }));
  });
  return {
    diagnostics() {
      const bytes = Buffer.concat(stderrChunks, stderrBytes);
      return {
        base64: bytes.toString("base64"),
        sha256: quietAuditHash(bytes),
        size: stderrBytes,
        maximumBytes: 16384,
        exceeded: stderrExceeded,
      };
    },
    async closedBy(deadline: number) {
      return await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (accept, reject) => {
          const timer = setTimeout(
            () => reject(new Error("QUIET_CONFORMANCE_WORKER_EXIT_UNCONFIRMED")),
            Math.max(1, deadline - performance.now()),
          );
          void closed.then((value) => {
            clearTimeout(timer);
            accept(value);
          });
        },
      );
    },
    async message(type: "barrier" | "complete", deadline: number): Promise<Barrier | Complete> {
      return await waitFor(deadline, async () => {
        assert.equal(failure, undefined, failure ?? "QUIET_CONFORMANCE_WORKER_FAILURE");
        const rejected = messages.find((value) => value.type === "failed");
        assert.equal(
          rejected,
          undefined,
          rejected?.type === "failed" ? rejected.code : "QUIET_CONFORMANCE_WORKER_FAILED",
        );
        const value = messages.find((entry) => entry.type === type);
        if (value?.type === "barrier" || value?.type === "complete") {
          return value;
        }
        assert.ok(
          child.exitCode === null && child.signalCode === null,
          "QUIET_CONFORMANCE_WORKER_EXITED_EARLY",
        );
        return undefined;
      });
    },
    dispose() {
      child.off("message", message);
      child.off("error", failed);
      stderr.off("data", diagnostic);
      if (stderr.closed) {
        stderr.off("error", failed);
      } else {
        stderr.once("close", () => stderr.off("error", failed));
      }
    },
  };
}

async function send(
  child: ChildProcess,
  caseId: QuietConformanceCase,
  type: "release" | "disconnect_watchdog",
) {
  assert.equal(child.connected, true, "QUIET_CONFORMANCE_PARENT_IPC_CLOSED");
  await new Promise<void>((accept, reject) => {
    child.send({ type, caseId }, (error) => {
      if (error) {
        reject(new Error("QUIET_CONFORMANCE_PARENT_IPC_FAILED"));
      } else {
        accept();
      }
    });
  });
}

async function assertHelperAbsence(runId: string, daemonId: string) {
  const endpointOutput = await execute(
    "docker",
    ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"],
    { timeout: 15000, maxBuffer: 131072 },
  );
  assert.equal(endpointOutput.stderr, "", "QUIET_CONFORMANCE_DOCKER_WARNING");
  const raw: unknown = JSON.parse(endpointOutput.stdout);
  const endpoint = z
    .string()
    .max(512)
    .regex(/^unix:\/\/\/[^\s]+$/u)
    .parse(raw);
  assert.equal(
    Array.from(endpoint).some((value) => value.charCodeAt(0) < 32 || value.charCodeAt(0) === 127),
    false,
    "QUIET_CONFORMANCE_DOCKER_ENDPOINT",
  );
  const identity = await execute("docker", ["--host", endpoint, "info", "--format", "{{.ID}}"], {
    timeout: 15000,
    maxBuffer: 131072,
  });
  assert.equal(identity.stderr, "", "QUIET_CONFORMANCE_DAEMON_WARNING");
  assert.equal(identity.stdout.trim(), daemonId, "QUIET_CONFORMANCE_DAEMON_CHANGED");
  const output = await execute(
    "docker",
    [
      "--host",
      endpoint,
      "ps",
      "--all",
      "--no-trunc",
      "--filter",
      "label=org.pqe.project=progressive-query-engine",
      "--filter",
      "label=org.pqe.role=quiet-audit-helper",
      "--filter",
      `label=org.pqe.quiet_run=${runId}`,
      "--format",
      "{{.ID}}",
    ],
    { timeout: 15000, maxBuffer: 131072 },
  );
  assert.equal(output.stderr, "", "QUIET_CONFORMANCE_HELPER_CENSUS_WARNING");
  assert.equal(output.stdout.trim(), "", "QUIET_CONFORMANCE_HELPERS_RETAINED");
}

async function assertExitReceipts(directory: string, runId: string) {
  const names = (await readdir(directory)).filter((name) =>
    /^helper-exit-[a-f0-9]{64}\.json$/u.test(name),
  );
  assert.ok(names.length >= 2 && names.length <= 16, "QUIET_CONFORMANCE_HELPER_EXIT_RECEIPTS");
  const digests: Record<string, string> = {};
  for (const name of names) {
    const value = z
      .object({
        version: z.literal(1),
        runId: z.literal(runId),
        helper: z.object({
          containerId: z.string().regex(/^[a-f0-9]{64}$/u),
          runId: z.literal(runId),
        }),
        state: z.object({ running: z.literal(false), pid: z.literal(0) }),
        physicalExitConfirmed: z.literal(true),
      })
      .parse(await readQuietPrivateJson(join(directory, name), 8192));
    assert.equal(
      name,
      `helper-exit-${value.helper.containerId}.json`,
      "QUIET_CONFORMANCE_EXIT_RECEIPT_BINDING",
    );
    digests[name] = quietAuditHash(await readFile(join(directory, name)));
  }
  return digests;
}

async function archiveAfterProof(operator: QuietConformanceGuard, destination: string) {
  await assertQuietConformanceGuard(operator);
  assert.equal(await missing(destination), true, "QUIET_CONFORMANCE_ARCHIVE_EXISTS");
  await rename(operator.path, destination);
  for (const path of [dirname(operator.path), dirname(destination)]) {
    const directory = await open(path, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  const archived = await captureQuietConformanceGuard(destination);
  assert.equal(archived.sha256, operator.sha256, "QUIET_CONFORMANCE_ARCHIVE_HASH");
  for (const field of ["dev", "ino", "size", "uid", "gid", "mode", "mtimeMs"] as const) {
    assert.equal(
      archived.identity[field],
      operator.identity[field],
      "QUIET_CONFORMANCE_ARCHIVE_METADATA",
    );
  }
  return archived;
}

async function runCase(
  caseId: QuietConformanceCase,
  root: string,
  evidenceDirectory: string,
  fixture: z.infer<typeof quietConformanceFixtureSchema>,
) {
  const directory = join(root, caseId);
  await mkdir(directory, { mode: 0o700 });
  const fixturePath = join(directory, "fixture.json");
  await writeQuietPrivateJson(fixturePath, fixture);
  const child = fork(workerScript, [fixturePath], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    execArgv: [],
  });
  const observer = observeWorker(child);
  const workerPid = child.pid;
  const deadline = performance.now() + operationMs;
  let barrier: Barrier | undefined;
  let workerResult: Complete | undefined;
  let operatorArchivedBySuite = false;
  let timerFailure = false;
  const ownerTimer = setTimeout(() => {
    timerFailure = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, operationMs);
  const preStates = new Map<string, QuietAuditContainerState>();
  try {
    assert.ok(workerPid, "QUIET_CONFORMANCE_WORKER_PID");
    const startedAt = await quietConformanceStartedAt(workerPid);
    const firstMessage = await observer.message("barrier", deadline);
    assert.ok(firstMessage.type === "barrier", "QUIET_CONFORMANCE_BARRIER_REQUIRED");
    barrier = firstMessage;
    const operatorGuard = firstMessage.operator;
    assert.equal(barrier.caseId, caseId, "QUIET_CONFORMANCE_CASE_CHANGED");
    const expectedPoint: Readonly<Record<QuietConformanceCase, Barrier["point"]>> = {
      success: "quiet",
      death_before_off: "before_off",
      death_after_stop: "after_stop",
      death_quiet_exhausted_preparation: "quiet",
      death_before_disarm: "before_disarm",
      ipc_loss: "quiet",
      second_start_failure: "second_start",
      safe_refusals: "quiet",
    };
    assert.equal(barrier.point, expectedPoint[caseId], "QUIET_CONFORMANCE_WRONG_BARRIER");
    assert.equal(
      barrier.physicalSecondStartObserved,
      caseId === "second_start_failure",
      "QUIET_CONFORMANCE_SECOND_START_NOT_OBSERVED",
    );
    const operator = decodeQuietConformanceOperator(barrier.operator);
    assert.equal(operator.ownerPid, workerPid, "QUIET_CONFORMANCE_OPERATOR_WORKER");
    assert.equal(operator.ownerStartedAt, startedAt, "QUIET_CONFORMANCE_OPERATOR_BIRTH");
    assert.equal(operator.sourceSha256, fixture.sourceSha256, "QUIET_CONFORMANCE_OPERATOR_FREEZE");
    assert.equal(
      operator.directory,
      resolve(".runtime/quiet-audit", operator.runId),
      "QUIET_CONFORMANCE_OPERATOR_DIRECTORY",
    );
    assert.equal(barrier.operator.path, quietAuditOperatorPath, "QUIET_CONFORMANCE_OPERATOR_PATH");
    await assertQuietConformanceGuard(barrier.operator);
    const statePath = join(operator.directory, "state.json");
    const atBarrier = quietAuditStateSchema.parse(await readQuietPrivateJson(statePath));
    assert.equal(atBarrier.runId, operator.runId, "QUIET_CONFORMANCE_STATE_RUN");
    assert.equal(atBarrier.ownerPid, workerPid, "QUIET_CONFORMANCE_STATE_OWNER");
    assert.equal(atBarrier.helpers.length, 0, "QUIET_CONFORMANCE_BARRIER_HELPERS");
    const custody: QuietAuditCustody = {
      runId: operator.runId,
      sourceSha256: fixture.sourceSha256,
      async check() {
        await assertQuietConformanceOuter(fixture);
        await assertQuietConformanceGuard(operatorGuard);
      },
      record(stage, facts) {
        return writeQuietPrivateJson(join(directory, `independent-${stage}-${randomUUID()}.json`), {
          stage,
          profile: typeof facts.profile === "string" ? facts.profile : null,
          configSha256: typeof facts.configSha256 === "string" ? facts.configSha256 : null,
        });
      },
    };
    const docker = createQuietAuditDocker(custody);
    const targets = atBarrier.targets.map(decodeQuietAuditTarget);
    for (const target of targets) {
      preStates.set(target.profile, await docker.assertTarget(target));
    }
    if (caseId === "death_quiet_exhausted_preparation") {
      const backupPath = join(
        operator.directory,
        "conformance-preparation-observations.original.json",
      );
      assert.equal(
        quietAuditHash(await readFile(backupPath)),
        barrier.observationBackupSha256,
        "QUIET_CONFORMANCE_PREPARATION_BACKUP_HASH",
      );
      const backup = z
        .object({
          runId: z.literal(operator.runId),
          sourceSha256: z.literal(fixture.sourceSha256),
          base64: z.string(),
          originalStateSha256: z.string(),
          onlyInjectedField: z.literal("observations"),
          injectedValue: z.literal(quietAuditLimits.maximumObservations),
        })
        .parse(await readQuietPrivateJson(backupPath));
      const bytes = Buffer.from(backup.base64, "base64");
      assert.equal(
        quietAuditHash(bytes),
        backup.originalStateSha256,
        "QUIET_CONFORMANCE_PREPARATION_ORIGINAL_HASH",
      );
      const raw: unknown = JSON.parse(bytes.toString("utf8"));
      const original = quietAuditStateSchema.parse(raw);
      assert.ok(
        original.observations < quietAuditLimits.maximumObservations,
        "QUIET_CONFORMANCE_PREPARATION_ALREADY_EXHAUSTED",
      );
      assert.equal(
        atBarrier.observations,
        quietAuditLimits.maximumObservations,
        "QUIET_CONFORMANCE_PREPARATION_NOT_EXHAUSTED",
      );
      assert.equal(
        quietAuditHash(JSON.stringify({ ...atBarrier, observations: original.observations })),
        quietAuditHash(JSON.stringify(original)),
        "QUIET_CONFORMANCE_INJECTION_CHANGED_OTHER_FIELDS",
      );
    }
    if (caseId === "ipc_loss") {
      await send(child, caseId, "disconnect_watchdog");
    } else if (deathCases.has(caseId)) {
      assert.equal(
        await quietConformanceStartedAt(workerPid),
        startedAt,
        "QUIET_CONFORMANCE_KILL_IDENTITY_CHANGED",
      );
      assert.equal(child.kill("SIGKILL"), true, "QUIET_CONFORMANCE_OWNER_KILL_UNCONFIRMED");
    } else {
      await send(child, caseId, "release");
      const completedMessage = await observer.message("complete", deadline);
      assert.ok(completedMessage.type === "complete", "QUIET_CONFORMANCE_COMPLETION_REQUIRED");
      workerResult = completedMessage;
    }
    const closed = await observer.closedBy(deadline);
    assert.equal(timerFailure, false, "QUIET_CONFORMANCE_CASE_TIMER_EXPIRED");
    if (deathCases.has(caseId)) {
      assert.ok(
        closed.signal === "SIGKILL" || (caseId === "ipc_loss" && closed.signal === "SIGTERM"),
        "QUIET_CONFORMANCE_ACTUAL_OWNER_DEATH_REQUIRED",
      );
      await assertOriginalExited(workerPid, operator.ownerStartedAt, deadline);
      await waitFor(deadline, async () => {
        const path = join(operator.directory, `watchdog-restored-${operator.watchdogPid}.json`);
        if (await missing(path)) {
          return undefined;
        }
        return z
          .strictObject({
            version: z.literal(1),
            runId: z.literal(operator.runId),
            originalOnRestored: z.literal(true),
            sourceOwnershipCertified: z.literal(false),
            guardsRetained: z.literal(true),
            debtReleased: z.literal(false),
          })
          .parse(await readQuietPrivateJson(path, 8192));
      });
      const intent = z
        .object({
          runId: z.literal(operator.runId),
          originalOwnerExitConfirmed: z.literal(true),
          cause: z.literal("ipc_lost"),
          debtReleased: z.literal(false),
        })
        .parse(
          await readQuietPrivateJson(
            join(operator.directory, `watchdog-restoration-intent-${operator.watchdogPid}.json`),
            8192,
          ),
        );
      assert.equal(intent.cause, "ipc_lost", "QUIET_CONFORMANCE_IPC_LOSS_NOT_OBSERVED");
      await assertOriginalExited(operator.watchdogPid, operator.watchdogStartedAt, deadline);
    } else {
      assert.equal(closed.code, 0, "QUIET_CONFORMANCE_WORKER_FAILED");
      assert.equal(closed.signal, null, "QUIET_CONFORMANCE_WORKER_SIGNAL");
      assert.ok(workerResult);
      assert.equal(workerResult.caseId, caseId, "QUIET_CONFORMANCE_RESULT_CASE");
      assert.equal(workerResult.runId, operator.runId, "QUIET_CONFORMANCE_RESULT_RUN");
      assert.equal(
        workerResult.directory,
        operator.directory,
        "QUIET_CONFORMANCE_RESULT_DIRECTORY",
      );
      assert.equal(
        workerResult.expectedFailure,
        caseId === "second_start_failure",
        "QUIET_CONFORMANCE_FAILURE_CLASSIFICATION",
      );
      assert.equal(
        workerResult.injectedStarts,
        caseId === "second_start_failure" ? 1 : 0,
        "QUIET_CONFORMANCE_START_INJECTION_COUNT",
      );
      assert.equal(
        workerResult.idempotentCompletions,
        caseId === "success" ? 3 : 0,
        "QUIET_CONFORMANCE_IDEMPOTENCE",
      );
      assert.equal(
        workerResult.refusalFixtures,
        caseId === "safe_refusals" ? 5 : 0,
        "QUIET_CONFORMANCE_SAFE_FIXTURES",
      );
      await assertOriginalExited(operator.watchdogPid, operator.watchdogStartedAt, deadline);
      const archived = await captureQuietConformanceGuard(
        join(operator.directory, "operator.original.json"),
      );
      assert.equal(
        archived.sha256,
        barrier.operator.sha256,
        "QUIET_CONFORMANCE_NORMAL_OPERATOR_HASH",
      );
      assert.equal(
        archived.identity.ino,
        barrier.operator.identity.ino,
        "QUIET_CONFORMANCE_NORMAL_OPERATOR_INODE",
      );
      const archivedGuard = archived;
      custody.check = async () => {
        await assertQuietConformanceOuter(fixture);
        await assertQuietConformanceGuard(archivedGuard);
      };
    }
    const restoredState = quietAuditStateSchema.parse(await readQuietPrivateJson(statePath));
    assert.equal(restoredState.phase, "restored", "QUIET_CONFORMANCE_NOT_RESTORED");
    assert.equal(
      restoredState.restorationConfirmed,
      true,
      "QUIET_CONFORMANCE_RESTORATION_UNCONFIRMED",
    );
    assert.equal(restoredState.helpers.length, 0, "QUIET_CONFORMANCE_HELPERS_CHARGED");
    if (caseId === "success") {
      const receipts = (await readdir(operator.directory)).filter((name) =>
        /^restoration-[a-f0-9-]{36}\.json$/u.test(name),
      );
      assert.equal(receipts.length, 1, "QUIET_CONFORMANCE_IDEMPOTENT_RESTORATION_REPEATED");
    }
    if (caseId === "death_quiet_exhausted_preparation") {
      assert.equal(
        restoredState.observations,
        quietAuditLimits.maximumObservations,
        "QUIET_CONFORMANCE_PREPARATION_COUNTER_RESET",
      );
    }
    assert.ok(restoredState.restorationReceipt);
    const receipt = z
      .object({
        runId: z.literal(operator.runId),
        sourceSha256: z.literal(fixture.sourceSha256),
        originalOnRestored: z.literal(true),
        normalCompletion: z.boolean(),
        debtReleased: z.literal(false),
      })
      .parse(await readQuietPrivateJson(restoredState.restorationReceipt, 8192));
    assert.equal(
      receipt.normalCompletion,
      !deathCases.has(caseId) && caseId !== "second_start_failure",
      "QUIET_CONFORMANCE_RESTORATION_SCOPE",
    );
    const independent = [];
    for (const profile of profiles) {
      const target = targets.find((value) => value.profile === profile);
      const original = atBarrier.onlineFacts.find((value) => value.profile === profile);
      assert.ok(target && original, "QUIET_CONFORMANCE_TARGET_BASELINE");
      const proof = await verifyQuietRestored(
        target,
        quietOnlineFactsSchema.parse(original.value),
        custody,
      );
      const current = await docker.pin(profile);
      for (const field of [
        "serverId",
        "containerId",
        "daemonId",
        "imageId",
        "imageDigest",
        "architecture",
        "volumeName",
        "volumeMount",
        "pgData",
        "configPath",
        "settingsSha256",
        "storageSha256",
        "containerSha256",
      ] as const) {
        assert.equal(current[field], target[field], "QUIET_CONFORMANCE_TARGET_PIN_CHANGED");
      }
      for (const field of ["sha256", "uid", "gid", "mode", "size"] as const) {
        assert.equal(
          current.originalConfig[field],
          target.originalConfig[field],
          "QUIET_CONFORMANCE_ORIGINAL_FILE_CHANGED",
        );
      }
      assert.equal(
        quietAuditHash(current.postgresElf),
        quietAuditHash(target.postgresElf),
        "QUIET_CONFORMANCE_POSTGRES_EXECUTABLE_CHANGED",
      );
      const before = preStates.get(profile);
      assert.ok(before);

      if (before.running && current.processStartedAt !== before.startedAt) {
        const after = await docker.assertTarget(current);
        const records = await readQuietOnRestartRecords(
          operator.directory,
          operator.runId,
          profile,
          after,
        );

        assertQuietOnRestartEvidence({
          runId: operator.runId,
          target,
          original: quietOnlineFactsSchema.parse(original.value),
          before,
          after,
          postmasterStartedAt: proof.postmasterStartedAt,
          ...records,
        });
      }

      if (!before.running) {
        assert.ok(
          Date.parse(current.processStartedAt) > Date.parse(target.processStartedAt),
          "QUIET_CONFORMANCE_STOPPED_TARGET_NOT_STARTED",
        );
      }

      independent.push({
        profile,
        configSha256: proof.configSha256,
        schemaSha256: proof.schemaSha256,
        settingsSha256: proof.allSettingsSha256,
        otherClients: proof.otherClients,
        otherTransactions: proof.otherTransactions,
        ownership: proof.ownership,
      });
    }
    const source = await verifyQuietSourceCensus(custody);
    await assertHelperAbsence(operator.runId, targets[0]?.daemonId ?? "");
    const helperExitReceipts = await assertExitReceipts(operator.directory, operator.runId);
    assert.equal(timerFailure, false, "QUIET_CONFORMANCE_CASE_TIMER_EXPIRED");
    assert.ok(performance.now() <= deadline, "QUIET_CONFORMANCE_CASE_BOUND");
    await custody.check();
    const proofPath = join(operator.directory, `conformance-${caseId}-independent-proof.json`);
    await writeQuietPrivateJson(proofPath, {
      version: 1,
      caseId,
      runId: operator.runId,
      sourceSha256: fixture.sourceSha256,
      operatorSha256: barrier.operator.sha256,
      independent,
      source,
      helperExitReceipts,
      ownerExitConfirmed: true,
      watchdogExitConfirmed: true,
      noControlActorWork: true,
      retainedRowXminHistoryQualified: false,
      debtReleased: false,
    });
    if (deathCases.has(caseId)) {
      await custody.check();
      await archiveAfterProof(
        barrier.operator,
        join(operator.directory, `conformance-${caseId}-operator.original.json`),
      );
      operatorArchivedBySuite = true;
    }
    assert.equal(
      await missing(quietAuditOperatorPath),
      true,
      "QUIET_CONFORMANCE_OPERATOR_RETAINED",
    );
    await assertQuietConformanceOuter(fixture);
    await writeQuietPrivateJson(join(directory, "worker-diagnostics.json"), observer.diagnostics());
    await writeQuietPrivateJson(join(evidenceDirectory, `${caseId}.json`), {
      version: 1,
      caseId,
      runId: operator.runId,
      sourceSha256: fixture.sourceSha256,
      passed: true,
      actualPhysicalRestoration: true,
      expectedFault: deathCases.has(caseId) || caseId === "second_start_failure",
      fixtureRefusals: caseId === "safe_refusals",
      noControlActorWork: true,
      retainedRowXminHistoryQualified: false,
      businessLoadQualifiedWhileOff: false,
      proofPath,
      privateStateDirectory: operator.directory,
      debtReleased: false,
    });
  } catch (error) {
    const primary = quietConformanceFailure(error);
    await writeQuietPrivateJson(join(evidenceDirectory, `${caseId}-failed.json`), {
      version: 1,
      caseId,
      code: primary,
      passed: false,
      outerGuardRetained: true,
      operatorArchivedBySuite,
      retainedRowXminHistoryQualified: false,
    }).catch(() => undefined);
    if (child.exitCode === null && child.signalCode === null) {
      // This live handle is the worker forked by this fixture; no PID-only adoption.
      child.kill("SIGKILL");
    }
    let ownerExitConfirmed = false;
    await observer.closedBy(performance.now() + 30000).then(
      () => {
        ownerExitConfirmed = true;
      },
      () => {
        child.unref();
        child.channel?.unref();
      },
    );
    await writeQuietPrivateJson(
      join(directory, "worker-failure-diagnostics.json"),
      observer.diagnostics(),
    ).catch(() => undefined);
    // The existing independent watchdog owns emergency ON restoration. Failure never
    // archives its operator or labels that emergency recovery as a passed workload.
    let watchdogExitConfirmed = false;
    if (barrier && ownerExitConfirmed) {
      const operator = decodeQuietConformanceOperator(barrier.operator);
      await assertOriginalExited(
        operator.watchdogPid,
        operator.watchdogStartedAt,
        performance.now() + quietAuditLimits.restoreMs + 30000,
      ).then(
        () => {
          watchdogExitConfirmed = true;
        },
        () => undefined,
      );
    }
    await writeQuietPrivateJson(join(evidenceDirectory, `${caseId}-cleanup-observation.json`), {
      version: 1,
      caseId,
      primaryCode: primary,
      ownerExitConfirmed,
      watchdogExitConfirmed,
      guardsRetained: true,
    }).catch(() => undefined);
    throw new Error(primary, { cause: error });
  } finally {
    clearTimeout(ownerTimer);
    observer.dispose();
  }
}

void test(
  "owned quiet-preparation and independent ON restoration conformance",
  { concurrency: false, timeout: caseMs * quietConformanceCases.length + 60000 },
  async (t) => {
    assert.equal(
      process.env.PQE_PRO_QUALIFICATION_SET,
      activeQualification.qualificationSet,
      "QUIET_CONFORMANCE_SET",
    );
    const evidenceDirectory = resolve(z.string().min(1).parse(process.env.PQE_EVIDENCE_DIR));
    const evidenceRelative = relative(resolve("docs/evidence/pro"), evidenceDirectory);
    assert.ok(
      evidenceRelative !== "" &&
        !evidenceRelative.startsWith("..") &&
        !evidenceRelative.startsWith("/"),
      "QUIET_CONFORMANCE_EVIDENCE_ROUTE",
    );
    assert.equal(
      await realpath(evidenceDirectory),
      evidenceDirectory,
      "QUIET_CONFORMANCE_EVIDENCE_SYMLINK",
    );
    const outer = await captureQuietConformanceGuard(resolve(".runtime/resilience.lock"));
    const raw: unknown = JSON.parse(Buffer.from(outer.bodyBase64, "base64").toString("utf8"));
    const guard = z.object({ pid: z.number().int().positive() }).parse(raw);
    const outerStartedAt = await quietConformanceStartedAt(guard.pid);
    const sourceSha256 = (await captureControlV6SourceFreeze()).sha256;
    const root = resolve(".runtime/quiet-audit-conformance", randomUUID());
    await mkdir(root, { recursive: true, mode: 0o700 });
    let failed = false;
    for (const caseId of quietConformanceCases) {
      const fixture = quietConformanceFixtureSchema.parse({
        version: 1,
        caseId,
        sourceSha256,
        outer,
        outerStartedAt,
      });
      await assertQuietConformanceOuter(fixture);
      assert.equal(
        await missing(quietAuditOperatorPath),
        true,
        "QUIET_CONFORMANCE_PREEXISTING_OPERATOR",
      );
      await t.test(labels[caseId], { concurrency: false, timeout: caseMs }, async () => {
        try {
          await runCase(caseId, root, evidenceDirectory, fixture);
        } catch (error) {
          failed = true;
          throw error;
        }
      });
      if (failed) {
        break;
      }
    }
  },
);
