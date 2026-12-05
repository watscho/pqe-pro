---
name: releasing-retained-lock
description: Use when a PQE run left a lock file under .runtime (resilience.lock, qualification.lock, quiet-audit.operator.lock, control-v6-native.operator.lock, control-operation-v6-bootstrap.operator.lock) and the next stage refuses to start.
---

# Releasing a retained lock

Tooling keeps a lock after a failure on purpose: it could not prove that cleanup finished. Removing the lock asserts that it did. No script implements the release; it is a recorded custody step. Reference: the locks table in [stands.md](../../../docs/qualification/stands.md).

## Needs the human

An answer naming the exact lock files. Standing words such as "repair and continue" cover a release only if the human said so for this plan. This is the only exception to the AGENTS.md rule against removing a lock file; never remove one without the steps below.

## Steps

1. **Collect facts, read-only.** For each file: `stat` (device, inode, size, mtime, mode, owner, link count), its SHA-256, and the `pid`, `runId` and `target` it records. Find the run's evidence directory and its failure record.
2. **Prove the actor is gone.** The recorded pid is absent or belongs to another command, and no child of the run (browser, nginx, watchdog) is alive.
3. **Prove the stand is quiet,** for a run that touched databases: on each server of the set, no client session besides your observer and no open transaction; protected rows, allocations, generation and operation counts and the installation seal unchanged. If a quiet-audit session was involved, prove the original settings were restored.
4. **Write a proposal** in the run's records directory: files, hashes, facts, planned action. Ask the human, naming the files.
5. **After the answer:** archive the exact bytes and metadata; check that the identity is unchanged (compare device, inode, size, mtime, mode, owner, link count and bytes, not change-time); remove only the named files; write an outcome record stating that no debt, journal or reservation changed.
6. **Record** the decision in [decisions.md](../../../docs/qualification/decisions.md).

If any proof fails, stop and report. A lock whose actor may still be alive is never released.
