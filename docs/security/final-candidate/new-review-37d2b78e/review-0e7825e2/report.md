# Independent static source review — 0e7825e2

The complete manual static source assessment is finished for `0e7825e220fa8a26c98508bc7b18b7359dd269b6325faa744b060c761ff553f6`, 604 inputs, through the [complete ebb review](../review-ebb9030a/report.md), the [assessed observer correction](../review-6ff62541/report.md) and every additional interval change. No new security vulnerability, unresolved source blocker or gate weakening was established. Production inputs, successful evidence-v2 records, offered counts, schedules, thresholds and strict duration acceptance are unchanged. Final package/role-image binding and executable qualification remain separate and pending; the selected source-1069 receipt was not changed.

## Source reconstruction

The supplied after manifest is `docs/evidence/pro/2026-10-27-rc1-interval-integration/review-delta/source-manifest.json`. Its compact file-map aggregate independently recomputes to the stated hash. The integration-root and review-delta manifest files are byte-identical. Comparing the map with the full frozen ebb snapshot gives exactly 600 unchanged inputs and four modifications: `model.ts`, `observer.ts`, `pure.test.ts` and `run.ts` under `tests/pro/performance/`. There are no additions or removals, and the four paths equal `delta.json`.

All four targeted frozen hashes match their manifest entries:

| Input | SHA-256 |
| --- | --- |
| `model.ts` | `dd6a3aadd69595d734b39169b2106e054b407d528b31e540e16460437fcc527d` |
| `observer.ts` | `f08a8170b328bc221f94b2a53548bafe0cb99b21d3ddbd80abcde46a79d21af6` |
| `pure.test.ts` | `0d940559787f0f9904eacb72352ca8c530957e857dc7a99f2a45da13c212c23c` |
| `run.ts` | `4dbc4e67779b7cf463028182c2e116cf1c6ef2d896f14ae7f7a5ec5589a56370` |

The observer file is byte-identical to its previously assessed 6ff version. Relative to that assessment, model adds only the helper; run imports and calls it instead of its one final timer; pure tests add only its import and two focused cases. The previously reviewed diagnostic projection and failure path are therefore retained exactly. Complete semantic coverage uses this reviewer's earlier baseline and unchanged manifest continuity; neither all 604 source hashes nor an image tree was swept again.

## Monotonic interval boundary

`tests/pro/performance/model.ts:8–19` adds `waitUntil(deadlineAtMs, now, sleep)`. It computes the remaining interval using the supplied clock, waits only while that remainder is positive, requests at least one millisecond, and recomputes the remainder after every awaited wakeup. A fractional early wake cannot by itself finish the interval. An already reached boundary schedules nothing. At the actual call site the clock is `performance.now`, the sleeper is the existing promise timer, and the deadline is the original finite campaign start plus its fixed duration. These are harness-owned values, not a new public/untrusted deadline interface or production task policy.

`run.ts:485–503` calls the helper and continues to record an actual subsequent `performance.now()` reading in `active_window_end` and in `actualActiveSeconds`. No timestamp is clamped, rounded up or replaced by the planned deadline. The subsequent acceptance check still rejects `actualActiveSeconds < plan.durationSeconds` alongside drops, failed attempts and an offered-count mismatch (525–531). It receives no tolerance or enlarged deadline. The producer schedule and number of attempts, sampling task, attempt promises, cleanup/quiescence and final collector inputs are unchanged. This correction affects the harness's final inter-arrival wait; it neither extends business/result deadlines nor starts another query or retry. It also does not establish sustained capacity or a completed long soak.

Both added tests were read. The first injects a wake at 11,999.5 ms for a 12,000 ms boundary, requires waits `[12000, 1]`, and records 12,000.5 ms. The second starts exactly at the boundary and makes any sleep call fail the test. Ordering is controlled by an injected clock/sleeper rather than a real random delay. The parent reported all 15 performance pure tests passed; no test was executed by this reviewer.

The observer's strict fixed-key safe integer/boolean facts, 14 unchanged predicates, source maximum 16, optional worker 0–2, private WeakMap error registration and fresh sanitizer copy remain as assessed in 6ff. The successful v2 format and unchanged 65,536-byte journal-record/1 MiB queue bounds remain in force. L1 stays closed statically in the exact unchanged runtime correction; Q1/Q2 remain closed in the rc1 profile guards; ND1 remains the earlier nonblocking old-adapter case-count wording observation.

## Actual evidence and acceptance limits

The retained failed run is `docs/evidence/pro/2026-10-27T07-16-31.991Z-performance-pg17-smoke/`. Its outcome records exit 1, `passed: false`, and no source drift. Its result and event log contain 72 offered/attempted records, zero drops, 50 full outcomes, 22 cancelled outcomes, 22 intended/fired cancellations, and an actual interval of `11.999527041999999` seconds. The sole reported violation is `smoke-not-soak:OFFERED_DROP_OUTCOME_OR_DURATION_GATE`, propagated as `PERFORMANCE_ACCEPTANCE_FAILED`. The recorded interval is below the unchanged 12-second minimum and explains the duration branch rejecting the run; this review does not reclassify the original failure.

The same run's cleanup receipt records no failures, all three workers fenced and retired, provider fencing confirmed and no unconfirmed capacity release. Its final independent source-absence event records zero backends/transactions. These are retained parent observations, not reviewer-executed native checks or newly verified fencing signatures. The earlier 61-attempt memory/source-ownership smoke also remains failed and unexplained. A different later run not hitting that gate does not establish its cause or remediation. All historical unidentified debt remains authoritative and unchanged.

The exact-source `docs/evidence/pro/2026-10-27-rc1-interval-integration/checks.json` was complete when read: initial/final source both match 0e7825e2, `sourceDrift: false`, and quality, units, qualification contracts, specification and build each record exit 0. This is parent-executed integration evidence. No corrected-source native smoke result, actual rebuilt package/three-image binding, full pipeline/comparison/stress/skew or two-hour PRO soak acceptance is supplied or inferred by this assessment.

Only static file inspection, small manifest/four-file hashes, ordinary comparisons and these new English review outputs were performed. No project script, test, compiler/build, scanner, Docker/PostgreSQL command, browser, network, workload/fault, installation or migration was executed. No maintained input, private runtime credential, ledger/debt, parent evidence or prior report/receipt was edited, and no other agent/chat was contacted. The baseline third-party/base-OS, downstream, executable-qualification and legal exclusions continue to apply.
