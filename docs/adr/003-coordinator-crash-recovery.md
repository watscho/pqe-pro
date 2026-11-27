# ADR 003: local coordinator recovery after SIGKILL

Date: 26 October 2026. Status: accepted for the sixth local stage. Extends ADR 002 without changing the query wire protocol or the generation journal schema.

## Problem

The original directory owner survived coordinator SIGKILL and safely blocked every replacement. Removing that directory based on a timer would let a slow or disconnected writer resume. A PostgreSQL session advisory lock alone also does not fence local file writes: the database can release the session while the Node process still owns pending filesystem operations. Recovery must preserve the existing journal and all six-unit generation reservations.

## Decision

Require an explicit trusted recoverStaleOwner option. Normal startup still rejects a stale owner. Use the same canonical cluster-bound journal, validate the guarded PostgreSQL 17 database/role, then acquire its session advisory lock without waiting or retrying. Two simultaneous candidates may consume at most two connections from the existing eight-connection operations reserve in this local profile; no server/pool budget is increased.

Before inspecting or mutating canonical owner/journal state, publish an immutable writer intent containing PID, random token, fleet ID, cluster ID and creation timestamp. Write and fsync a private temporary file, hard-link it under its unique token without overwrite, and fsync the writers directory. An incomplete temporary file grants no authority. Each candidate publishes its own intent before scanning the others. Any other process that is live or whose identity cannot be checked blocks takeover. There is no lease expiry, heartbeat timeout or age-based deletion.

The PostgreSQL mutex serializes healthy candidates. If it is lost between filesystem operations, the immutable live-process intent still prevents another process from becoming a writer. If two candidates overlap after session loss, each publishes before scanning; they cannot both miss the other's published intent and continue. A rejected candidate removes only its own intent after its work is finished. A dead PID is checked using ESRCH; PID reuse or permission uncertainty is conservative and blocks recovery. This relies on one host and trusted local metadata, not a cross-host PID model.

Read the complete owner record and journal before replacing anything. Reject corrupt, foreign, symlinked/oversized or missing required metadata. A prior owner/intent forbids fresh initialization when the journal is missing, even with initialize=true. All existing reservations and diagnostic localDebt values are loaded unchanged. Replace a confirmed dead owner with a version-2 private owner file through fsync/atomic rename/directory fsync; use a new token. A complete legacy directory owner can migrate only after its recorded PID is proven absent, with the old record retained under a unique legacy path. Ambiguous legacy directories remain fail-closed.

Revalidate the same backend's advisory-lock ownership and the current intent/owner identity before every serialized mutation and immediately around durable journal publication. A lost session permanently closes that coordinator's admission. It does not reconnect silently. Close rejects new mutations and waits for accepted queued filesystem work before releasing the owner/intent. Cached diagnostics never grant admission.

## Journal and debt invariants

Keep journal version 1 and all generation UUIDs/revisions/reservations. A crash before atomic journal rename leaves the previous journal authoritative; the unacknowledged temporary file is not replayed. A crash after rename/fsync but before the IPC reply leaves the conservative new reservation authoritative even though the caller did not receive acknowledgement. Any uncertain persistence exception permanently fences the cached writer: the durable revision may already include an unacknowledged reservation. A trusted post-rename checkpoint error exercises this branch without simulating actual disk damage.

A never-claimed reservation can only be explicitly abandoned after database absence; it is not cleared during startup.

Owner replacement never retires workers or reduces generation capacity. Running, draining and orphan generations together still reserve at most 18 business units. The conservative PostgreSQL allocation remains 48 against max_connections 64. A source cancellation debt of one still retains the whole six-unit generation through coordinator/worker SIGKILL. Only explicit confirmed process exit and positive database absence release that generation; a new owner token is not settlement proof.

## Executed scope

The [English report](../evidence/coordinator-recovery/report.md) records live-owner rejection, two recovery contenders, admitted and pre-publication session-loss fences, SIGKILL before/after journal rename, owner publication before readiness, missing/corrupt metadata refusal, legacy migration and real cancellation debt across repeated coordinator/worker death. Controlled barriers are trusted test-only infrastructure callbacks over owned IPC; there is no public fault/recovery endpoint. Missing/corrupt metadata fixtures are restored only from exact owned backups after verifying the unexpected state; no reservation ledger is reset.

All faults target owned coordinator/application processes or an identity-verified backend in the guarded test database. A separate watchdog attempts guarded SIGCONT for the stopped business backend on a 15-second deadline or parent disconnect. The database stays running and no schema/privilege change is required.

## Limits

This is local process-crash recovery with trusted filesystem/process identities and an explicit operator/composition request. It does not establish distributed consensus, host reboot/PID namespace identity, power-loss durability, database failover, adversarial metadata tampering, rolling surge, a production global allocator or per-operation durable debt storage. The destructive hard HTTP cutoff and the previous soak remain separately scoped. Missing/invalid authority is never inferred safe from elapsed time.

## Primary references

- [PostgreSQL 17 advisory-lock semantics](https://www.postgresql.org/docs/17/explicit-locking.html#ADVISORY-LOCKS) and [pg_locks](https://www.postgresql.org/docs/17/view-pg-locks.html).
- [Node.js 24.13 filesystem operations](https://nodejs.org/download/release/v24.13.0/docs/api/fs.html) and [process signals](https://nodejs.org/download/release/v24.13.0/docs/api/process.html).
