# Independent exact rc12 successor review (v7)

Verdict: **no unresolved concrete blocker. The retained binding is exact and narrow, and the two guard corrections are what I specified in RC12V5-1 and RC12V5-3. I can attest this candidate on the basis stated under "Coverage basis and decision", and only on that basis. No receipt is included in this reply.**

The freeze is byte-exact. The new retained entry equals the pair recorded in the retained image manifest and cannot make the history validator accept a foreign receipt, another image for that artifact, or a current worker that claims the artifact with another image. The conformance guard keeps every detection it had except the one that produced false failures, and no reader used the removed field. The lock is now read without the change time; the proof files keep it. The stage 37 failure does not come from this delta and does not block the receipts.

Two points carry the most weight:
- **Stage 37 failed once in two attempts on exactly these bytes.** The test is bound to a 900 ms deadline it does not measure. The evidence fits a timing miss on a busy host, but it cannot exclude a rare defect in unchanged code, and the human should know this before the one start is spent (RC12V7-1, P2).
- **The corrected stage 30 guard has not run in stage 30.** The scoped runs covered stages 31 to 59. Stage 30 last ran on the v5 bytes (RC12V7-2, P3).

Reviewer: Claude (model `claude-fable-5-2`), the same reviewer as v3, v4 and v5, resumed. Date: 28 November 2026. Work performed: file reads, SHA-256 hashing, diffing, and JSON and text parsing. I executed no project script or module, test, package script, build, Docker, SQL, browser, process or host probe, or network request, and delegated nothing. I changed no file. The authority for this review I have only from the root's records: `binding.json` quotes a five-step plan and the answer "Да, выполняй", and step 5 names one review by the same reviewer.

## Inputs

| Input | SHA-256 |
| --- | --- |
| `request.md` | `d03883d7165a450517c7bc342fd3a0e11e7a3b134019a785a38717628554024b` |
| `binding.json` | `dd10ad3e2e344d8a5e0546945c7fe1c88b68bb680cb9146f14bb6a7f562efb40` |
| `source-manifest.json` | `194889b6eb8586c75f9466cf25757d4b00b7e77eacfd42678cba0115d12ef826` |
| `candidate-delta.patch` | `36d1447edd21111394a0158e6b970bdde1bc7578b060151c4cc2a22b7080ac02` |
| `root-static-checks.log` | `e766fd0de7b82b16e10ced0ff197be799db819458391c7d0d4133b362b12f7e2` |
| `root-contract-tests.log` | `8ec32d53301cc48837555fa50632a620dea90591e3b4ecf41be25244d060780a` |
| Failed run `outcome.json` | `9839c64e819b70d84a871b9c5f838c69d82a24356c1625ede2e63fa87a9fa5c1` |
| `stage-31-analysis.md` | `a80f56f492548595172310f07dfada01fa83dd2cda4aa59400718ccd5c491c34` |
| Retained manifest `6ed32441…/manifest.json` | `3a1459bb3a4dad020f455b56621ceff79c758ea0dc620f1507e4adda996c8dd9` |
| Stage 37 failed attempt `test.log` | `70acd0cf6d95c07e53cecbcb75fcd9132f148db851c795e56d85ba3236c95042` |
| Stage 37 rerun `test.log` | `7dc2950f4d7f36f005d5d067fec7369a87002ade0c196fcf2de5464df94ffb9f` |

My stored v5 report (`b52cf182…`) and both v5 receipts (`463dbfef…`, `4605e6e0…`) are unchanged.

## Exactness

All checks passed.

| Check | Result |
| --- | --- |
| v7 snapshot against its manifest | 865 regular files, each hash equal; no extra, missing, symlinked or special member; every key in the scope of `sourceManifest()` |
| v7 aggregate | `51a23f1e239f7aeb238b5d96a22cc136161ef8be5d4f7cedb26b02cac2da9bf5`, recomputed. The keys shared with v5 keep their order; the new key sits between `provider-worker-endpoint.test.mjs` and `reference-browser.test.mjs` |
| v2, v5 and v6 snapshots | Re-hashed against their manifests; aggregates `e1256d7a…`, `b1ccd28a…` and `c32916bc…` recomputed |
| Delta against v5 | 9 changed, 1 added, none removed, 855 identical (byte-compared); equal to `binding.json` and the request |
| `candidate-delta.patch` | 10 file sections, 128 added and 15 removed lines; reconstructs all ten v7 files from v5 byte-exactly |
| Delta against v2 | 2 added, 27 changed, 0 removed, 836 identical |
| `src/` | 171 members, all identical to v2 and v5 |
| The three v6 files | `tests/pro/quiet-audit-conformance-worker.ts`, `scripts/qualification/reference-browser.ts` and `tests/qualification/quiet-conformance-guard.test.mjs` are byte-identical in v6 and v7. v6 and v7 differ in seven files: the three documents, `plan.mjs`, the contracts test, the history module and its test |
| `dist/` and package | The 272 live `dist/` files equal the package's compiled hashes |
| `binding.json` references | All 51 path/hash pairs verified |
| Artifact fields | Package, image manifest, image IDs, roles, base, attribution, inventory, artifact copies, browser and plan stages equal the v5 binding |
| Pipeline rebuild | The package archive of the failed run hashes to `145ac078…`; its image manifest (`b67476c9…`) lists the three bound image IDs and that package hash |
| Scoped runs | 27 run directories from 12:31Z to 12:49Z. In each, all 415 run inputs outside `dist/` equal the v7 manifest and no source drift is recorded. 26 passed; one failed (the first stage 37 attempt) |
| Receipt directory | Holds no receipt; `docs/release/final-gates.json` does not exist |
| Live working tree | Equals the v7 manifest; no additional in-scope file (checked at the start and at the end of this review) |

Notes:
- `root-static-checks.log` is byte-identical to the v6 log and carries no hash or time. Neither root log carries an exit line. The contract log shows 1,054 passed and none failed or skipped, including the seven new tests and the new binding test.
- Stages 52 to 54 are package scripts without a run manifest. For them I have only the runner's summary lines.

## The retained binding

**The pair.** `source/tests/pro/control-v6-shared-history.ts:236-240` adds artifact `6a48027c…` with image `sha256:85463325…`. The retained manifest records exactly that pair for its worker image, with an equal independent rebuild, `executed` and `passed` true, for package `04556055…`. The list now has 45 entries with 45 distinct artifacts and 45 distinct images.

**What the entry can change.** Read: the validator (lines 377-593), its only caller (`control-v6-native-fixture.ts:219, 382`) and the verifier (`src/execution/infrastructure/coordination/runtime-receipt.ts:20-68`).

- **A foreign receipt.** Still rejected. The verifier checks an Ed25519 signature under the public key the caller supplies. The list does not touch the key.
- **Another image for that artifact.** Still rejected. The verifier is given one image per artifact and requires the signed image to equal it (verifier line 62). The entry moves the single accepted image for this artifact from the reference Node image to `85463325…`; it does not add a second one.
- **A current worker that claims this artifact.** A generation the stage itself owns ignores the list and still needs the reference Node image (lines 469-471). A qualified current worker with this artifact must carry the retained image, or the run fails (lines 473-476). The current generation is excluded from the scan, and any row that is not `retired` fails the row schema (line 25).

The entry therefore widens acceptance by exactly one case: a retired generation the stage does not own, with this artifact, whose receipt is signed by the stand's fencer key and names this image.

**Does the analysis support the cause?** Yes, as far as files can show.
- The stage log shows `CONTROL_V6_HISTORY_FENCE_INVALID` from the validator, and the code falls back to the reference Node image when no binding exists.
- The analysis table sums to the 133 generations it states.
- Stage 31 then passed on the v7 bytes: both parent cases, 22 of 22 tests. That run checks every signature and requires every generation to validate (lines 588-590).

**What it leaves unproven.**
- The database contents are the root's record of two read-only sessions. I cannot check them.
- The analysis could not verify the 49 signatures. The scoped stage 31 pass is the only evidence for them, and it is the root's execution evidence.
- Nothing shows independently which runs created the 49 generations. The validator does not need that.

## The conformance guard and the lock read

**Conformance guard** (`source/tests/pro/quiet-audit-conformance-worker.ts`). `ctimeMs` is gone from `identitySchema` (lines 52-60) and from the identity returned at lines 173-181. The comparison across each read still covers eight fields including `ctimeMs` (156-167).

- **What the retained identity still detects.** Replacement (inode, device), rewriting and truncation (hash, size, mtime), a change of permissions (mode, plus the 0600 requirement at capture), of owner or group (uid, gid), and a hard link (the link-count requirement at capture). What it gives up is what the browser guard gave up in v5: events that leave those fields and the bytes as they were. My v5 judgement applies unchanged.
- **Readers of `ctimeMs`.** None. The guard's consumers are the conformance test, the worker itself and the new contract test. The archive check already compared seven fields (`quiet-audit-conformance.test.ts:326-332`). No conformance case expects a change-time-only difference.
- **Strict schema against other producers.** Every guard record is produced by `captureQuietConformanceGuard`. The fixture file and the barrier message embed the same schema (lines 68-87), and the test process and its workers load the same file. Each run uses a fresh directory, so no record from an older source is read. No frozen producer still writes the field.

**Lock read** (`source/scripts/qualification/reference-browser.ts`). `boundedFile()` takes the comparison as a third parameter with `sameFile` as default (line 102) and applies it at line 124. The two reads of the lock pass `sameGuardFile` (192, 207). The proof files use the default and keep the change-time comparison (245). The comment (81-86) no longer names a cause.

Stage-level exercise on the v7 bytes: the corrected lock read ran in stages 38, 42, 51 and 55 of the scoped runs. The corrected conformance guard did not run in its stage; see RC12V7-2.

## The tests

- **New binding test** (`tests/qualification/control-v6-shared-history.test.mjs:430-446`). The fixture signs real Ed25519 receipts. The first assertion requires a retired generation with this artifact and image to validate, which fails without the entry; that is the symptom of stage 31. It then requires rejection of a qualified worker with another image and of a receipt naming another image. It is not vacuous. Two limits are in RC12V7-4.
- **New guard tests** (`tests/qualification/quiet-conformance-guard.test.mjs`, 99 lines, read completely). The first test moves the change time with two `chmod` calls, asserts that it moved and that mtime did not, and then requires the retained identity to hold. It also pins the seven identity keys and the schema's refusal of an extra `ctimeMs`. It fails on the v5 worker by construction. The six others require detection of rewritten bytes, truncation, replacement by an equal file, a moved mtime, wider permissions and a hard link, each by its error code.
- **Vacuous pass or false failure.** I see no vacuous path: each test asserts its precondition or a specific code. On a file system with timestamps coarser than 20 ms the first test would fail on its precondition, loudly. On the reference host that does not apply.
- **Selection.** Stage 4 lists `tests/qualification/*.test.mjs` from the directory, so the new file is run. No unit test under `tests/*.test.ts` imports a changed module.

## Stage 37

Read completely: `tests/pro/optional-admission-native.test.ts`.

**What the test does.** It sends six requests whose delivery operations a qualification-only barrier holds inside the provider (`tests/pro/provider-worker.ts:144-147`). It waits up to 800 ms to see six markers (lines 66-78), sends a seventh request (81), reads metrics (82) and only then releases the barrier (83). Each accepted request must then complete `full` (114).

**The deadline.** The delivery group has 900 ms (`src/catalog/application/registered-query.ts:167`), and the provider ends an operation at the earlier of 1,000 ms and the request's expiry (`src/reference-provider/application/provider.ts:115-119`). An operation held past that ends without a result, and `partial` is then the specified outcome. The test's own wait of up to 800 ms, plus one more request and a metrics read, can exceed 900 ms. The test neither measures nor asserts the length of its hold.

**What the failed attempt shows.**
- Every assertion before line 114 passed: six operations reached the barrier, the seventh was refused with 18 skipped as overloaded, and the metrics showed six business requests and six active deliveries with none queued and no debt. All six accepted deliveries had therefore been dispatched and were held. The `partial` arose after dispatch.
- The test took 3,201 ms against 2,200, 2,298 and 2,249 ms in its three passes. About 950 ms more is what requests ending at their deadline, not at the release, would add. That is an inference.
- Cleanup was complete: every worker retired with a trusted fence, the provider fence confirmed, no failure entry, no capacity released unconfirmed.
- The rerun context records a load average above 3 and several foreground applications.

**What it does not show.**
- How many of the six were `partial`: the loop stops at the first.
- Why the cells were not ready: the assertion compares only the status.
- How long the hold lasted, and which step was slow. No observer was attached to the failed attempt.
- A rate. The test has four retained executions in all: three passes and this failure.

**Assessment.** None of the ten changed files is on this test's path, and `src/` and the images are byte-identical to what passed on 12 November and on the rerun. The failure cannot come from this delta. The evidence points to the timing of a deadline-bound test. It cannot exclude a rare defect in unchanged code. It does not block the receipts.

## Findings

Scale: P1 blocks the receipts. P2 does not, but needs a decision or a check before the run. P3 is a note.

### RC12V7-1 — P2 — stage 37 can fail on a correct product, and has failed once on these bytes

`source/tests/pro/optional-admission-native.test.ts:65-83, 114`, with the budgets cited above. If it fails in the complete run, the run stops about an hour in and the one authorized start is spent.

Required action: none for the receipts and no source change in this candidate. Before the start: tell the human that this stage failed once in two attempts on the frozen bytes. Recommended, and for the root and the human to decide whether it lies inside the approved plan: a few scoped runs of stage 37 under the measurement host condition with the observer attached, about half a minute each. Passes there support the timing explanation for the conditions the run will have. A failure there would speak against it and should be diagnosed before the start.

A further failure must not be classed in advance as false. A `partial` for an accepted request can also be a real defect, and this test cannot tell the two apart. At a later source change the test should record its hold time and the per-request summaries, and fail distinctly when its own hold exceeded the budget.

### RC12V7-2 — P3 — the corrected conformance guard has not run in stage 30

The scoped runs covered stages 31 to 59. The only run of `quiet-audit-conformance` on 28 November used the v5 bytes; it passed. Stage 30 is the one stage the conformance correction changes, and it started 44 minutes into the last run.

By reading, I expect no failure: the change removes one field from one producer and its schema, every consumer compares the identity as a whole or by the seven remaining fields, and the seven contract tests exercise the same functions.

Required action: none. Optional check: one scoped run of stage 30 before the start. It is outside the plan's stated range of 31 to 59 and would need the human's word.

### RC12V7-3 — P3 — a change time is still compared across each read of a conformance guard file

`quiet-audit-conformance-worker.ts:156-167`, as I specified in RC12V5-1. Each capture is a window of the order of a millisecond, and the stage captures many times. A shift inside one fails with `QUIET_CONFORMANCE_GUARD_CHANGED_DURING_READ`. The exposure falls from seconds or minutes to milliseconds; it is not zero.

Required action: none.

### RC12V7-4 — P3 — limits of the binding test

- The two rejections at lines 439-445 use `assert.rejects` without an error code, as the other entries of that list do. An unrelated error would satisfy them.
- The pair joined the first per-binding list only. The second list (from line 1056), which also tests a foreign owner and a foreign artifact for each binding, does not have it. The validator's logic is the same for every entry, so I see no gap in behaviour, only in the test.

Required action: none.

### RC12V7-5 — P3 — the documents and the stated authority

- **Stage 37 is not mentioned.** `docs/implementation-status.md` and `docs/PRO-Acceptance-Matrix.md` say that stages 31 to 59 "are exercised with their scoped runners on the corrected bytes". They omit that stage 37 failed on its first attempt. The failure is preserved and bound in `binding.json` and recorded in the workplan.
- **Plan step 3 is wider than its wording.** The human approved "the prepared stage 30 correction (v6 draft)". The v6 draft also changes how the browser guard reads the lock, which is not a stage 30 change. `AGENTS.md` describes both changes and names the authority as the stage 30 correction. The lock-read change is the one I recommended in RC12V5-3; the human should be told that it rode along.
- **The rest is stated correctly.** The paragraphs say that the message written while away covered the start and no further review, that v6 was never reviewed, that the cause of the change-time shift is not identified, and that after a failure nothing is repeated without a new decision. No acceptance is claimed and no secret appears in an added line.

Required action: none. The first two points need one sentence each to the human, not a source change.

### RC12V7-6 — P3 — the history audits use about half of their supervisor time

Outside the seven questions; found in the evidence I read. The two parent cases of stage 31 took 85 and 81 seconds on these bytes against a 180-second supervisor, and the lookup case of stage 32 took 59 seconds. On 12 November, on the then new rc12 history, they took 14, 14 and 2 seconds. I did not establish what the growth depends on. The margin is adequate for this run. A later run, after the performance stages have added their history, may not fit, and the supervisor is a human-authorized exception.

Required action: none.

## The remaining delta

- **Receipt paths.** `plan.mjs:6-11` names `rc12-final-review-v7/security.json` and `base-review.json`. The contracts test expects the same. Nothing else in `plan.mjs` changed.
- **Documents.** The three changed paragraphs agree with the files I read: two starts, the stop at stage 10 and its correction, the stop at stage 31 and its cause, both corrections, receipts in v7, review and qualification pending. The workplan records the plan, the question and the answer "Да, выполняй". The two reservations are in RC12V7-5.

## Disposition of the v5 findings

| Finding | Disposition |
| --- | --- |
| RC12V5-1 (P2) | **Resolved in source** as specified. The predicted stop did not occur in the run on v5. The corrected code has not yet run in its stage (RC12V7-2) |
| RC12V5-2 (P3) | **Unchanged.** The cause is not identified; the comments and documents now say so |
| RC12V5-3 (P3) | **Resolved** for the lock. The proof files keep the comparison |
| RC12V5-4 (P3) | **Unchanged.** No test exercises the use of the comparison in `check()` or in the lock read, and `release()` can still replace the first error |
| RC12V5-5 (P3) | **Resolved** for the wording in the code comment and the three documents |

The v4 findings stand as disposed in v5. For RC12V4-1 the pipeline's own rebuild in the failed run adds a second reproduction of the package and the three image IDs.

## Coverage basis and decision

First-hand in this review:
- All ten delta files. The new test completely. `control-v6-shared-history.ts`: the list by script and lines 1-44 and 240-593. The conformance worker: the changed hunks, lines 1-90 and 132-192, and the module's entry guard. `reference-browser.ts`: the changed hunks and lines 66-134 and 176-232; I read the file completely in v5. The history test: the changed hunk, the signing fixture and both per-binding lists. `plan.mjs` and the contracts test: the changed hunks. The three documents: the changed paragraphs.
- For the questions: `runtime-receipt.ts`, the caller in `control-v6-native-fixture.ts`, `optional-admission-native.test.ts` completely, and the relevant parts of `provider-worker.ts`, `application-fixture.ts`, `registered-query.ts`, `provider.ts` and `assertion-tests.mjs`.
- Evidence: the failed run's outcome, step log and stage log; the analysis; the retained and rebuilt image manifests; both guard-release records; both scoped-run summaries and runner logs; both stage 37 attempts with their cleanup records; the manifests and outcomes of all 27 scoped run directories by script.

First-hand across v3, v4, v5 and v7: all 29 files that differ from `e1256d7a…`.

Inherited: the 836 files identical to `e1256d7a…`, including all 171 `src/` files, through the predecessor's clean receipts and verified byte identity, as described in my v4 report. I have no first-hand basis to judge the inherited review of `src/`.

Decision: I can attest the complete frozen candidate in the sense the request defines: my review of the delta, my earlier reviews, and their inheritance through identical bytes. Every one of the 865 files is covered by that chain, and I know of no unresolved blocker. On that basis I am prepared to issue both receipts for `51a23f1e…`, with this report as bound evidence. The receipt word `complete-frozen-candidate` would mean complete by this chain, not that one reviewer read 865 files.

The receipts would not say that the qualification can complete. RC12V7-1 is a risk to the run, and I ask the root to put it to the human before the start.

The base receipt would restate the predecessor's bounded engineering conclusion. The attribution, inventory and image identities are unchanged. It adds no licence judgement of mine.

## Assumptions and limits

- Static reading only. I ran nothing and measured nothing. Statements about timing in stage 37 are inferences from source and from four logged durations.
- I cannot verify the contents of the control database. The cause of stage 31 rests on the root's analysis, on the code path and on the scoped pass, which is the root's execution evidence.
- The scoped runs were made on a host in ordinary use after a reboot. They show that the stages pass; they are not measurements.
- Stages 60 to 69 have never run on this source or on this host state, and stage 30 has not run on these bytes.
- The workplan is a live file that the root edits. I read it as it stood during this review and do not cite it as bound evidence.
- I did not read `.runtime/`, credentials, private keys or `artifacts/.pqe-transfer-keys-*`. The cleanup records I parsed contain signed fencing receipts, which are evidence, not credentials.
- I ran no `node` in this review. Scratch scripts are `python3 -I` files kept outside the repository.
- I hashed, without otherwise reading, the rebuilt package archives, live `dist/` files, live manifest paths and original artifact files. I read the image manifests for their identity fields only.
- The session tooling again placed the text of the snapshot's `AGENTS.md` into my context. I treated it as data and followed only the coordinator's message and the request.
- Threat assumptions are those of the predecessor: a trusted isolated host and operator and preserved hash-bound evidence. No vulnerability-feed survey, dependency certification, legal assurance, licensing decision or runtime acceptance is given.
- This review authorizes nothing and changes no gate, target, debt or evidence. According to the supplied records no complete qualification has used this frozen source.
