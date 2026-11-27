# Preliminary independent static control-path CTE review

Date: 27 October 2026, Asia/Tbilisi. Baseline: independently assessed immutable source `1069c20f7ca168fcd9b947b9cabaaf600440b3610f1a86a336e9408d14717e1b`. Provisional next source: `20becb0e649efc5b4e72179602d6d65e2a61ed139bf5a5ca372dae5e7057f728`, 598 declared inputs.

No reportable security issue was established in the supplied two-file frozen delta. This is preliminary static review only. No complete new snapshot/package/image binding or passing native result is asserted, and the selected source-1069 receipt is unchanged.

## Inspected input and method

The complete diffs against source 1069 were read from `docs/evidence/pro/2026-10-27-control-path-cte/review-delta/`, together with the parent report and relevant unchanged transaction, schema, identity-client and cleanup context. The next manifest declares exactly two modifications, no addition and no removal. Both supplied frozen delta files were hashed and match their next-manifest entries:

| File | Frozen SHA-256 |
| --- | --- |
| `src/execution/infrastructure/coordination/postgres-store.ts` | `ba15ab64b2ae60534173b59a75b561dafc1d0a6d8aad0fce4f7749f9bd82f8f4` |
| `tests/pro/coordination.test.ts` | `e4ec4a63280ff98f3eb3c5620b52d182174b83c5decd4170ec999bfc17cdf0b0` |

No whole-source or image checksum sweep was performed. The supplied source digest is provisional and was not turned into a new candidate receipt. Ordinary source/diff/search/JSON/SHA-256 reads were used; no tests, scripts, compiler, scanner, native/database/Docker/browser/network operation, fault, migration or dependency installation was executed.

## Production CTE assessment

At `postgres-store.ts:514`, the intent insertion returns its generation directly into the counter update. The new guard requires the outer update to affect exactly one row. The existing generation row lock, boot/state checks, global operation storage limit and per-source unsettled-intent limit remain before this statement. The existing operation primary key and generation foreign key apply to the insertion. A uniqueness/constraint error or a non-one counter result throws inside the same command transaction, before outcome publication and commit. The former separate insert and counter update are now one dependent statement; neither a detached counter increment nor a successful receipt for a failed insert is introduced.

At `postgres-store.ts:571`, the acquisition update retains the exact generation/operation/source/acquiring predicate and returns the generation into resource insertion. The resource insertion selects only from that returned row set, so a zero-operation update produces no resource insert. The outer SELECT always has an aggregate row; the application correctly checks `updated_count === 1`, not outer rowCount. A recorded-resource conflict may produce `recorded_count === 0` while the intended operation advances, preserving supported reuse of an already recorded physical identity. One updated row can supply at most one resource row; the resource primary key/hash deduplication and existing identity size/generation/allocation checks are unchanged.

Both CTE dependencies use returned data rather than attempting to observe another modifying substatement by rereading its target table. They modify the same tables/fields as the former statements with parameterized values and no interpolated business input. No grant, schema, pool, role, business retry, source fan-out or deadline change appears in the complete delta.

The unchanged `#generation` path still locks the generation for update and its allocation budgets in the existing mode. The unchanged `#command` path still checks authority epoch/lease, handles command-hash idempotency, applies the mutation, publishes its scoped outcome and commits in one transaction. The unchanged transaction wrapper rolls back on rejection; uncertain commit/rollback fences readiness and the pool and destroys uncertain clients. Begin/acquired/settle remain three distinct durable acknowledgements. Removing two ordinary-path SQL calls is supported by the diff; an absolute 31-to-29 call count is a source-level accounting claim, not measured latency or proof that the prior qualification failure is fixed.

## Authored native assertions and ownership

The new test uses a genuine active admitted generation with boot binding. A duplicate intent uses a new command ID, checks the real uniqueness error, proves unchanged counter/operation/resource counts after rollback and verifies no committed outcome. This exercises failed insertion rather than merely replaying an existing idempotency result.

Two durable intents precede two actual guarded PG17 read-only source connections. Bounded clients use the fixed profile connection configuration, pinned adapter, connection/query/statement bounds and a generation application name. Actual backend PID/start values are read from each own session; the distinct PIDs are asserted. The missing-operation acquisition uses the second real identity, expects rejection, and checks both absence of a command outcome and absence of its resource hash.

After A's metadata work is settled, C is begun and acquires the same still-owned idle backend identity. The test checks one running operation and one matching resource row, then validly acquires B, settles B/C, verifies exactly three new intents and two resource rows, and closes both source clients before the existing orphan/fencing campaign. This is a metadata atomicity/resource-reuse assertion using genuine backend identities, not a fabricated fixture or a claim to qualify the entire source adapter/RLS matrix.

Failed setup leaves owned source clients in a Set for cleanup. Source closures are collected with all-settled results; trusted fence errors are retained instead of discarded; control stores, probe and admin closure are attempted and their rejections retained. The original failure is collected with cleanup errors in the final AggregateError. These close attempts do not independently prove remote absence or retire uncertain generation reservations; the unchanged trusted settlement/retirement paths remain authoritative. No journal/debt reset or acknowledgement-only release was added.

## Disposition and remaining work

No in-scope vulnerability was established in the observed CTE/test delta. The authored negative and reuse assertions are meaningful, but were not executed by this reviewer. PostgreSQL runtime behavior, native fault ordering, readiness, latency improvement and full qualification remain parent-owned and unproven here. All previous failed campaigns remain failed with unconfirmed original causes; no runtime-fix or RC claim follows from this review.

A complete exact next snapshot, any further source/test changes and actual new package/role image bindings are required before considering a replacement complete-candidate receipt. The prior source-1069 selected receipt remains bound only to source 1069, with its existing evidence unchanged. Only these new review outputs were written; maintained inputs, runtime configuration, credentials, ledgers/debt, parent evidence and prior receipts were not modified.
