# PG17 comparison CPU failure analysis

Static evidence analysis of run `c275af61-f1d4-43d0-a64c-461d84562307`, candidate `candidate-20261112-m5-rc12`. No tests, project modules/scripts, builds, runtime probes or experiments were executed for this analysis. No earlier evidence was changed. This is a diagnosis handoff, not an independent security review or RC acceptance.

## Finding and exact gate

The recorded failure is valid under the frozen CPU calculation. Its underlying cause is not established. [performance-result.json](performance-result.json) records only `window-set-5:C_CPU_VS_B` and `PERFORMANCE_ACCEPTANCE_FAILED`; [outcome.json](outcome.json) records exit code 1, `passed: false` and no source drift. Warmup and 15 of 18 planned comparison windows completed: 30,600 attempts, all full responses, zero drops and no cancellation intent/firing. Raw `window_summary` objects match all 16 result summaries exactly; raw attempts have no duplicate indices within a window.

[performance-frozen.json](performance-frozen.json) pins `limits.cpuRatio = 1.1`, the package SHA-256 `145ac0786bc2e5b62447ef523ff03b47475bb2674a9867eb24f771b95220b480`, exact worker/control/provider artifacts, source/control physical profiles and local Chromium 156.0.8078.4 revision `f842f52ef39fd97b449eb27cff414bf05a98ddce`. Browser-facing protocol is h2 and proxy upstream is HTTP/1.1. The manifest and frozen candidate input maps each contain 686 entries; these are the run's scoped bindings, not a claim that the separate full-source inventory contains only 686 files. Current bytes of the calculation, sampling, resource and process-metrics files inspected here match their manifest hashes.

`tests/pro/performance/run.ts:1197` calculates workers and coordinator process CPU deltas; line 1242 divides their sum by **all attempts**. `tests/pro/performance/observer.ts:279` and `:386` sum user plus system CPU. `tests/pro/performance/model.ts:430` rejects C above 1.1 times B. `comparisonCheckpoint` at line 443 checks every completed B/C/D triplet; `run.ts:1314` stops after its failure. The incomplete sixth triplet and final pooled comparison were not executed. Pooling or a later repeat cannot erase this failure.

The measured engine includes three worker processes and the compiled coordinator process. Provider CPU is separate. Browser, generators, observers, Nginx and PostgreSQL server CPU are outside this sum. Metrics handling within the measured processes is included.

## Completed triplets

Numbers below are CPU microseconds from `performance-result.json.summaries[].cpuMicroseconds`, independently reproduced from raw cumulative `sample` records in [performance.jsonl](performance.jsonl). Order is chronological within each triplet.

| Set / block-repeat | Order | B workers | B coordinator | C workers | C coordinator | C/B engine |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 / 1-1 | B/C/D | 18,717,911 | 6,754,201 | 17,751,663 | 7,277,939 | 0.9826276674662863 |
| 2 / 1-2 | C/D/B | 16,495,830 | 6,388,380 | 16,758,699 | 7,060,873 | 1.040873685392679 |
| 3 / 1-3 | D/B/C | 17,173,605 | 6,771,477 | 16,715,402 | 7,186,254 | 0.9981864334396515* |
| 4 / 2-1 | B/C/D | 16,177,019 | 6,227,324 | 15,115,932 | 6,049,722 | 0.9447121033631738 |
| 5 / 2-2 | C/D/B | 15,435,747 | 5,627,706 | 16,501,475 | 7,261,436 | **1.1281583793502423** |

*Set 3 is the ratio of the stored per-attempt values; direct division of the integer totals rounds to `0.9981864334396516`. This one-ULP distinction does not affect the gate.*

C in set 5 is not its absolute CPU maximum. Against the earlier identical C/D/B order (set 2), C engine CPU changes by -0.237876%, while B changes by -7.956390%. Against set 4, C rises and B falls. The order alone therefore does not explain the failure, and neither a uniform trend nor an intrinsic progressive-path regression has been isolated by this sequential run.

## Failed triplet decomposition

Raw boundary samples are C lines **47764 → 49629**, B lines **55100 → 56965**; summaries are lines **51431** and **58767**. Fields are `workers[].process.cpu.{user,system}` and `components.control.process.cpu.{user,system}`.

| Component | B user | B system | C user | C system | C minus B total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Three workers | 14,497,478 | 938,269 | 15,231,548 | 1,269,927 | +1,065,728 |
| Coordinator | 5,053,411 | 574,295 | 6,606,497 | 654,939 | +1,633,730 |
| Engine total | 19,550,889 | 1,512,564 | 21,838,045 | 1,924,866 | **+2,699,458** |

B totals 21,063,453 us, or 11,701.918333 us/attempt; C totals 23,762,911 us, or 13,201.617222 us/attempt. Allowed C is 23,169,798.3 us. The failure exceeds that allowance by **593,112.7 us**, or **329.507056 us/attempt**. C/B exceeds 1.1 by 2.815838 percentage points.

Coordinator contributes 60.520667% of the measured C-minus-B gap, workers 39.479333%. User CPU contributes 2,287,156 us (84.726490%); system CPU contributes 412,302 us. Coordinator C/B is 1.290301; workers C/B is 1.069043. Worker extra CPU is distributed across all three workers (+353,508 / +352,219 / +360,001 us). Provider totals are C 1,021,859 us and B 946,325 us; their +75,534 us is excluded from the gate.

## Boundary and operation checks

The latest pre-start and final quiescent samples reproduce **every** worker/control/provider CPU delta in all 16 summaries. Across 1,072 samples, worker generations are stable, user/system counters never decrease and sample monotonic timestamps strictly increase. Each comparison window has 62 samples and 1,800 attempts over at least 60 seconds; final worker ownership/physical activity is zero.

The calculation intentionally includes accepted-request settlement and sampling through quiescence, not only the offered-load interval (`run.ts:920`, `:1113`, `:1174`). For the failed C/B pair, the pre-start sample precedes start by 145.427 / 150.952 ms; final samples follow offered-load end by 1,011.220 / 1,020.095 ms. Samples are concurrent HTTP reads, not atomic cross-process snapshots; timestamps are appended after those reads.

Nevertheless, the final extra approximately one-second tail contributes only 35,648 us for C and 47,952 us for B. Differences between the nearest start and approximately 60-second samples still show +2,709,419 us for C. Thus the observed gap is already present during the active-window samples; the final cleanup tail does not generate it. This decomposition does not substitute a new CPU acceptance definition.

The failed B and C windows each have 900 catalog and 900 work attempts, 600 attempts per worker, and 75 per domain/worker/tenant cell. Per-domain root/group/authorization/delivery/HTTP-boundary counts are identical: catalog 900/900/900/900/900; work 900/3,600/900/0/900. Boundary source-counter deltas agree. Each window records 18,000 worker `authorityMetadataDispatches.controlAttempts`, **zero lookup/redispatch attempts**, and 1,800 operation-intent proofs covering 9,000 acquired, settled operations (8,100 data / 900 delivery), with zero unknown remote outcomes. There is no count evidence for extra business calls, redispatch or unmatched accepted work causing C's CPU difference.

## Temporal localization and missing cause

Nearest retained samples localize most of the difference to the second half of the last C window. These are descriptive sample differences, not additional acceptance windows:

| Approximate sample interval | C engine CPU us | B engine CPU us | C minus B us |
| --- | ---: | ---: | ---: |
| 0 → 30 seconds | 10,733,368 | 10,473,657 | +259,711 |
| 30 → 60 seconds | 12,986,088 | 10,536,380 | +2,449,708 |

C sample lines are 47767 / 48687 / 49619 (offsets 11.610 / 30,010.889 / 60,005.632 ms); B lines are 55103 / 56023 / 56954 (7.728 / 30,007.367 / 60,005.638 ms). About 90.415% of this sampled difference appears after approximately 30 seconds. Coordinator active event-loop time over the full boundaries also increases: C 6,950.871 ms versus B 5,330.862 ms. That is supporting localization, not a CPU stack or proof of a specific mechanism.

No active GC-duration trace, CPU stack profile, JIT/deoptimization trace or application cgroup throttling/fault series was retained. `runtime-resources.ts` can read cgroup counters, but `run.ts` invokes it only in `diagnosticOnly` mode; this run freezes that flag false and contains no `runtime_resource_boundary` records. The three explicit forced-GC records concern worker baseline collection before measured windows. Heap snapshots and bounded recent wall-time phases do not establish GC CPU cost. Frequency/scheduling variation, GC/JIT, native runtime work and additional application work remain hypotheses; these records cannot distinguish them.

[browser-observations.json](browser-observations.json) has zero unexpected page/console errors and only `ERR_ABORTED` network counters, with no `firstNonAbort`. Combined with all full outcomes, there is no recorded browser fetch failure explaining this gate. The available evidence does not establish a Chromium regression or harmless noise. No historical HTTP/1 comparison was used as a substitute for this artifact and protocol binding.

## Minimal next action for the main owner

Prepare bounded **coordinator CPU attribution for the failed comparison scenario**, with an explicit question: which execution stacks account for the coordinator's +1.553086 s of user CPU, especially after C's approximately 30-second point, while dispatch counts match B? Prioritize the existing `ControlServer` → `CoordinationService` → `PostgresCoordinationStore` command path, including validation, serialization and driver work. A positive hotspot or recorded GC/compiler cost would identify a scoped repair; absence of such evidence leaves the cause unresolved. No code fix is justified solely by the current totals.

Before any further load, the main owner should define a finite diagnostic-only capture using the same existing target, original warmup/window workload and resource bounds, retaining B/C stack/GC attribution and unchanged user/system samples. The capture must be separate from qualification and must not repeat windows until a ratio passes. Existing `tests/pro/runtime-profiling.ts` explicitly permits its profiling flag only for `control-witness`; it cannot be enabled for comparison or used to infer another witness allowance. A narrowly scoped comparison diagnostic needs its own explicit path and review under the main owner's repair workflow. Nothing in this handoff starts or authorizes it, changes 1.1, averages away a triplet, adds a profile or grants a new witness.

Cleanup evidence records all three workers retired, no cleanup failures and no unconfirmed capacity release; final source-absence line 58769 records zero backends/transactions after fixture close. These facts do not make the failed workload pass and make no finding about the separately owned resilience-guard handoff. Existing PG17 comparison remains failed; further qualification and both required uninterrupted soaks remain gates for the main owner.
