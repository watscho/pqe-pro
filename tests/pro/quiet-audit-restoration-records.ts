import assert from "node:assert/strict";
import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { quietAuditLimits, type QuietAuditContainerState } from "./quiet-audit-contracts.ts";
import {
  quietOnRestartCompletedSchema,
  quietOnRestartIntentSchema,
  type QuietOnRestartCompleted,
  type QuietOnRestartIntent,
} from "./quiet-audit-restoration-evidence.ts";
import { readQuietPrivateJson } from "./quiet-audit-state.ts";

const attemptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const maximumRestartRecords = 2;

export async function readQuietOnRestartRecords(
  directory: string,
  runId: string,
  profile: "control" | "pg18",
  after: QuietAuditContainerState,
): Promise<Readonly<{ intent: QuietOnRestartIntent; completed: QuietOnRestartCompleted }>> {
  const prefix = `${profile}-on-restart-completed-`;
  const attempts: string[] = [];
  let entries = 0;

  for await (const entry of await opendir(directory)) {
    entries++;
    assert.ok(entries <= quietAuditLimits.maximumObservations, "QUIET_RESTART_DIRECTORY_BOUND");

    if (!entry.name.startsWith(prefix)) {
      continue;
    }

    assert.equal(entry.isFile(), true, "QUIET_RESTART_RECORD_NOT_REGULAR");
    assert.equal(entry.name.endsWith(".json"), true, "QUIET_RESTART_RECORD_NAME");

    const attempt = entry.name.slice(prefix.length, -".json".length);
    assert.match(attempt, attemptPattern, "QUIET_RESTART_RECORD_ATTEMPT");
    attempts.push(attempt);
    assert.ok(attempts.length <= maximumRestartRecords, "QUIET_RESTART_RECORD_COUNT_BOUND");
  }

  const records = [];

  for (const attempt of attempts) {
    const intent = quietOnRestartIntentSchema.parse(
      await readQuietPrivateJson(join(directory, `${profile}-on-restart-intent-${attempt}.json`)),
    );
    const completed = quietOnRestartCompletedSchema.parse(
      await readQuietPrivateJson(
        join(directory, `${profile}-on-restart-completed-${attempt}.json`),
      ),
    );

    assert.equal(intent.runId, runId, "QUIET_RESTART_INTENT_RUN_CHANGED");
    assert.equal(completed.runId, runId, "QUIET_RESTART_COMPLETED_RUN_CHANGED");
    assert.equal(intent.quiescence.profile, profile, "QUIET_RESTART_RECORD_PROFILE_CHANGED");

    records.push({ intent, completed });
  }

  const matching = records.filter(
    ({ completed }) =>
      completed.started.startedAt === after.startedAt && completed.started.pid === after.pid,
  );
  assert.equal(matching.length, 1, "QUIET_RESTART_COMPLETION_NOT_UNIQUE");

  const selected = matching[0];
  assert.ok(selected, "QUIET_RESTART_COMPLETION_MISSING");

  return selected;
}
