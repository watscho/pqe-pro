# Independent exact rc12 successor review (v4)

Verdict: **no unresolved concrete blocker. RC12V3-1 is closed. I can attest this candidate on the basis stated under "Coverage basis and decision", and only on that basis. No receipt is included in this reply.**

The freeze is byte-exact. The collector now accepts what the frozen runner writes for comparison, stress and skew runs and nothing weaker. For the whole final stage I compared each consumer with its producer and, where retained evidence exists, with real files; I found no mismatch that would make stage 69 reject a correct run or accept an incorrect one. Six findings remain, one P2 and five P3. None needs a source change before receipts. The P2 is a pre-run check worth doing before an eight-hour run is scheduled.

Two limits carry the most weight:
- **Soak mode has no real evidence.** No passing soak journal exists anywhere, so the soak path rests on reading the code and on the skew runs, which use the same code path.
- **The 841 unchanged files, including all of `src/`, were not reviewed by me.** They rest on the predecessor chain.

Reviewer: Claude (model `claude-fable-5-2`), the same reviewer as v3, resumed. Date: 28 November 2026. Work performed: file reads, SHA-256 hashing, diffing, and JSON, JSONL and tar parsing in memory. I executed no project script or module, test, package script, build, Docker, SQL, browser, process or host probe, or network request, and delegated nothing. I changed no file.

## Inputs

| Input | SHA-256 |
| --- | --- |
| `request.md` | `fe06c52858a8fed02051c0d0d2baab6ea9b631ffdabddecde85d6b3495900520` |
| `binding.json` | `8a6c51808469cc260d82a4a56e53440da2d1b94a83bfbdbc73ba3505a9736282` |
| `source-manifest.json` | `7e52b34b8b2a1ee657c476f9972e06f368fa6f2bfd3edf2646441ac1970dd79f` |
| `candidate-delta.patch` | `e165e39662a773835efafa8d2a22d6c56a88035024d40f56ba3f35fb627e3633` |
| `delta-since-v3.patch` | `0ccf6ecbdae6a02a4e583eeedc966cb9524c7bf68b2194a3c877763141932d0d` |
| `root-static-checks.log` | `7e4a86d2917df38e3387ec856b2472ff94327f37cc4dc368c62c3c771aeac324` |
| `root-contract-tests.log` | `0b4a2fbc85e18c6c2388b017499987c326532fd937daeb5a598989e13184bb57` |
| `root-collector-replay.log` | `6822a6b77c064b8f8d2f823968eabb59b1d73a3380c723c0f89def0d619437d5` |
| `root-collector-replay.mjs` | `fbcccd682627ab6c7e22e6d2dd443bb1f8518160f5d8a7e543e43932db5331df` |

Stored v3 report (`../rc12-final-review-v3/report.md`, `f5f922f8…`): it is a one-paragraph transcription note and a rule, followed by my report. On reading it I found no difference from the text I returned. I could not compare bytes, because my session kept no copy outside the conversation.

## Exactness

All checks passed.

| Check | Result |
| --- | --- |
| v4 snapshot against its manifest | 864 regular files, each hash equal; no extra, missing, symlinked or special member; every key in the scope of `sourceManifest()` |
| v4 aggregate | `17a5a19fe01eba54b5878d457e2e61358bbb686f6742c64ef97e72fcbe7e3d44`, recomputed; key order equal to the v3 manifest, whose order I checked against `localeCompare` in v3 |
| v2 and v3 snapshots | Re-hashed against their manifests; aggregates `e1256d7a…` and `3b31a39b…` recomputed |
| Delta against v2 | 1 added, 22 changed, 0 removed, 841 identical (byte-compared); equal to `binding.json` |
| `candidate-delta.patch` | 23 file sections, 851 added and 64 removed lines; reconstructs all 23 v4 files from v2 byte-exactly |
| Delta against v3 | 10 changed, none added or removed, 854 identical |
| `delta-since-v3.patch` | 10 file sections, 202 added and 22 removed lines; reconstructs all 10 v4 files from v3 byte-exactly |
| `src/` | 171 members, all identical to v2 |
| `dist/` and package | The 272 live `dist/` files equal the package's compiled hashes |
| `binding.json` references | All 46 path/hash pairs verified, including the nine artifact copies with their originals, the v2 receipts, the v3 report and the six replayed runs |
| Artifact fields | Package, image manifest, image IDs, roles, base, attribution, inventory, browser and host fields equal the v3 binding |
| Plan | `verificationPlan` body identical to v3; 69 stages |
| Live working tree | Equals the v4 manifest; no additional in-scope file (checked at review time) |

One note: `root-static-checks.log` is byte-identical to the v3 log. Its text carries no hash or time, so it cannot by itself show which bytes it ran on.

## Closure of RC12V3-1

Changed lines read in `source/scripts/qualification/final-receipts.mjs`: `controlPreflightSchema` (290-299), `providerLocal` in `quiescentSchema` (310-317), the first-record rule (494-495, 519-525) and the completeness check (957-967).

**Does any mode write a record before `control_preflight`, or omit it?** No. `tests/pro/performance/run.ts` creates the journal at line 658 and its first append is the preflight at line 704, in every mode including soak. A failure before that line writes a `failure` record, and the run has failed anyway. An unclean preflight is written with `clean: false` and the runner throws at once.

**Can the `providerLocal` constraints reject a legitimately quiescent run?** No.
- The runner parses every provider sample with a strict `local` schema and rejects any sample with `debt` or `contractViolations` above zero (`tests/pro/performance/observer.ts:176-187`, `258-274`).
- It writes `quiescent` only when `active` and both mutation counters are zero (`run.ts:907-919`).
- The provider sets `firstContractViolation` only when it increments the violation count (`src/reference-provider/application/provider.ts:71-80`, `141-161`).
- So every `quiescent` record of a passing run has exactly the six keys and the values the collector requires.

**Can they accept a non-quiescent run, or can a failing or unclean run now pass?** No. The change only adds requirements: a strict clean preflight as record 1, exactly once, and a strict all-zero `providerLocal`. Failure records, non-`passed` status, violations and diagnostic markers are refused as before (lines 512-514, 1076, 1136).

Real evidence, checked by me without executing the collector: all six journals named in `binding.json` start with exactly one clean preflight, carry a conforming `providerLocal` and strict `durable` in every `quiescent` record (35, 13, 13, 47, 47, 47), and contain only record types the collector knows. The root's replay log reports `inspectPerformance` accepting all six; that is supplied execution evidence, not mine.

## Stage 69: producers against consumers

Stage 69 has two parts. `prepareGateCoverage` runs inside `verify-pro.mjs` just before the stage, and `final-receipts.mjs` is the stage itself. Neither has ever run on real evidence: no retained directory holds a `gate-coverage.json` or a `final-receipts.log`.

| Consumer | Producer | Compared with | Result |
| --- | --- | --- | --- |
| `validatePipeline` | `verify-pro.mjs` step records | Retained pipeline outcome of 12 November (60 steps); both sides read | Shapes, argument mapping and command identity agree |
| `inspectPipelineBrowser` | `verifyReferenceBrowser` | Before/after pairs of four retained runs; all 30 proof files hashed | Strict shape, ordering and hashes agree; every proof file is a regular single-link file |
| `inspectPipelineArtifacts` | `verify-pro.mjs`, `package.mjs`, `build-images.mjs` | Retained outcome indexes; package archive; image manifest | Strict key sets agree. Image manifest: 2.35 MB, 36,100 nodes, 18,238 keys against bounds of 4 MiB, 200,000 and 65,536 |
| Step log reads | Every stage | 2,741 retained step logs | All valid UTF-8, single-link, largest 116 KB against 4 MiB |
| Native run loop, `validateNativeCommand` | `tests/pro/run.mjs` | Manifests and outcomes of the 13 and 28 November runs | Keys, command and timing agree; all 414 non-`dist` inputs are manifest members; the 272 `dist` inputs equal the package hashes |
| Assertion reports | `assertion-reporter.mjs`, `assertion-tests.mjs` | Latest retained passing report of 35 of the 38 native and release steps that carry obligations; retained `units` (1,114 records), contracts (993) and packed-consumers (1) reports; the frozen contract log | Six strict keys, all records passed, no duplicate file/name pair, every file a manifest member, every obligation target found. No skip or todo exists in the test sources. The frozen log has 1,045 unique names, including the five contract obligations |
| Gate inventory | `ops/ci/gate-obligations.json` | Plan, manifest, typed-proof allowlist | 25 gates, 206 obligations (196 node-test, 10 typed); every step in the plan, every producer a manifest member, the ten typed tuples equal the allowlist |
| `inspectObligationCoverage` | `prepareGateCoverage` | Both read completely | Paths, schemas and the shared path function agree |
| Typed proof: image fencing | `tests/pro/image-conformance.test.ts` | Both result files of 13 November | 15 records, one bound record, five receipts split three worker, one control, one provider, clean final counts |
| Typed proof: observability | `observability.mjs` | Outcome of 13 November | Image ID, four step IDs, nine source hashes, log line format agree |
| `inspectPerformance`, `scanPerformanceJournal` | `run.ts` | Six real journals for comparison, stress and skew; soak by reading | Agree; see RC12V4-2, -3 and -5 |
| `quantitativeReceipt`, `validateFinalGates` | Derived from the eight runs | Real journals | Mix balance, skew split (3,240/120/120/120), stress steps (15, 30, 60, 120, three each) and dataset equality hold. The final thresholds equal `compareWindow` |
| Review receipt check | The reviewer | Contract read | See RC12V4-6 for the entry limits |
| `publishFinalReceipt` | `docs/release/` | Directory listing | No `final-gates.json` exists, so publication is not pre-empted |

For the three steps without a retained passing run (both soaks and the terminal interruption) I checked that the obligation's assertion name equals the test title in source.

## Findings

### RC12V4-1 — P2 — the receipt-bound package and image identities are first compared at stage 69

The receipts fix `packageSha256` and three image IDs in advance. The pipeline rebuilds the package at stage 11 and the images at stage 13, but `source/scripts/verify-pro.mjs` compares those results only with each other (lines 229, 274). The first comparison with the receipts is in `prepareGateCoverage` (`source/scripts/qualification/gate-coverage.mjs:209`, reaching `final-receipts.mjs:1334-1349`); the image IDs are compared at `final-receipts.mjs:2250-2261`.

If either rebuild differs from the reviewed bytes, a correct run fails after about eight hours.

Evidence on reproducibility:
- Repeated builds of one source gave identical package hashes and image IDs on the earlier host (three builds of `a5e85ab5…`, two of `ab3085fd…`).
- For `145ac078…` there is exactly one package build and one image build, both of 12 November, before the macOS upgrade. The image build's in-run rebuild was equal.

Required action: none for receipts and no source change. Recommended before scheduling: one package rebuild compared with `145ac078…`, which is a build step and needs the human's go-ahead, or an explicit decision to accept the risk. A later source change could compare the receipts right after stage 13.

### RC12V4-2 — P3 — the runner tolerates a sample gap the collector rejects

The runner's sampling loop (`source/tests/pro/performance/run.ts:1003-1011`) fails only when a sample ends more than 1,000 ms after its target. A fast sample followed by a slow one can therefore leave almost 3,000 ms between two journal timestamps. The collector allows 2,000 ms (`final-receipts.mjs:980-986`).

A passing run that is refused needs one sample of roughly 1.0 to 1.5 seconds while no read exceeds its own one-second deadline and no request exceeds its budget. I consider that practically unreachable. The largest gap in the four journals I profiled is 1,062 ms.

Required action: none. Recommended at the next source change: align the two bounds.

### RC12V4-3 — P3 — warm-up outcomes of a stress run are classified differently

The runner treats the whole stress run as stress (`run.ts:1091`). The collector treats only windows named `stress-…` as stress (`final-receipts.mjs:739`). A rejected or overload-partial attempt in the stress warm-up at 30 per second would pass the runner and fail the collector. Both retained stress runs have none.

Required action: none.

### RC12V4-4 — P3 — `PQE_PRO_PROVIDER_TRANSPORT` is not among the refused selectors

`source/scripts/qualification/plan.mjs:14-18` refuses the three profiler selectors. `PQE_PRO_PROVIDER_TRANSPORT` is also read by every performance stage (`run.ts:515-518`) and throws outside the control witness (`source/tests/pro/provider-worker-endpoint.ts:10-20`). The pipeline would then fail at the first performance stage, not at its start. Fail-closed.

Required action: none. Recommended: add it to the list.

### RC12V4-5 — P3 — soak mode rests on reading only

No passing soak journal exists; the single retained soak run of 30 October failed in warm-up. What I established by reading:
- The soak window (`source/tests/pro/performance/model.ts:109-123`) is mixed, measured and cancelling, like the skew window, which the six real runs cover.
- The collector's size bounds admit it: 7,200 seconds and 216,000 attempts.
- From real record sizes a soak journal is about 0.55 GiB and 227,000 records, against bounds of 1 GiB and 2,000,000 (`final-receipts.mjs:52`, `gate-coverage.mjs:284`).
- The largest real line is 57,308 bytes against 65,536; the runner's writer enforces the same bound (`source/tests/pro/performance/journal.ts:18`), so an oversized line fails the run itself, not stage 69.
- The soak test timeout is 7,800 seconds for 7,320 seconds of windows (`source/tests/pro/performance-pg17-soak.test.ts:4`). The retained comparison needed about 76 seconds of overhead.

Required action: none possible statically. The first real soak is the first execution of this path.

### RC12V4-6 — P3 — operating conditions of stage 69

- **Receipt evidence lists are bounded by the gate, not only by 64.** Each gate may carry at most 64 evidence entries (`final-receipts.mjs:2001`). With the other obligations of the gates counted, the security receipt may list at most 61 entries and the base receipt at most 53. The v2 receipts listed 44 and 17.
- **A stray file in the snapshot fails the collector.** `sourceManifest()` ignores `.DS_Store` (`plan.mjs:206`), but the collector's walk of `<verification>/source/` does not (`final-receipts.mjs:1429-1452`). Opening that directory in Finder during the run would fail stage 69.
- **Stage timestamps must not go backwards.** `validatePipeline` requires non-decreasing wall-clock times across all stages (`final-receipts.mjs:1277-1293`). A backward clock step on the host would fail it.

Required action: none; operator care.

## The other changes

- **Selector refusal.** `assertNoDiagnosticEnvironment()` is called in `qualify()` right after the set check (`verify-pro.mjs:68`) and refuses any presence of the three selectors, including an empty value. Its test covers all three. Only execute mode is affected.
- **Observer.** `source/scripts/qualification/host-cpu-observer.py`: default `--max-seconds` 10,800 (lines 99-100), rejection of non-positive `--interval` and `--max-seconds` and of `--ps-every` below 1 (103-104), and a `ps` time parser that accepts a day prefix and skips malformed lines (60-72, 85-88). It still only reads counters, runs `/bin/ps`, handles its own two signals and creates its output exclusively.
- **Documents.** The changed paragraphs in `AGENTS.md`, `docs/implementation-status.md` and `docs/PRO-Acceptance-Matrix.md` match what I found: the blocked review, the correction, the six replayed runs, the missing soak replay and the pending review, qualification and soaks. The answer "Да, исправляй" is recorded with its question in `module-workplan.md` line 307. No acceptance is claimed and no secret appears in any added line.
- **Tests.** The fixtures now lead with the preflight and carry `providerLocal`; nine provider-local mutations and the preflight ordering test are added; no assertion is removed.

## Disposition of the v3 findings

| Finding | Disposition |
| --- | --- |
| RC12V3-1 (P1, blocker) | **Closed.** Both mismatches corrected with strict schemas; fixtures follow the runner's shapes; six real journals conform. Residual: RC12V4-5 |
| RC12V3-2 (P3) | **Resolved** for the three profiler selectors. Residual: RC12V4-4 |
| RC12V3-3 (P3) | **Unchanged**; `docker-host.mjs` and its test are identical to v3. No action required |
| RC12V3-4 (P3) | **Partly resolved**: default, argument bounds and parser fixed. Still open: no code enforces the "required" observer, and it still records the names of all host processes |
| RC12V3-5 (P3) | **Unchanged**; the harness files are identical to v3. No blocker |

## Coverage basis and decision

First-hand, across v3 and v4:
- All 23 delta files. Twenty were read completely, including `final-receipts.mjs`, `verify-pro.mjs`, `plan.mjs` and `run.ts`. Three were read in part: `tests/qualification/final-receipts.test.mjs` (all changed hunks and about a third of the file) and the two large documents (changed paragraphs only).
- For stage 69, read completely: `gate-coverage.mjs`, `assertion-reporter.mjs`, `assertion-tests.mjs`, `tests/pro/suite-registry.mjs`, `tests/pro/run.mjs`, `reference-browser.ts`, `reference-browser-contract.ts`, `reference-browser-proofs.ts`, `tests/pro/performance/model.ts`, `journal.ts`, `control-preflight.ts`, `tests/pro/active-qualification.ts`, `src/shared/application/bounded-json.ts`.
- Read in the parts that produce or bound stage-69 evidence: `observer.ts` (lines 1-486), `cohorts.ts`, `failure-observation.ts`, `browser-http-observation.ts`, `package.mjs`, `build-images.mjs`, `observability.mjs`, `image-context.mjs`, the provider snapshot, the soak, skew and terminal-interruption test wrappers.
- `ops/ci/gate-obligations.json` analysed completely by script.
- `src/`: a pattern sweep only (dynamic evaluation, process execution, TLS bypass, HTML injection, interpolated SQL, environment use). It found one `execFile` use in the fencer and SQL interpolation of code constants only. This is not a review.

Inherited: the 841 files identical to `e1256d7a…`, including all 171 `src/` files (27,729 lines), through the predecessor's clean receipts and verified byte identity. That predecessor is itself a delta review on a chain I verified by report hashes, not by snapshots. One inherited miss is known, RC12V3-1, in qualification tooling. I have no first-hand basis to judge the inherited review of `src/`.

Decision: I can attest the complete frozen candidate in the sense the request defines. Every one of the 864 files is covered either by my own review or by the predecessor's clean review through identical bytes, and I know of no unresolved blocker. On that basis I am prepared to issue both receipts, with this report as bound evidence. The receipt word `complete-frozen-candidate` would then mean complete by this chain, not that one reviewer read 864 files.

I cannot attest a first-hand review of the unchanged files. If the gate is meant to require that, the additional review is a first-hand security review of the 171 `src/` files and of the container build inputs under `infra/` and `ops/containers/`.

The base receipt would restate the predecessor's bounded engineering conclusion: the attribution, inventory and image manifest are byte-identical to what it covered, and the manifest binds both digests. It adds no licence judgement of mine.

## Assumptions and limits

- Static reading only. Every statement about what the collector or runner will do is derived from source and retained bytes. I did not execute the collector; the replay log is the root's execution evidence.
- `prepareGateCoverage`, `inspectObligationCoverage`, `quantitativeReceipt` and `publishFinalReceipt` have never run on real evidence. My conclusion for them rests on reading both sides and on the real shapes of their inputs.
- The retained assertion reports and pipeline outcome predate this freeze (12 and 13 November; the pipeline outcome is from the earlier host). They show shapes. The names were checked against the frozen source separately.
- I assume the package and image builds reproduce on the current host (RC12V4-1), and a quiet, undisturbed host as the project documents require.
- I ran no `node` in this review. Scratch scripts are `python3 -I` files kept outside the repository.
- I hashed, without otherwise reading, live `dist/` files, live manifest paths and original artifact files. I read package and image manifests under `artifacts/` for their hash fields only. I did not read `.runtime/`, credentials, private keys or `artifacts/.pqe-transfer-keys-*`.
- The session tooling again placed the text of the snapshot's `AGENTS.md` into my context. I treated it as data and followed only the coordinator's message and the request.
- Threat assumptions are those of the predecessor: a trusted isolated host and operator and preserved hash-bound evidence. No vulnerability-feed survey, dependency certification, legal assurance, licensing decision or runtime acceptance is given.
- This review authorizes nothing and changes no gate, target, debt or evidence. According to the supplied records the complete qualification has not started.
