import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";
import {
  createQuietOnRestartFixture,
  type QuietOnRestartFixture,
} from "./fixtures/quiet-on-restart.ts";
import {
  assertQuietOnRestartEvidence,
  quietOnRestartCompletedSchema,
  quietOnRestartIntentSchema,
  type QuietOnRestartEvidenceInput,
} from "./pro/quiet-audit-restoration-evidence.ts";

function assertCode(input: QuietOnRestartEvidenceInput, expected: string): void {
  assert.throws(
    () => assertQuietOnRestartEvidence(input),
    (error: unknown) => error instanceof Error && error.message.split("\n")[0] === expected,
  );
}

void test("complete pinned restart evidence qualifies both targets without changing the input", () => {
  for (const profile of ["control", "pg18"] as const) {
    const fixture = createQuietOnRestartFixture(profile);
    const intent = quietOnRestartIntentSchema.parse(fixture.intent);
    const completed = quietOnRestartCompletedSchema.parse(fixture.completed);

    assert.deepEqual(intent, fixture.intent);
    assert.deepEqual(completed, fixture.completed);
    assert.equal(Object.isFrozen(intent), true);
    assert.equal(Object.isFrozen(intent.current), true);
    assert.equal(Object.isFrozen(completed), true);
    assert.equal(Object.isFrozen(completed.started), true);
    assert.doesNotThrow(() => assertQuietOnRestartEvidence(fixture));
    assert.deepEqual(fixture.intent, intent);
    assert.deepEqual(fixture.completed, completed);
    assert.equal(fixture.intent.debtReleased, false);
    assert.equal(fixture.completed.debtReleased, false);
  }
});

void test("birth and exit ordering retains nanoseconds when every timestamp rounds to one millisecond", () => {
  const fixture = createQuietOnRestartFixture();

  assert.equal(Date.parse(fixture.before.startedAt), Date.parse(fixture.after.startedAt));
  assert.equal(
    Date.parse(fixture.before.startedAt),
    Date.parse(fixture.completed.exited.finishedAt),
  );
  assert.equal(Date.parse(fixture.before.startedAt), Date.parse(fixture.postmasterStartedAt));
  assert.doesNotThrow(() => assertQuietOnRestartEvidence(fixture));
  fixture.completed.exited.finishedAt = "2026-10-30T10:00:00.000000050Z";
  assertCode(fixture, "QUIET_AUDIT_ON_RESTART_EXIT_TIME_REVERSED");
});

void test("prior postmaster birth may equal either observed process boundary", () => {
  const atStart = createQuietOnRestartFixture();

  atStart.before.startedAt = "2026-10-30T10:00:00.000001000Z";
  atStart.intent.current.startedAt = atStart.before.startedAt;
  atStart.completed.exited.startedAt = atStart.before.startedAt;
  assert.doesNotThrow(() => assertQuietOnRestartEvidence(atStart));
  const atExit = createQuietOnRestartFixture();

  atExit.intent.quiescence.postmasterStartedAt = "2026-10-30T10:00:00.000002Z";
  atExit.completed.exited.finishedAt = "2026-10-30T10:00:00.000002000Z";
  atExit.after.finishedAt = atExit.completed.exited.finishedAt;
  atExit.completed.started.finishedAt = atExit.completed.exited.finishedAt;
  assert.doesNotThrow(() => assertQuietOnRestartEvidence(atExit));
});

void test("restart receipts bind the run, target and every original identity and hash", () => {
  const otherRun = "22222222-2222-4222-8222-222222222222";
  const otherHash = "f".repeat(64);
  const cases: readonly {
    readonly name: string;
    readonly code: string;
    readonly change: (fixture: QuietOnRestartFixture) => void;
  }[] = [
    {
      name: "intent run",
      code: "QUIET_AUDIT_ON_RESTART_INTENT_RUN_CHANGED",
      change(fixture) {
        fixture.intent.runId = otherRun;
      },
    },
    {
      name: "completed run",
      code: "QUIET_AUDIT_ON_RESTART_COMPLETED_RUN_CHANGED",
      change(fixture) {
        fixture.completed.runId = otherRun;
      },
    },
    {
      name: "matching receipts from another run",
      code: "QUIET_AUDIT_ON_RESTART_INTENT_RUN_CHANGED",
      change(fixture) {
        fixture.intent.runId = otherRun;
        fixture.completed.runId = otherRun;
      },
    },
    {
      name: "profile",
      code: "QUIET_AUDIT_ON_RESTART_PROFILE_CHANGED",
      change(fixture) {
        fixture.intent.quiescence.profile = "pg18";
      },
    },
    {
      name: "server UUID",
      code: "QUIET_AUDIT_ON_RESTART_SERVER_CHANGED",
      change(fixture) {
        fixture.intent.quiescence.serverId = otherRun;
      },
    },
    {
      name: "physical system",
      code: "QUIET_AUDIT_ON_RESTART_SYSTEM_CHANGED",
      change(fixture) {
        fixture.intent.quiescence.systemIdentifier = "7621234567890123457";
      },
    },
    {
      name: "schema",
      code: "QUIET_AUDIT_ON_RESTART_SCHEMA_CHANGED",
      change(fixture) {
        fixture.intent.quiescence.schemaSha256 = otherHash;
      },
    },
    {
      name: "observed configuration",
      code: "QUIET_AUDIT_ON_RESTART_CONFIG_CHANGED",
      change(fixture) {
        fixture.intent.quiescence.configSha256 = otherHash;
      },
    },
    {
      name: "intent original configuration",
      code: "QUIET_AUDIT_ON_RESTART_ORIGINAL_CONFIG_CHANGED",
      change(fixture) {
        fixture.intent.originalConfigSha256 = otherHash;
      },
    },
    {
      name: "profile settings",
      code: "QUIET_AUDIT_ON_RESTART_SETTINGS_CHANGED",
      change(fixture) {
        fixture.intent.quiescence.profileSettingsSha256 = otherHash;
      },
    },
  ];

  for (const entry of cases) {
    const fixture = createQuietOnRestartFixture();

    entry.change(fixture);
    assert.equal(quietOnRestartIntentSchema.safeParse(fixture.intent).success, true, entry.name);
    assertCode(fixture, entry.code);
  }
});

void test("restart evidence requires positive mutex and known zero execution and provider ownership", () => {
  const mutex = createQuietOnRestartFixture();

  mutex.intent.quiescence.mutexOwned = false;
  assertCode(mutex, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");

  for (const key of ["otherClients", "otherTransactions", "preparedTransactions"] as const) {
    const fixture = createQuietOnRestartFixture();

    fixture.intent.quiescence[key] = 1;
    assertCode(fixture, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");
  }

  for (const key of [
    "generations",
    "operations",
    "providerGenerations",
    "providerOperations",
  ] as const) {
    for (const value of [1, null]) {
      const fixture = createQuietOnRestartFixture();

      fixture.intent.quiescence.ownership[key] = value;
      assertCode(fixture, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");
    }
  }
});

void test("a needless ON restart, pending OFF state and unsupported pending GUC cannot qualify evidence", () => {
  const on = createQuietOnRestartFixture();

  on.intent.quiescence.pendingRestart = false;
  on.intent.quiescence.pendingSettings = [];
  assertCode(on, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");
  const off = createQuietOnRestartFixture();

  off.intent.quiescence.mode = "off";
  assertCode(off, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");
  const unknown = createQuietOnRestartFixture();
  const setting = unknown.intent.quiescence.pendingSettings[0];

  assert.ok(setting !== undefined);
  setting.name = "max_worker_processes";
  assertCode(unknown, "QUIET_AUDIT_ON_RESTART_NOT_PERMITTED");
});

void test("source census must prove the exact rc7 PG17 identity, TLS, ON state and zero clients", () => {
  const fixture = createQuietOnRestartFixture();
  const source = fixture.intent.source;

  for (const patch of [
    { scope: "quiet_eligibility" },
    { serverId: fixture.target.serverId },
    { serverVersion: 180006 },
    { tls: false },
    { mode: "off" },
    { otherClients: 1 },
    { otherTransactions: 1 },
    { preparedTransactions: 1 },
  ]) {
    const input = { ...fixture, intent: { ...fixture.intent, source: { ...source, ...patch } } };

    assert.throws(() => assertQuietOnRestartEvidence(input), ZodError);
  }
});

void test("before/current and positive exit proof cannot be replaced by a changed birth alone", () => {
  const cases: readonly {
    readonly code: string;
    readonly change: (fixture: QuietOnRestartFixture) => void;
  }[] = [
    {
      code: "QUIET_AUDIT_ON_RESTART_CURRENT_CHANGED",
      change(fixture) {
        fixture.intent.current.pid = 303;
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_BEFORE_NOT_RUNNING",
      change(fixture) {
        fixture.before.running = false;
        fixture.intent.current.running = false;
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_BEFORE_PID_MISSING",
      change(fixture) {
        fixture.before.pid = 0;
        fixture.intent.current.pid = 0;
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_EXIT_UNCLEAN",
      change(fixture) {
        fixture.completed.exited.exitCode = 1;
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_EXIT_NOT_STOPPED",
      change(fixture) {
        fixture.completed.exited.running = true;
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_EXIT_PID_RETAINED",
      change(fixture) {
        fixture.completed.exited.pid = 101;
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_EXIT_BIRTH_CHANGED",
      change(fixture) {
        fixture.completed.exited.startedAt = "2026-10-30T10:00:00.000000150Z";
      },
    },
    {
      code: "QUIET_AUDIT_ON_RESTART_EXIT_TIME_REVERSED",
      change(fixture) {
        fixture.completed.exited.finishedAt = "2026-10-30T10:00:00.000000050Z";
      },
    },
  ];

  for (const entry of cases) {
    const fixture = createQuietOnRestartFixture();

    entry.change(fixture);
    assertCode(fixture, entry.code);
  }
});

void test("completed start must match the independent running target after a positive ordered exit", () => {
  const mismatch = createQuietOnRestartFixture();

  mismatch.completed.started.pid = 303;
  assertCode(mismatch, "QUIET_AUDIT_ON_RESTART_STARTED_CHANGED");
  const stopped = createQuietOnRestartFixture();

  stopped.after.running = false;
  stopped.completed.started.running = false;
  assertCode(stopped, "QUIET_AUDIT_ON_RESTART_AFTER_NOT_RUNNING");
  const noPid = createQuietOnRestartFixture();

  noPid.after.pid = 0;
  noPid.completed.started.pid = 0;
  assertCode(noPid, "QUIET_AUDIT_ON_RESTART_AFTER_PID_MISSING");
  const stale = createQuietOnRestartFixture();

  stale.after.startedAt = stale.before.startedAt;
  stale.completed.started.startedAt = stale.before.startedAt;
  assertCode(stale, "QUIET_AUDIT_ON_RESTART_BIRTH_NOT_FRESH");

  for (const startedAt of ["2026-10-30T10:00:00.000002000Z", "2026-10-30T10:00:00.000002100Z"]) {
    const beforeExit = createQuietOnRestartFixture();

    beforeExit.after.startedAt = startedAt;
    beforeExit.completed.started.startedAt = startedAt;
    assertCode(beforeExit, "QUIET_AUDIT_ON_RESTART_START_BEFORE_EXIT");
  }
});

void test("both PostgreSQL births must belong to the proven old and new process intervals", () => {
  for (const prior of ["2026-10-30T10:00:00.000000Z", "2026-10-30T10:00:00.000003Z"]) {
    const fixture = createQuietOnRestartFixture();

    fixture.intent.quiescence.postmasterStartedAt = prior;
    assertCode(fixture, "QUIET_AUDIT_ON_RESTART_PRIOR_POSTMASTER_OUTSIDE_PROCESS");
  }

  const stale = createQuietOnRestartFixture();

  stale.postmasterStartedAt = stale.intent.quiescence.postmasterStartedAt;
  assertCode(stale, "QUIET_AUDIT_ON_RESTART_POSTMASTER_NOT_FRESH");
  const beforeContainer = createQuietOnRestartFixture();

  beforeContainer.postmasterStartedAt = "2026-10-30T10:00:00.000002Z";
  assertCode(beforeContainer, "QUIET_AUDIT_ON_RESTART_POSTMASTER_BEFORE_CONTAINER");
});

void test("missing, corrupt and enlarged receipt shapes never qualify a restart", () => {
  const fixture = createQuietOnRestartFixture();
  const invalid: readonly QuietOnRestartEvidenceInput[] = [
    { ...fixture, intent: undefined },
    { ...fixture, completed: null },
    { ...fixture, intent: [] },
    { ...fixture, completed: "not-a-receipt" },
    { ...fixture, intent: { ...fixture.intent, version: 2 } },
    { ...fixture, intent: { ...fixture.intent, secret: "never-public" } },
    { ...fixture, completed: { ...fixture.completed, secret: "never-public" } },
    {
      ...fixture,
      intent: { ...fixture.intent, current: { ...fixture.intent.current, extra: true } },
    },
    {
      ...fixture,
      intent: { ...fixture.intent, quiescence: { ...fixture.intent.quiescence, extra: true } },
    },
    {
      ...fixture,
      intent: { ...fixture.intent, quiescence: { ...fixture.intent.quiescence, mutexOwned: null } },
    },
    {
      ...fixture,
      intent: {
        ...fixture.intent,
        quiescence: { ...fixture.intent.quiescence, otherClients: null },
      },
    },
    {
      ...fixture,
      intent: { ...fixture.intent, source: { ...fixture.intent.source, extra: true } },
    },
    {
      ...fixture,
      completed: { ...fixture.completed, started: { ...fixture.completed.started, extra: true } },
    },
    { ...fixture, before: { ...fixture.before, pid: 2147483648 } },
    { ...fixture, after: { ...fixture.after, pid: Number.POSITIVE_INFINITY } },
    {
      ...fixture,
      completed: { ...fixture.completed, exited: { ...fixture.completed.exited, exitCode: 256 } },
    },
    { ...fixture, postmasterStartedAt: "2026-10-30T10:00:00.0000030001Z" },
    { ...fixture, postmasterStartedAt: "2026-10-30T10:00:00+00:00" },
    { ...fixture, original: { ...fixture.original, systemIdentifier: "18446744073709551616" } },
    { ...fixture, original: { ...fixture.original, schemaSha256: "a".repeat(63) } },
  ];

  for (const input of invalid) {
    assert.throws(() => assertQuietOnRestartEvidence(input), ZodError);
  }
});

void test("restart proof cannot claim execution or source debt was released", () => {
  const fixture = createQuietOnRestartFixture();

  assert.throws(
    () =>
      assertQuietOnRestartEvidence({
        ...fixture,
        intent: { ...fixture.intent, debtReleased: true },
      }),
    ZodError,
  );
  assert.throws(
    () =>
      assertQuietOnRestartEvidence({
        ...fixture,
        completed: { ...fixture.completed, debtReleased: true },
      }),
    ZodError,
  );
});
