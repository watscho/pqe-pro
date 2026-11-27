import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { ZodError } from "zod";
import { createQuietOnRestartFixture } from "./fixtures/quiet-on-restart.ts";
import { quietAuditLimits } from "./pro/quiet-audit-contracts.ts";
import { readQuietOnRestartRecords } from "./pro/quiet-audit-restoration-records.ts";
import { quietAuditFailureCode } from "./pro/quiet-audit-session.ts";

const scratch = await realpath(await mkdtemp(join(tmpdir(), "pqe-restart-records-")));
const firstAttempt = "11111111-1111-4111-8111-111111111111";
const secondAttempt = "22222222-2222-4222-8222-222222222222";
const thirdAttempt = "33333333-3333-4333-8333-333333333333";
const attempts = [firstAttempt, secondAttempt, thirdAttempt];

after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function directory() {
  return await mkdtemp(join(scratch, "case-"));
}

async function record(path: string, value: unknown) {
  await writeFile(path, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
}

async function pair(
  path: string,
  fixture: ReturnType<typeof createQuietOnRestartFixture>,
  attempt: string,
) {
  const profile = fixture.target.profile;

  await record(join(path, `${profile}-on-restart-intent-${attempt}.json`), fixture.intent);
  await record(join(path, `${profile}-on-restart-completed-${attempt}.json`), fixture.completed);
}

function expectedCode(code: string) {
  return (error: unknown) => quietAuditFailureCode(error) === code;
}

for (const profile of ["control", "pg18"] as const) {
  void test(`restart record discovery selects the exact ${profile} completion`, async () => {
    const path = await directory();
    const fixture = createQuietOnRestartFixture(profile);

    await pair(path, fixture, firstAttempt);

    const selected = await readQuietOnRestartRecords(path, fixture.runId, profile, fixture.after);

    assert.deepEqual(selected.intent, fixture.intent);
    assert.deepEqual(selected.completed, fixture.completed);
    assert.equal(Object.isFrozen(selected.intent), true);
    assert.equal(Object.isFrozen(selected.completed), true);
  });
}

void test("restart record discovery rejects a missing completion", async () => {
  const fixture = createQuietOnRestartFixture();

  await assert.rejects(
    readQuietOnRestartRecords(await directory(), fixture.runId, "control", fixture.after),
    expectedCode("QUIET_RESTART_COMPLETION_NOT_UNIQUE"),
  );
});

void test("restart record discovery requires the corresponding intent", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  await record(join(path, `control-on-restart-completed-${firstAttempt}.json`), fixture.completed);
  await assert.rejects(readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after), {
    code: "ENOENT",
  });
});

void test("restart record discovery rejects two completions for the same observed process", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  await pair(path, fixture, firstAttempt);
  await pair(path, fixture, secondAttempt);
  await assert.rejects(
    readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
    expectedCode("QUIET_RESTART_COMPLETION_NOT_UNIQUE"),
  );
});

void test("restart record discovery validates a corrupt nonmatching record before selection", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  await pair(path, fixture, firstAttempt);
  await record(join(path, `control-on-restart-intent-${secondAttempt}.json`), fixture.intent);
  await record(join(path, `control-on-restart-completed-${secondAttempt}.json`), {
    ...fixture.completed,
    started: { ...fixture.completed.started, pid: fixture.after.pid + 1 },
    unexpected: true,
  });
  await assert.rejects(
    readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
    ZodError,
  );
});

for (const corruption of [
  { field: "intent", code: "QUIET_RESTART_INTENT_RUN_CHANGED" },
  { field: "completed", code: "QUIET_RESTART_COMPLETED_RUN_CHANGED" },
  { field: "profile", code: "QUIET_RESTART_RECORD_PROFILE_CHANGED" },
] as const) {
  void test(`restart record discovery rejects foreign ${corruption.field} scope in an unselected pair`, async () => {
    const path = await directory();
    const fixture = createQuietOnRestartFixture();
    const intent = {
      ...fixture.intent,
      quiescence: { ...fixture.intent.quiescence },
    };
    const completed = {
      ...fixture.completed,
      started: { ...fixture.completed.started, pid: fixture.after.pid + 1 },
    };

    if (corruption.field === "intent") {
      intent.runId = secondAttempt;
    }

    if (corruption.field === "completed") {
      completed.runId = secondAttempt;
    }

    if (corruption.field === "profile") {
      intent.quiescence.profile = "pg18";
    }

    await pair(path, fixture, firstAttempt);
    await record(join(path, `control-on-restart-intent-${secondAttempt}.json`), intent);
    await record(join(path, `control-on-restart-completed-${secondAttempt}.json`), completed);
    await assert.rejects(
      readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
      expectedCode(corruption.code),
    );
  });
}

void test("restart record discovery permits one matching completion among two valid pairs", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  await pair(path, fixture, firstAttempt);
  await record(join(path, `control-on-restart-intent-${secondAttempt}.json`), fixture.intent);
  await record(join(path, `control-on-restart-completed-${secondAttempt}.json`), {
    ...fixture.completed,
    started: { ...fixture.completed.started, pid: fixture.after.pid + 1 },
  });

  const selected = await readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after);

  assert.deepEqual(selected.completed, fixture.completed);
});

void test("restart record discovery bounds the number of restoration owners", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  for (const attempt of attempts) {
    await pair(path, fixture, attempt);
  }

  await assert.rejects(
    readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
    expectedCode("QUIET_RESTART_RECORD_COUNT_BOUND"),
  );
});

void test("restart record discovery accepts its entry bound and rejects the next entry", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  await pair(path, fixture, firstAttempt);

  for (let index = 0; index < quietAuditLimits.maximumObservations - 2; index++) {
    await record(join(path, `unrelated-${index}.json`), {});
  }

  const selected = await readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after);

  assert.deepEqual(selected.completed, fixture.completed);
  await record(join(path, "overflow.json"), {});
  await assert.rejects(
    readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
    expectedCode("QUIET_RESTART_DIRECTORY_BOUND"),
  );
});

void test("restart record discovery rejects malformed attempt names", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();

  await record(join(path, "control-on-restart-completed-invalid.json"), fixture.completed);
  await assert.rejects(
    readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
    expectedCode("QUIET_RESTART_RECORD_ATTEMPT"),
  );
});

void test("restart record discovery refuses a symbolic-link completion", async () => {
  const path = await directory();
  const fixture = createQuietOnRestartFixture();
  const target = join(path, "fixture.json");

  await record(target, fixture.completed);
  await symlink(target, join(path, `control-on-restart-completed-${firstAttempt}.json`));
  await assert.rejects(
    readQuietOnRestartRecords(path, fixture.runId, "control", fixture.after),
    expectedCode("QUIET_RESTART_RECORD_NOT_REGULAR"),
  );
});
