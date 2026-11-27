# Control-path CTE optimization handoff

Date: 2026-10-27. Scope: authored implementation and native assertions; native execution is pending parent-owned qualification.

## Change

`PostgresCoordinationStore.begin()` now inserts the durable operation intent and increments the generation operation counter in one parameterized statement. The generation update depends on the inserted operation's `RETURNING` row. An unsuccessful insert cannot advance the counter. Exactly one generation update is required.

`PostgresCoordinationStore.acquired()` now advances the acquiring operation and records its physical resource in one parameterized statement. The resource insert selects only from the updated operation's `RETURNING` rows. The returned `updated_count` must equal one, independently of `recorded_count`: reusing an already recorded physical resource is valid and may insert zero resource rows. The outer aggregate's own row count does not prove an operation was updated.

Both statements use named CTEs and multiline SQL. Existing authority, generation, budget, allocation, credential and idempotency checks remain in place, as do transaction boundaries and committed-outcome publication. The three durable begin/acquired/settle acknowledgements, two-connection control pool, source budgets and deadlines are unchanged. No schema, role, retry or business-call change is introduced.

For the normal PostgreSQL identity path, the static count decreases from 11/11/9 to 10/10/9 SQL calls for begin/acquired/settle, including each command's separate credential check. This removes two SQL round trips per business operation. It is not a measured latency improvement or a confirmed explanation/remediation of the earlier mass-cancellation failures.

## Authored native coverage

The existing guarded `tests/pro/coordination.test.ts` uses its third admitted, active generation before the orphan campaign to assert:

- A duplicate operation ID under a new command ID rejects with the unique-constraint cause, leaves exactly one intent/counter increment, and publishes no outcome for the rejected command.
- Two durable intents precede two actual bounded, read-only source clients. Their identities come from their own PostgreSQL PID/backend-start metadata. An acquired command with a nonexistent operation ID and the second client's real identity registers no resource and no committed outcome.
- After the first operation settles, another intent can reuse that same idle physical client. Exactly one operation becomes running while exactly one corresponding resource row remains.
- The second genuine intent subsequently acquires its own real backend. All three intents settle, with exactly three counter increments and two resource rows. Both clients close before the original retirement campaign; the existing independent settlement probe checks recorded resources at retirement.

These connections carry the admitted generation's application name and fit inside its existing 13-unit physical reservation. Their only SQL is a completed metadata read; no business query, cancellation fault or synthetic backend is introduced. Outstanding clients are also attempted in `finally`; a failed test does not clear persistent intents or reservations. Authority renewal occurs explicitly between the added metadata sections without changing lease configuration.

## Verification and next owner

Only file-scoped pinned Prettier and ESLint are permitted in this delegated slice. No tests, typecheck, build, full quality pipeline, database operation, Docker operation, migration, benchmark or soak was run by this contributor.

Executed successfully:

- `node node_modules/prettier/bin/prettier.cjs src/execution/infrastructure/coordination/postgres-store.ts tests/pro/coordination.test.ts docs/operations/control-path-cte-handoff.md --write`
- `node node_modules/eslint/bin/eslint.js src/execution/infrastructure/coordination/postgres-store.ts tests/pro/coordination.test.ts --max-warnings 0` (exit 0, no warnings).

The first scoped lint pass caught an unsafe throw in `finally` and an unchecked rejected-promise reason. The test now collects the source-close failures as `unknown` and reports them outside `finally`, retaining the primary assertion failure as the aggregate cause. No rule was disabled.

The parent must review the diff, complete required quality/type/build checks, execute the guarded native coordination suite and applicable regression/fault suites serially, and bind any new candidate/security evidence to the final source. Preserve all previous failed runs. Passing authored assertions or a successful rerun must not be described as proof of the original failure's root cause.

Changed implementation/test files: `src/execution/infrastructure/coordination/postgres-store.ts` and `tests/pro/coordination.test.ts`. This handoff is the only added documentation file. Ownership returns to the parent at handoff.
