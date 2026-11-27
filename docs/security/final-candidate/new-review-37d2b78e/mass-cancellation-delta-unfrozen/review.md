# Preliminary static mass-cancellation observation review

Date: 27 October 2026, Asia/Tbilisi. Baseline: immutable source `78daa51f93a9b683cf7ba0380da9c155d35a5eb965f213521bce45eb5b1e51d5`. Observed changed test: `tests/pro/mass-cancellation.test.ts`, SHA-256 `67ed3e4a13d451825da67399342b4aeb66b2f70abd6878f7c0a8e493e191e086`. Its hashes matched before and after reading the complete diff. The five startup-diagnostic files still match the separately reviewed identities in `../startup-delta-unfrozen/assessment.json`.

No reportable security vulnerability was established in this additional test-only delta. This is preliminary static coverage, not a new complete-candidate receipt. No new immutable source/package/image binding has been supplied. The historical source-78 selected receipt remains unchanged, SHA-256 `5e6ff47da7cdb195c3d9f04e608634d8990cfd92ffbdb9d21e53d45ffbb4ccfd`.

## Inspection and disposition

The diagnostics-channel subscriber at lines 71–95 accepts only Node ClientRequest/IncomingMessage instances and records at most 16 non-200 responses whose Host matches one of at most three captured worker origins. Host is read for filtering, not retained. Retained routes are exactly `/v1/query/json`, `/metrics`, `/health/ready` or the fixed string `other`; query strings, arbitrary paths, headers, authorization values and response bodies are not copied. Other fields are owned generation UUID, test-owned phase/wave and the numeric response status. The synchronous callback performs no additional I/O, requests or workload mutation. Subscription is scoped to the test process and removed at line 335 in the existing finally path before observer/fixture closure.

Worker startup remains sequential. Warmup now awaits all six original bounded requests using Promise.allSettled, retaining only fulfilled/rejected disposition strings. Every fulfilled snapshot must still validate and complete as full; any rejected Error is rethrown and a non-Error reason becomes a fixed error. There is no retry, swallowed rejection or reduced assertion. Waiting for all warmup owners also prevents a fail-fast validation exit from leaving sibling warmups unobserved.

The existing cancellation, exact backend identity, six-statement saturation, settlement deadlines, resource/debt assertions, resumed root check and trusted cleanup remain intact. Phase/wave assignments annotate those operations without changing their ordering or business budgets.

The finally path first aborts clients, attempts rollback of the test-owned lock and awaits the existing all-settled pending group. When a failure is already known, it then reads at most one metrics snapshot per successfully launched worker, with a one-second call deadline and the existing 65,536-byte bounded HTTPS response limit. Runtime schemas project numeric process/resource fields and sanitized telemetry arrays capped at 32/32/128; unknown response fields are discarded. No domain result, source body, SQL parameter or credential is persisted. A failed metrics read becomes a fixed unavailable flag. These snapshots observe remaining state; they neither settle debt nor authorize release, and they precede the unchanged trusted fixture close.

Observer and fixture closure are still each attempted and their errors retained. Publication uses a fixed profile-derived path in the trusted evidence directory, `wx` and mode `0600`. Publication errors are appended to the original failure list; the final AggregateError preserves earlier failures. Cleanup-only errors discovered after the snapshot phase can produce an empty snapshot list; this does not claim that every late failure has a pre-close metrics witness. The diagnostic failure flag and final test rejection remain distinct from native acceptance.

No production source, public contract or fault/recovery interface is changed by this file. The diagnostics channel's emitted-event behavior and timing were not independently exercised. A subscriber does not itself prove that every HTTP failure was observed; native evidence remains necessary for that claim.

## Remaining work and method

Compare the next immutable snapshot with source 78 and the six observed changed-file identities, review any additional changes, then bind the actual new package and role images before replacing a selected security receipt. Parent-owned startup diagnosis, native qualification and performance/soak acceptance remain open and separate.

Only ordinary source reads, diff/search and SHA-256/JSON file checks were performed. No tests, project scripts, compiler, scanner, Docker, PostgreSQL, browser, network, fault, migration or installation was run. Only these new review files were written; maintained inputs, runtime configuration, ledgers/debt, prior reports and the selected receipt were left unchanged.
