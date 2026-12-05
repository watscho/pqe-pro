import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, relative, resolve, join } from "node:path";
import { mock } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { captureControlV6SourceFreeze } from "./control-v6-native-guards.ts";
import { Rc7QuietAuditDocker } from "./quiet-audit-docker.ts";
import {
  quietAuditLimits,
  type QuietAuditContainerState,
  type QuietAuditTarget,
  type QuietAuditCustody,
} from "./quiet-audit-contracts.ts";
import {
  quietOfflineHeadroomProofSchema,
  quietOnlineFactsSchema,
  verifyQuietStartup,
} from "./quiet-audit-headroom.ts";
import { prepareQuietAuditSession, type QuietAuditSession } from "./quiet-audit-session.ts";
import {
  quietAuditHash,
  quietAuditOperatorPath,
  quietAuditOperatorSchema,
  quietAuditStateSchema,
  quietAuditWatchdogScript,
  ownedQuietOffFile,
  assertNoQuietAuditCustody,
  readQuietPrivateJson,
  writeQuietPrivateJson,
} from "./quiet-audit-state.ts";

const execute = promisify(childProcess.execFile);
export const quietConformanceCases = Object.freeze([
  "success",
  "death_before_off",
  "death_after_stop",
  "death_quiet_exhausted_preparation",
  "death_before_disarm",
  "ipc_loss",
  "second_start_failure",
  "safe_refusals",
] as const);
export const quietConformanceCaseSchema = z.enum(quietConformanceCases);
export type QuietConformanceCase = z.infer<typeof quietConformanceCaseSchema>;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identitySchema = z.strictObject({
  dev: z.number().int().nonnegative(),
  ino: z.number().int().nonnegative(),
  size: z.number().int().min(1).max(8192),
  uid: z.number().int().nonnegative(),
  gid: z.number().int().nonnegative(),
  mode: z.literal(0o600),
  mtimeMs: z.number().nonnegative(),
});
export const quietConformanceGuardSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  bodyBase64: z.string().min(1).max(10924),
  sha256: digest,
  identity: identitySchema,
});
export type QuietConformanceGuard = z.infer<typeof quietConformanceGuardSchema>;
export const quietConformanceFixtureSchema = z.strictObject({
  version: z.literal(1),
  caseId: quietConformanceCaseSchema,
  sourceSha256: digest,
  outer: quietConformanceGuardSchema,
  outerStartedAt: z.string().min(1).max(256),
});
export const quietConformanceMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("barrier"),
    caseId: quietConformanceCaseSchema,
    point: z.enum(["before_off", "after_stop", "quiet", "before_disarm", "second_start"]),
    operator: quietConformanceGuardSchema,
    observationBackupSha256: digest.nullable(),
    physicalSecondStartObserved: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("complete"),
    caseId: quietConformanceCaseSchema,
    runId: z.uuid(),
    directory: z.string().min(1).max(4096),
    expectedFailure: z.boolean(),
    idempotentCompletions: z.number().int().min(0).max(3),
    injectedStarts: z.number().int().min(0).max(1),
    refusalFixtures: z.number().int().min(0).max(5),
  }),
  z.strictObject({
    type: z.literal("failed"),
    caseId: quietConformanceCaseSchema,
    code: z.string().regex(/^[A-Z][A-Z0-9_]{1,127}$/u),
  }),
]);
export type QuietConformanceMessage = z.infer<typeof quietConformanceMessageSchema>;

type LifecycleMethod = (
  this: Rc7QuietAuditDocker,
  target: QuietAuditTarget,
) => Promise<QuietAuditContainerState>;

function lifecycleMethod(value: unknown): value is LifecycleMethod {
  return typeof value === "function";
}
function sendMethod(value: unknown): value is (this: ChildProcess, ...args: unknown[]) => boolean {
  return typeof value === "function";
}

export function quietConformanceFailure(error: unknown): string {
  if (error instanceof Error) {
    const first = error.message.split("\n")[0];
    if (first && /^[A-Z][A-Z0-9_]{1,127}$/u.test(first)) {
      return first;
    }
  }
  return "QUIET_CONFORMANCE_UNCONFIRMED";
}

export async function quietConformanceStartedAt(pid: number): Promise<string> {
  const output = await execute("ps", ["-p", String(pid), "-o", "lstart="], {
    timeout: 2000,
    maxBuffer: 4096,
  });
  return z.string().min(1).max(256).parse(output.stdout.trim());
}

/**
 * Capture exact guard custody without following a final link or accepting a rewritten inode.
 *
 * The change time is compared neither across the read nor in the retained identity: on the
 * reference host the change time of a recently created file has moved without any write by this
 * project.
 */
export async function captureQuietConformanceGuard(path: string): Promise<QuietConformanceGuard> {
  assert.equal(await realpath(path), resolve(path), "QUIET_CONFORMANCE_GUARD_SYMLINK");
  const before = await lstat(path);
  assert.ok(
    before.isFile() && !before.isSymbolicLink() && before.nlink === 1,
    "QUIET_CONFORMANCE_GUARD_FILE",
  );
  assert.equal(before.uid, process.getuid?.(), "QUIET_CONFORMANCE_GUARD_OWNER");
  assert.equal(before.mode & 0o777, 0o600, "QUIET_CONFORMANCE_GUARD_MODE");
  assert.ok(before.size > 0 && before.size <= 8192, "QUIET_CONFORMANCE_GUARD_BOUND");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await file.stat();
    assert.equal(opened.dev, before.dev, "QUIET_CONFORMANCE_GUARD_DEVICE");
    assert.equal(opened.ino, before.ino, "QUIET_CONFORMANCE_GUARD_INODE");
    const bytes = await file.readFile();
    const after = await lstat(path);
    // The change time is not compared: on the reference host it moves without any write by this project.
    for (const field of ["dev", "ino", "size", "uid", "gid", "mode", "mtimeMs", "nlink"] as const) {
      assert.equal(after[field], before[field], "QUIET_CONFORMANCE_GUARD_CHANGED_DURING_READ");
    }
    assert.equal(bytes.length, before.size, "QUIET_CONFORMANCE_GUARD_SIZE");
    return quietConformanceGuardSchema.parse({
      path: resolve(path),
      bodyBase64: bytes.toString("base64"),
      sha256: quietAuditHash(bytes),
      identity: {
        dev: before.dev,
        ino: before.ino,
        size: before.size,
        uid: before.uid,
        gid: before.gid,
        mode: before.mode & 0o777,
        mtimeMs: before.mtimeMs,
      },
    });
  } finally {
    await file.close();
  }
}

export async function assertQuietConformanceGuard(expected: QuietConformanceGuard): Promise<void> {
  const actual = await captureQuietConformanceGuard(expected.path);
  assert.equal(actual.sha256, expected.sha256, "QUIET_CONFORMANCE_GUARD_BYTES_CHANGED");
  assert.deepEqual(actual.identity, expected.identity, "QUIET_CONFORMANCE_GUARD_METADATA_CHANGED");
}

export function decodeQuietConformanceOperator(guard: QuietConformanceGuard) {
  const bytes = Buffer.from(guard.bodyBase64, "base64");
  assert.equal(bytes.toString("base64"), guard.bodyBase64, "QUIET_CONFORMANCE_OPERATOR_ENCODING");
  assert.equal(quietAuditHash(bytes), guard.sha256, "QUIET_CONFORMANCE_OPERATOR_HASH");
  const raw: unknown = JSON.parse(bytes.toString("utf8"));
  return quietAuditOperatorSchema.parse(raw);
}

export async function assertQuietConformanceOuter(
  fixture: z.infer<typeof quietConformanceFixtureSchema>,
): Promise<void> {
  assert.equal(
    fixture.outer.path,
    resolve(".runtime/resilience.lock"),
    "QUIET_CONFORMANCE_OUTER_PATH",
  );
  await assertQuietConformanceGuard(fixture.outer);
  const raw: unknown = JSON.parse(Buffer.from(fixture.outer.bodyBase64, "base64").toString("utf8"));
  const owner = z
    .strictObject({
      pid: z.number().int().positive(),
      runId: z.uuid(),
      target: z.literal("pro-quiet-audit-conformance"),
    })
    .parse(raw);
  assert.equal(
    await quietConformanceStartedAt(owner.pid),
    fixture.outerStartedAt,
    "QUIET_CONFORMANCE_OUTER_PROCESS_CHANGED",
  );
  const command = (
    await execute("ps", ["-p", String(owner.pid), "-o", "command="], {
      timeout: 2000,
      maxBuffer: 8192,
    })
  ).stdout
    .trim()
    .split(/\s+/u);
  const index = command.findIndex(
    (value) => value === "tests/pro/run.mjs" || value === resolve("tests/pro/run.mjs"),
  );
  assert.ok(index >= 1, "QUIET_CONFORMANCE_RUNNER_COMMAND");
  assert.deepEqual(
    command.slice(index + 1),
    ["quiet-audit-conformance"],
    "QUIET_CONFORMANCE_RUNNER_ARGUMENTS",
  );
  let parent = process.ppid;
  let found = false;
  for (let depth = 0; depth < 16 && parent > 1; depth++) {
    if (parent === owner.pid) {
      found = true;
      break;
    }
    const value = (
      await execute("ps", ["-p", String(parent), "-o", "ppid="], { timeout: 2000, maxBuffer: 4096 })
    ).stdout.trim();
    assert.match(value, /^[1-9][0-9]*$/u, "QUIET_CONFORMANCE_ANCESTOR");
    parent = Number(value);
  }
  assert.equal(found, true, "QUIET_CONFORMANCE_RUNNER_NOT_ANCESTOR");
  assert.equal(
    (await captureControlV6SourceFreeze()).sha256,
    fixture.sourceSha256,
    "QUIET_CONFORMANCE_SOURCE_CHANGED",
  );
}

async function main() {
  assert.equal(process.argv.length, 3, "QUIET_CONFORMANCE_WORKER_ARGUMENTS");
  assert.equal(
    process.env.PQE_PRO_QUALIFICATION_SET,
    activeQualification.qualificationSet,
    "QUIET_CONFORMANCE_SET",
  );
  const fixturePath = resolve(z.string().min(1).parse(process.argv[2]));
  const root = resolve(".runtime/quiet-audit-conformance");
  const child = relative(root, fixturePath);
  assert.ok(
    child !== "" && !child.startsWith("..") && !child.startsWith("/"),
    "QUIET_CONFORMANCE_FIXTURE_PATH",
  );
  const fixture = quietConformanceFixtureSchema.parse(
    await readQuietPrivateJson(fixturePath, 32768),
  );
  const commandSchema = z.strictObject({
    type: z.enum(["release", "disconnect_watchdog"]),
    caseId: quietConformanceCaseSchema,
  });
  const send = process.send?.bind(process);
  assert.ok(send, "QUIET_CONFORMANCE_PARENT_IPC_REQUIRED");
  let watchdog: ChildProcess | undefined;
  let capturedOperator: QuietConformanceGuard | undefined;
  let session: QuietAuditSession | undefined;
  let injectedStarts = 0;
  let physicalSecondStartObserved = false;
  let refusalFixtures = 0;
  let observedFirstStop = false;
  let disarmIntercepted = false;
  let heldDisarm: Promise<void> | undefined;
  const barrierCancellations = new Set<() => void>();
  const forkSpy = mock.method(childProcess, "fork");
  syncBuiltinESMExports();

  const notify = async (message: QuietConformanceMessage) => {
    quietConformanceMessageSchema.parse(message);
    await new Promise<void>((accept, reject) => {
      send(message, undefined, undefined, (error: Error | null) => {
        if (error) {
          reject(new Error("QUIET_CONFORMANCE_PARENT_SEND_FAILED"));
        } else {
          accept();
        }
      });
    });
  };
  const parentCommand = () => {
    const original = new Promise<z.infer<typeof commandSchema>>((accept, reject) => {
      const cancel = () => finish(new Error("QUIET_CONFORMANCE_BARRIER_CANCELLED"));
      const finish = (error?: Error, value?: z.infer<typeof commandSchema>) => {
        clearTimeout(timer);
        process.off("message", message);
        process.off("disconnect", disconnected);
        barrierCancellations.delete(cancel);
        if (error) {
          reject(error);
        } else {
          assert.ok(value);
          accept(value);
        }
      };
      const message = (raw: unknown) => {
        const parsed = commandSchema.safeParse(raw);
        if (!parsed.success || parsed.data.caseId !== fixture.caseId) {
          finish(new Error("QUIET_CONFORMANCE_PARENT_PROTOCOL"));
        } else {
          finish(undefined, parsed.data);
        }
      };
      const disconnected = () => finish(new Error("QUIET_CONFORMANCE_PARENT_DISCONNECTED"));
      const timer = setTimeout(() => finish(new Error("QUIET_CONFORMANCE_BARRIER_BOUND")), 120000);
      process.once("message", message);
      process.once("disconnect", disconnected);
      barrierCancellations.add(cancel);
    });
    // A failed send still leaves this exact original observed until owned cancellation.
    void original.catch(() => undefined);
    return original;
  };

  const barrier = async (
    point: "before_off" | "after_stop" | "quiet" | "before_disarm" | "second_start",
    observationBackupSha256: string | null = null,
  ) => {
    await assertQuietConformanceOuter(fixture);
    const operator = await captureQuietConformanceGuard(quietAuditOperatorPath);
    const parsed = decodeQuietConformanceOperator(operator);
    assert.equal(parsed.ownerPid, process.pid, "QUIET_CONFORMANCE_WORKER_NOT_OWNER");
    assert.equal(parsed.sourceSha256, fixture.sourceSha256, "QUIET_CONFORMANCE_OPERATOR_SOURCE");
    assert.equal(watchdog?.pid, parsed.watchdogPid, "QUIET_CONFORMANCE_WATCHDOG_HANDLE_BINDING");
    capturedOperator = operator;
    const waiting = parentCommand();
    await notify({
      type: "barrier",
      caseId: fixture.caseId,
      point,
      operator,
      observationBackupSha256,
      physicalSecondStartObserved,
    });
    return await waiting;
  };

  const pinSpy = mock.method(Rc7QuietAuditDocker.prototype, "pin");
  const originalStop: unknown = Object.getOwnPropertyDescriptor(
    Rc7QuietAuditDocker.prototype,
    "stopClean",
  )?.value;

  assert.ok(lifecycleMethod(originalStop), "QUIET_CONFORMANCE_ORIGINAL_STOP_REQUIRED");

  mock.method(
    Rc7QuietAuditDocker.prototype,
    "stopClean",
    async function (this: Rc7QuietAuditDocker, target: QuietAuditTarget) {
      if (!observedFirstStop) {
        observedFirstStop = true;
        const call = forkSpy.mock.calls.find(
          (value) => value.arguments[0] === quietAuditWatchdogScript,
        );
        const result: unknown = call?.result;
        assert.ok(
          result instanceof childProcess.ChildProcess,
          "QUIET_CONFORMANCE_REAL_WATCHDOG_REQUIRED",
        );
        watchdog = result;
        if (fixture.caseId === "death_before_disarm") {
          const originalSend: unknown = Reflect.get(watchdog, "send");

          assert.ok(sendMethod(originalSend), "QUIET_CONFORMANCE_ORIGINAL_SEND_REQUIRED");

          const ownedWatchdog = watchdog;
          mock.method(watchdog, "send", (...args: unknown[]) => {
            const message = z.object({ type: z.string() }).safeParse(args[0]);
            if (message.success && message.data.type === "disarm" && !disarmIntercepted) {
              disarmIntercepted = true;
              heldDisarm = barrier("before_disarm")
                .then(() => {
                  Reflect.apply(originalSend, ownedWatchdog, args);
                })
                .catch(() => process.exit(1));
              return true;
            }
            const sent: unknown = Reflect.apply(originalSend, ownedWatchdog, args);
            return z.boolean().parse(sent);
          });
        }
        if (fixture.caseId === "death_before_off") {
          const state = await this.assertTarget(target);
          assert.equal(state.running, true, "QUIET_CONFORMANCE_BEFORE_OFF_NOT_RUNNING");
          await barrier("before_off");
        }
      }
      const result = await originalStop.call(this, target);
      if (fixture.caseId === "death_after_stop" && target.profile === "control") {
        assert.equal(result.running, false, "QUIET_CONFORMANCE_STOP_NOT_OBSERVED");
        assert.equal(result.pid, 0, "QUIET_CONFORMANCE_STOP_PID_RETAINED");
        await barrier("after_stop");
      }
      return result;
    },
  );
  const originalStart: unknown = Object.getOwnPropertyDescriptor(
    Rc7QuietAuditDocker.prototype,
    "start",
  )?.value;

  assert.ok(lifecycleMethod(originalStart), "QUIET_CONFORMANCE_ORIGINAL_START_REQUIRED");

  mock.method(
    Rc7QuietAuditDocker.prototype,
    "start",
    async function (this: Rc7QuietAuditDocker, target: QuietAuditTarget) {
      if (
        fixture.caseId === "second_start_failure" &&
        target.profile === "pg18" &&
        injectedStarts === 0
      ) {
        const actual = await originalStart.call(this, target);
        assert.ok(actual.running && actual.pid > 0, "QUIET_CONFORMANCE_SECOND_START_NOT_PHYSICAL");
        injectedStarts++;
        physicalSecondStartObserved = true;
        await barrier("second_start");
        throw new Error("QUIET_CONFORMANCE_SECOND_START_INJECTED");
      }
      return await originalStart.call(this, target);
    },
  );

  let expectedFailure = false;
  let idempotentCompletions = 0;
  try {
    try {
      session = await prepareQuietAuditSession({
        stage: "control-v6-native",
        checkOwner: () => assertQuietConformanceOuter(fixture),
      });
      assert.ok(session, "QUIET_CONFORMANCE_PREPARATION_REQUIRED");
    } catch (error) {
      if (
        fixture.caseId !== "second_start_failure" ||
        quietConformanceFailure(error) !== "QUIET_CONFORMANCE_SECOND_START_INJECTED"
      ) {
        throw error;
      }
      expectedFailure = true;
    }

    if (session) {
      await session.check();
      if (fixture.caseId === "death_quiet_exhausted_preparation") {
        const path = join(session.directory, "state.json");
        const bytes = await readFile(path);
        const state = quietAuditStateSchema.parse(await readQuietPrivateJson(path));
        const backup = join(
          session.directory,
          "conformance-preparation-observations.original.json",
        );
        await writeQuietPrivateJson(backup, {
          version: 1,
          runId: session.runId,
          sourceSha256: fixture.sourceSha256,
          originalStateSha256: quietAuditHash(bytes),
          base64: bytes.toString("base64"),
          originalObservations: state.observations,
          onlyInjectedField: "observations",
          injectedValue: quietAuditLimits.maximumObservations,
        });
        await writeQuietPrivateJson(
          path,
          { ...state, observations: quietAuditLimits.maximumObservations },
          true,
        );
        await barrier("quiet", quietAuditHash(await readFile(backup)));
      } else if (fixture.caseId === "ipc_loss") {
        const command = await barrier("quiet");
        assert.equal(command.type, "disconnect_watchdog", "QUIET_CONFORMANCE_IPC_COMMAND");
        assert.ok(watchdog?.connected, "QUIET_CONFORMANCE_WATCHDOG_IPC_NOT_LIVE");
        watchdog.disconnect();
        await parentCommand();
      } else if (fixture.caseId !== "death_before_disarm") {
        await barrier("quiet");
      }

      if (fixture.caseId === "safe_refusals") {
        await assert.rejects(assertNoQuietAuditCustody(), {
          message: "QUIET_AUDIT_UNRESOLVED_CUSTODY",
        });
        refusalFixtures++;
        const pinCall = pinSpy.mock.calls.find((value) => value.arguments[0] === "control");
        assert.ok(pinCall, "QUIET_CONFORMANCE_REAL_PIN_CALL_REQUIRED");
        assert.ok(pinCall.result, "QUIET_CONFORMANCE_REAL_PIN_RESULT_REQUIRED");
        const ownerDocker: unknown = pinCall.this;
        assert.ok(
          ownerDocker instanceof Rc7QuietAuditDocker,
          "QUIET_CONFORMANCE_REAL_DOCKER_REQUIRED",
        );
        const target = await pinCall.result;
        await assert.rejects(ownerDocker.assertTarget({ ...target, containerId: "0".repeat(64) }), {
          message: "QUIET_AUDIT_DOCKER_ASSERT_TARGET_UNCONFIRMED",
        });
        refusalFixtures++;
        const helper = await ownerDocker.createHelper(target, "configuration");
        try {
          const before = await ownerDocker.readConfig(target, helper);
          const bytes = Buffer.concat([
            target.originalConfig.bytes,
            Buffer.from("\n# foreign candidate; never published\n"),
          ]);
          const foreign = {
            ...target.originalConfig,
            bytes,
            size: bytes.length,
            sha256: quietAuditHash(bytes),
          };
          await assert.rejects(ownerDocker.publishConfig(target, helper, before.sha256, foreign), {
            message: "QUIET_AUDIT_DOCKER_PUBLISH_CONFIG_UNCONFIRMED",
          });
          const after = await ownerDocker.readConfig(target, helper);
          assert.equal(
            after.sha256,
            before.sha256,
            "QUIET_CONFORMANCE_REFUSAL_CHANGED_ACTUAL_BYTES",
          );
          assert.equal(after.uid, before.uid, "QUIET_CONFORMANCE_REFUSAL_CHANGED_UID");
          assert.equal(after.gid, before.gid, "QUIET_CONFORMANCE_REFUSAL_CHANGED_GID");
          assert.equal(after.mode, before.mode, "QUIET_CONFORMANCE_REFUSAL_CHANGED_MODE");
          refusalFixtures++;
          const off = ownedQuietOffFile(target, session.runId);
          assert.equal(before.sha256, off.sha256, "QUIET_CONFORMANCE_CANONICAL_OFF_REQUIRED");
          await assert.rejects(ownerDocker.publishConfig(target, helper, before.sha256, off), {
            message: "QUIET_AUDIT_DOCKER_PUBLISH_CONFIG_UNCONFIRMED",
          });
          assert.equal(
            (await ownerDocker.assertTarget(target)).running,
            true,
            "QUIET_CONFORMANCE_RUNNING_TARGET_REQUIRED",
          );
          assert.equal(
            (await ownerDocker.readConfig(target, helper)).sha256,
            before.sha256,
            "QUIET_CONFORMANCE_RUNNING_OFF_REFUSAL_CHANGED_BYTES",
          );
          refusalFixtures++;
          const proof = quietOfflineHeadroomProofSchema.parse(
            await readQuietPrivateJson(join(session.directory, "control-offline.json")),
          );
          const startup = quietOnlineFactsSchema.parse(
            await readQuietPrivateJson(join(session.directory, "control-startup.json")),
          );
          const sameBirth = {
            ...proof,
            original: { ...proof.original, postmasterStartedAt: startup.postmasterStartedAt },
          };
          const ownedSession = session;
          const fixtureCustody: QuietAuditCustody = {
            runId: session.runId,
            sourceSha256: fixture.sourceSha256,
            check: () => ownedSession.check(),
            record(stage) {
              return writeQuietPrivateJson(
                join(ownedSession.directory, `conformance-refusal-${stage}.json`),
                { stage, fixtureOnly: true, noDatabaseMutation: true },
              );
            },
          };
          await assert.rejects(
            verifyQuietStartup(target, sameBirth, fixtureCustody, before.sha256),
            { message: "QUIET_FRESH_POSTMASTER_REQUIRED" },
          );
          refusalFixtures++;
        } finally {
          await ownerDocker.fenceHelper(target, helper);
        }
      }

      if (fixture.caseId === "success") {
        await Promise.all([session.complete(), session.complete()]);
        await session.complete();
        await assert.rejects(
          session.check(),
          (error: unknown) => quietConformanceFailure(error) === "QUIET_AUDIT_SESSION_COMPLETED",
        );
        idempotentCompletions = 3;
      } else {
        await session.complete();
      }
    }
    assert.ok(capturedOperator, "QUIET_CONFORMANCE_OPERATOR_NOT_CAPTURED");
    const operator = decodeQuietConformanceOperator(capturedOperator);
    await writeQuietPrivateJson(
      join(dirname(fixturePath), `${fixture.caseId}-worker-result.json`),
      {
        version: 1,
        caseId: fixture.caseId,
        runId: operator.runId,
        sourceSha256: fixture.sourceSha256,
        expectedFailure,
        idempotentCompletions,
        injectedStarts,
        refusalFixtures,
        noControlActorWork: true,
        retainedRowXminHistoryQualified: false,
      },
    );
    await notify({
      type: "complete",
      caseId: fixture.caseId,
      runId: operator.runId,
      directory: operator.directory,
      expectedFailure,
      idempotentCompletions,
      injectedStarts,
      refusalFixtures,
    });
  } catch (error) {
    const primary = quietConformanceFailure(error);
    if (session) {
      await session.restoreAfterFailure().catch(() => undefined);
    }
    await writeQuietPrivateJson(
      join(dirname(fixturePath), `${fixture.caseId}-worker-failure.json`),
      {
        version: 1,
        caseId: fixture.caseId,
        code: primary,
        guardsMustRemainOnUnconfirmedRestoration: true,
      },
    ).catch(() => undefined);
    await notify({ type: "failed", caseId: fixture.caseId, code: primary }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    for (const cancel of barrierCancellations) {
      cancel();
    }
    if (heldDisarm) {
      await heldDisarm;
    }
    mock.restoreAll();
    syncBuiltinESMExports();
    if (process.connected) {
      process.disconnect();
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main().catch((error: unknown) => {
    process.stderr.write(`${quietConformanceFailure(error)}\n`);
    process.exitCode = 1;
    if (process.connected) {
      process.disconnect();
    }
  });
}
