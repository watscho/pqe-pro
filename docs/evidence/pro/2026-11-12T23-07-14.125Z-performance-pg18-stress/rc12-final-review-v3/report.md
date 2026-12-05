> Transcription note by the root operator, 28 November 2026: the reviewer session could not write files and returned this report as text. The text below the line is the reviewer's report, stored verbatim with the human's approval ("Да, исправляй"). The reviewer wrote no file and no receipt exists for this candidate.

---

# Independent exact rc12 successor review (v3)

Verdict: **blocked. One unresolved concrete blocker (RC12V3-1). No `security.json` and no `base-review.json` were written.**

The byte-exactness of the freeze is confirmed. Apart from the reference-host memory predicate assessed in RC12V3-3, the 21-file delta contains no security defect, weakened guard, secret, or changed threshold, deadline, workload or resource. The blocker is a deterministic producer/consumer contract mismatch between the frozen performance runner and the frozen final receipt collector. Both files are members of this delta, the affected lines are unchanged since the predecessor, and the predecessor's clean review did not report it. With it, stage 69 (`final-receipts`) cannot accept any journal the frozen runner writes, so the complete 69-stage qualification cannot pass on source `3b31a39b…`. The failure is fail-closed: it cannot produce a false acceptance.

Reviewer: Claude (model `claude-fable-5-2`), one fresh local agent without implementation context. Date: 28 November 2026. Work performed: file reads, SHA-256 hashing, diffing, and bounded JSON, JSONL and tar parsing in memory. Nothing in the project was executed: no project script or module, test, package script, build, Docker, SQL, browser, process or host probe, network request or delegation.

## Inputs

| Input | SHA-256 |
| --- | --- |
| `request.md` | `4c9eca0fc812090792f31ac04115ab38c927c9e713e700c6f5173b44fb08a494` |
| `binding.json` | `fa1e19db98396433a37c6986e77b72284d88d22209fe849b31c07f388c0e47eb` |
| `source-manifest.json` | `0eac781cbb70f8713abf0ab38ff94e516ffcd8bc6c97c29363006786b59cd966` |
| `candidate-delta.patch` | `50f16580c96965b92050befba76501884ff3725686c18d662467454a65ab5326` |
| `root-static-checks.log` | `7e4a86d2917df38e3387ec856b2472ff94327f37cc4dc368c62c3c771aeac324` |
| `root-contract-tests.log` | `65f809413c2fa7b29a13ee7f7cc6209e4a0d6c37c82f31c36174fc0ba766ee3b` |

## Exactness results

All checks below passed.

| Check | Result |
| --- | --- |
| Successor snapshot against its manifest | 864 regular files, each hash equal; no extra, missing, symlinked or special member; every key inside the scope of `sourceManifest()` (`source/scripts/qualification/plan.mjs:184-234`) |
| Successor aggregate | `3b31a39bc9eb89109e8921c14af33e043b2be0928c7a3ae3179e69b77392e6ed`, recomputed as SHA-256 of the compact JSON of the path-to-hash map; stored key order equals `localeCompare` order |
| Predecessor snapshot against its manifest (`d2f822f8…`) | 863 regular files, each hash equal; aggregate `e1256d7a70cb725a14b1b30353fc4b6502d4c8b316a077fa214d2089c3273b1c` recomputed |
| Delta lists | 1 added, 20 changed, 0 removed, 843 identical (byte-compared); equal to `binding.json` `delta`, `identicalInputs` and `inputCount` |
| `candidate-delta.patch` | 21 file sections, 665 added and 58 removed lines; applying it in memory to the 20 predecessor files reconstructs all 21 successor files byte-exactly |
| `src/` | 171 members, all identical to the predecessor |
| `dist/` | Not a manifest member. The 272 `compiledHashes` of `package-manifest.json` equal the members of `package.tgz` (278 regular entries, 1,065,098 bytes, membership equal to the manifest file list, no link or traversal entry) and equal the 272 files of the live `dist/` |
| `binding.json` references | All 37 path/hash pairs verified, including the nine artifact copies in `../rc12-final-review-v2` and their original paths under `artifacts/` |
| Predecessor review | `report.md` `768a0737…` and `binding.json` `a717c351…` as quoted. Receipts: `security.json` `157442d83a350781bcc8f9a11274d700f2f25d58de9bfa0a8ef252f21e020e64`, `base-review.json` `b036687893e658cd26027cea285222be6a038a5ddb23d556590595ac5b7d6818`; both bind `e1256d7a…`, package `145ac078…` and the three image IDs |
| Image manifest `d8ab64b8…` | Three image IDs, config IDs and artifact hashes equal `binding.json`; each artifact hash recomputed from role, package, base, build profile and context maps; base attribution `145e8b7e…` and inventory `4623ecee…` equal the copies and the `image-SHA256SUMS` lines; recorded build host `MemTotal` is 8306868224 |
| Package, images, SBOMs, attribution, browser fields | Equal to the predecessor binding |
| Live working tree | All 864 manifest paths hash to the frozen values and no additional in-scope file exists (checked at review time) |
| Intermediate sources | `878bf402…` (scoped review) differs from the predecessor in exactly the 12 harness files; `7d4ac829…` (28 November runs) differs from the frozen source in `.prettierignore`, `AGENTS.md`, the two documents, `plan.mjs`, `contracts.test.mjs` and the added observer only |
| Plan | 69 release stages counted from `plan.mjs:56-181` |

Two statements of the request do not match the files, without effect on the result: `binding.json` quotes the predecessor report and binding hashes but not the receipt hashes, and `dist/` identity rests on the package hashes above, not on snapshot members.

## Findings

### RC12V3-1 — P1, blocker — the final receipt collector rejects every journal the frozen runner writes

Two independent mismatches, each sufficient:

1. `source/tests/pro/performance/run.ts:704` appends `{ type: "control_preflight", … }` as the first journal record in every mode. `scanPerformanceJournal` in `source/scripts/qualification/final-receipts.mjs:490-928` has no branch for that type and ends in `fail("FINAL_UNKNOWN_JOURNAL_RECORD")` at line 927.
2. `source/tests/pro/performance/run.ts:919` appends `{ type: "quiescent", durable, activity, providerLocal }`. The collector parses it with `quiescentSchema` (`final-receipts.mjs:290-300`, used at line 884), a `z.strictObject` with only `type`, `durable` and `activity`, which rejects the unknown key `providerLocal`.

Evidence in retained bytes: the three passing runs of 28 November (`987cc5c6…`, `fa16a6a4…`, `ef617561…`), whose recorded non-`dist` inputs equal the frozen source except `plan.mjs`, each begin with one `control_preflight` record and contain 47 `quiescent` records, all 47 with `providerLocal`.

Why the tests do not show it: the collector fixtures are synthetic (`source/tests/qualification/final-receipts.test.mjs:345-355` and `367-468`) and contain neither the record type nor the key, so 1,043 of 1,043 contract tests pass. None of the 73 retained `*-verification` directories contains a `final-receipts.log`; the collector has never read a real journal.

Impact: `inspectFinalEvidence` (`final-receipts.mjs:2291-2306`) calls `inspectPerformance` for all eight release performance runs, so stage 69 fails after every preceding stage, including both 7,200-second soaks, has passed. `docs/release/final-gates.json` cannot be published from this source. There is no false-acceptance path.

Origin: both sites are byte-identical in the predecessor (`run.ts:672` and `:887` there). This is not a regression of the delta.

Basis and limit: established by reading both files and the retained journals. I did not execute the collector.

Required action:
- Correct the collector to accept and validate `control_preflight` (strict shape, `clean === true`, zero counts, exactly once before traffic) and `providerLocal` in `quiescent`.
- Add a contract test that feeds journal records built by the runner's own record shapes, or a retained real journal, through `scanPerformanceJournal`.
- Before the next freeze, replay `inspectPerformance` read-only against the three retained 28 November run directories to find any further drift. I compared the remaining record types by key set only. The largest retained line is a 57,308-byte `sample` against the collector's 65,536-byte line bound.
- A source change follows, so a successor freeze and review are needed.

### RC12V3-2 — P3 — diagnostic environment flags are refused late, not at pipeline start

`source/scripts/verify-pro.mjs:210-213` and `source/tests/pro/run.mjs:153-158` pass the ambient environment to children. With `PQE_PRO_COMPARISON_CPU_PROFILE=1` set, `release-performance-pg17-comparison` would run instrumented and exit 0: `run.ts:1704-1709` writes `diagnostic_passed`, nothing is thrown at `run.ts:1779-1781`, and `run.mjs:213` records `passed: true` without a diagnostic marker. The pipeline then stops at the PG18 comparison (`source/tests/pro/runtime-profiling.ts:28-35` throws) and, independently, the collector refuses the run (`final-receipts.mjs:1043-1049`, and `result.status === "passed"` at line 1108).

No instrumented run can become release evidence. The cost is a wasted run and an `outcome.json` that reads as passed.

Required action: none for acceptance. Recommended: reject `PQE_PRO_COMPARISON_CPU_PROFILE`, `PQE_PRO_V8_PROFILE` and `PQE_PRO_WORKER_CPU_INDEX` in the `qualify()` preflight of `verify-pro.mjs`.

### RC12V3-3 — P3 — reference-host memory predicate: acceptable, with a narrow evidence base

`source/scripts/qualification/docker-host.mjs:105` accepts exactly 8306868224 or the closed range 8308064256 to 8308195328.

- No type bypass: `hostSchema` (line 34) requires a positive integer before the predicate, so `NaN`, strings and missing values cannot reach the arithmetic.
- A foreign or differently sized host is not admitted: endpoint, daemon ID, name, operating system, architecture, CPU count, engine version, storage driver and root directory stay exact (lines 97-108). The band is 64 KiB each way; a VM resized by 1 MiB falls outside it. `source/tests/qualification/m5-reference-host.test.mjs:144` and `:159` reject both 1 MiB neighbours, both values one byte outside the band and both neighbours of the historical value.
- The historical value on the live host does not matter for safety. It is the value the predecessor required, so no new class of host is accepted. The union exists because one parser also validates the build host recorded in image manifests (`source/tests/pro/runtime-artifacts.ts:176` and `:317`), and the retained manifest records 8306868224. No consumer compares the live value with the recorded one; `tests/pro/run.mjs:17`, `tests/pro/profiles.mjs:427`, `:505`, `:784`, `scripts/verify-pro.mjs:92`, `scripts/qualification/build-images.mjs:196` and `scripts/qualification/observability.mjs:111` use the parser as a gate or record its result.
- Limits: the band rests on five boots of one day (8308125696, 8308129792, 8308133888 in `reference-host-macos27-proposal.json`). The live check cannot tell the two host operating-system states apart, and performance run manifests record neither `MemTotal` nor the host build. The positive cases of the test run only on darwin/arm64 (lines 166-174), as before.

Required action: none.

### RC12V3-4 — P3 — `host-cpu-observer.py` is passive, but "required" is not enforced and its defaults do not cover a soak

`source/scripts/qualification/host-cpu-observer.py` can only read counters and write its own output:
- `proc_pid_rusage` into a 128-word buffer, of which it reads 42 fields after the UUID (lines 50-57), for same-user processes matching the operator's patterns. I did not check the structure size against the SDK header on this host.
- `/bin/ps` by absolute path without a shell (line 61).
- SIGINT and SIGTERM handlers on itself (lines 95-96).
- Its output file created exclusively with mode `x` (line 102).

It sends no signal, changes no priority, opens no socket and reads no project, Docker or database file. The copies stored beside the three 28 November runs are byte-identical to the frozen file.

Weaknesses, none a blocker:
- No code references the tool and no collector checks its output, so the "passive required observer" of `source/AGENTS.md:5` is a procedure, not a gate.
- `--max-seconds` defaults to 3600 (line 89), half of a 7,200-second soak; the observer would stop mid-soak unless overridden.
- `--interval 0` or `--ps-every 0` are not rejected (line 115 divides by `ps_every`).
- A `dd-hh:mm:ss` CPU time from `ps` would raise in lines 70-78 and end the observer.
- Lines 119-120 store the basenames of all host processes with at least one CPU second, including other users', in evidence.

Required action: none for acceptance. Recommended: document the soak invocation with an explicit `--max-seconds`, bound the two arguments, and add a collector check if the observer is meant to be mandatory.

### RC12V3-5 — P3 — instrumented coordinator profile: no blocker

Read with its callers. The flag is closed by default and opens only for the exact string `1`, comparison mode, PG17 and `candidate-20261112-m5-rc12` (`runtime-profiling.ts:18-38`); it cannot combine with the other profilers (`run.ts:508-514`, `application-fixture.ts:103-105`, `control-fixture.ts:93-98`) and requires the production image, compiled control, owned bridge and no fault transport (`application-fixture.ts:92-101`, `application-control.ts:50-55`).

The only runtime change is `--inspect=127.0.0.1:9229` inside the coordinator container (`control-fixture.ts:207`). The target check requires the exact container, image, labels, arguments, 192 MiB and one CPU, read-only root and exactly the two loopback port bindings, so a published inspector is refused (`worker-cpu-profile.ts:82-135`). The collector sends only the five `Profiler.*` methods (`worker-cpu-collector.mjs:7-13`, `:202`) and a control capture must end by supervisor stop (`worker-cpu-profile.ts:412`). The run is frozen as `diagnosticOnly` with `controlCpuObservation` before the fixture starts (`run.ts:551`, `:592-608`).

No existing assertion is weakened in the changed tests; the worker cases are kept and control cases are added. The collector process shares the coordinator's 192 MiB cgroup, as the frozen record declares.

## Documents

The added paragraphs in `AGENTS.md`, `docs/implementation-status.md` and `docs/PRO-Acceptance-Matrix.md` agree with the evidence I could read:
- The proposal hash `56daf220…` is correct.
- The six quoted answers are recorded with their questions in `module-workplan.md` (entries at lines 275-301). I cannot verify the conversation itself.
- Both quiet-host comparisons have status passed, no violation, 36,000 full responses, zero drops and empty drift. Engine C/B recomputed from the result files is 0.9433 to 1.0237 for PG17 and 0.8796 to 1.0073 for PG18, which matches "between 0.88 and 1.02".
- The statements about the memory predicate and the receipt paths match the code.
- The paragraphs claim no acceptance: the review, the 69-stage qualification and both soaks are stated as pending, and the 13 November failure stays failed.

No secret, credential or key appears in any added line. `.prettierignore` only adds `docs/handoff/` to the formatting exclusions.

## Coverage basis

Read completely in the successor snapshot (17 files): `.prettierignore`, `AGENTS.md`, `scripts/qualification/docker-host.mjs`, `scripts/qualification/host-cpu-observer.py`, `scripts/qualification/plan.mjs`, `tests/pro/runtime-profiling.ts`, `tests/pro/application-control.ts`, `tests/pro/application-fixture.ts`, `tests/pro/control-fixture.ts`, `tests/pro/performance/run.ts`, `tests/pro/performance/worker-cpu-collector.mjs`, `tests/pro/performance/worker-cpu-profile.ts`, `tests/pro-performance-worker-cpu.test.ts`, `tests/pro-runtime-profiling.test.ts`, `tests/qualification/contracts.test.mjs`, `tests/qualification/m5-reference-host.test.mjs`, `tests/qualification/worker-cpu-retention.test.mjs`.

Read partly (4 files), with every changed hunk read:
- `scripts/qualification/final-receipts.mjs`: lines 1-1829 and 2100-2393. Not read: 1830-2099 (obligation coverage matching and receipt assembly).
- `tests/qualification/final-receipts.test.mjs`: lines 1-130 and 230-469. The rest was not read.
- `docs/implementation-status.md` and `docs/PRO-Acceptance-Matrix.md`: the added paragraph and its neighbours. The remaining text is byte-identical to the predecessor and was not re-read.

Cross-bindings read: `tests/pro/runtime-artifacts.ts`, `tests/pro/run.mjs`, `scripts/verify-pro.mjs` and `scripts/qualification/runtime-node-policy.mjs` completely; `tests/pro/profiles.mjs` lines 384-518 and 776-801; `scripts/qualification/build-images.mjs` lines 170-244; `scripts/qualification/observability.mjs` lines 85-144; `inspectReviewReceipt` and its caller.

The 843 unchanged files were not reviewed by me. They are covered only by the predecessor's review of `e1256d7a…`, bound through the verified identical bytes above. That review is itself a four-file delta review that inherits from `rc12-final-review-v1` (blocked, 104-path delta) and from `rc11-final-review-v5`; I verified the hashes of those reports as quoted in the predecessor binding, not their snapshots.

This basis does not support a complete-candidate receipt here, for two reasons. First, RC12V3-1 is an open blocker. Second, RC12V3-1 lies in lines the inherited reviews covered and did not report, so inheritance has not been a reliable check of consistency between files. I make no statement about the unchanged files beyond their byte identity.

Base attribution: `base-attribution.json`, `base-os-notices.json` and `image-manifest.json` are byte-identical to what the predecessor review covered, and the manifest binds both digests. I did not review the attribution content. No base receipt was written because a blocker remains.

## Assumptions and limits

- Static reading only. RC12V3-1 and all conclusions about runtime behaviour are derived from source and retained evidence bytes, not from execution.
- The root logs (`npm run check` exit 0; 1,043 of 1,043 contract tests) are supplied execution records. I verified their hashes and final lines, not the runs.
- The sort order of the manifest keys was checked with one standalone `node -e` snippet (Node v20.20.2, ICU 78.2) that only sorted the key list read from the two manifest files. It imported no project code. Everything else used `python3 -I` scripts kept outside the repository.
- I hashed, without otherwise reading, the live `dist/` files, the live manifest paths and the original artifact files under `artifacts/`. I did not read `.runtime/`, credentials, private keys or `artifacts/.pqe-transfer-keys-*`.
- The session tooling placed the full text of the snapshot's `AGENTS.md` into my context when I first opened a snapshot file. I treated it as data under review and followed only the request.
- The session tooling refused to let this reviewer write `report.md`; the reviewer returned this text to the caller instead and wrote no file.
- Threat assumptions are those of the predecessor: a trusted isolated host and operator and preserved hash-bound evidence. No vulnerability-feed survey, dependency certification, legal assurance, licensing decision or runtime acceptance is given.
- This review authorizes nothing and changes no gate, target, debt or evidence. The complete qualification has not started according to the supplied records.
