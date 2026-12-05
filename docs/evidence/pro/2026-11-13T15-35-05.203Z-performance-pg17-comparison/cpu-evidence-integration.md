# PG17 comparison CPU evidence integration

Root integration of the four saved analyses, 28 November 2026 (Asia/Tbilisi). Scope: read-only recomputation from retained journals, profiles, result files and current source bytes, plus read-only host inspection. No runtime was started, no load was offered, no test, build, source or evidence byte was changed. This is neither qualification evidence nor proof of a repaired cause. The original failure of run `c275af61-f1d4-43d0-a64c-461d84562307` stays failed.

## Conclusion

1. The saved reports are numerically correct. One table in the original failure analysis has a small arithmetic error and three context rows in the stack report are narrower than their wording suggests. Neither changes a conclusion.
2. The failed C window coincides with a transient slowdown of the whole VM: for about 40 seconds every measured process, including the provider and both PostgreSQL paths, needed 12–30% more CPU time and wall time for unchanged work. The next windows returned to the earlier level.
3. A coalescer pairing difference cannot explain a simultaneous change in workers, provider and PostgreSQL round trips. It remains a candidate only for the small persistent coordinator excess of C, with which the engine ratio stayed between 0.94 and 1.07 in the ten other triplets of both runs.
4. No source correction is justified. The missing observation is host-side: which core tier and how much runnable wait the VM received while guest CPU per attempt shifted.

Items 2–4 are the integration owner's reading of the retained data. The host mechanism is a hypothesis until observed.

## Input bindings

| Input | SHA-256 |
| --- | --- |
| Original `performance.jsonl` | `20763f78bcc7a81c660f94418718311289bebf2e383801cac85d27fa5c97c361` |
| Diagnostic `performance.jsonl` | `55eaa776af342abf2f83106f97936e0e463dcee766f89d2b9c24f90b21bb178a` |
| `control-cpu-analysis-v1.json` and its 18 profile hashes | `40f437e6dac0d8136fe2e4e5039af4ab8e0a062682804dcae89e0db620e67375` |
| [cpu-comparison-analysis.md](../2026-11-13T14-26-59.485Z-performance-pg17-comparison/cpu-comparison-analysis.md) | `ef4e58da8a1e599215a55c902287df080f0e9b429187b9a58ee8305ea2aa8f9d` |
| [failed-window-process-analysis.md](failed-window-process-analysis.md) | `3539d0d6901a834d12e1ed2147dafe8bafd3369fca03e3feded33b54aebd3d42` |
| [control-cpu-stack-analysis.md](control-cpu-stack-analysis.md) | `98c8053502a6d0861290ade500599355824ecf8e2f72b6449d1dd0f9a87a1839` |
| [bc-control-path-analysis.md](bc-control-path-analysis.md) | `95dbe80788619079fc3b71234b328a374cb3db7a64062d219858553c0dc8ecad` |

The 863-member source manifest still verifies with binding `878bf402ff89e3013eb8fc6eb4469002e8dffba93232c6658f88153f0f40b805`.

## Verification of the saved reports

**Stack analysis.** An independent implementation rebuilt parent chains for all 18 profiles and recomputed every table and quoted series: hashes, structure checks, 201,503 samples and 27,435 non-idle, the per-window and B/C/D category tables, shares, bounded-JSON frames and the dominant `readBody → parseBoundedJson` chain, both Zod frames, nearest-project-caller rows, pg-pool/coalescer/timer frames, the three consistent leaf chains, the 512 C-only chains, GC/program series, profile-relative bins, host-sample CPU halves, per-set coordinator and engine ratios, collector CPU totals and all clock ranges. All values match. This closes the report's pending final check.

Three rows are exact single-chain counts, as the report's method section defines, while the sentences read like frame totals. Totals over all chains ending in the same frames differ by at most seven samples and keep every sign:

| Row | Report (B / C by set) | All chains ending in that frame |
| --- | --- | --- |
| Pool continuation `processTicksAndRejections → <anonymous>@pg-pool:203` | 52, 98, 92, 147, 95, 97 / 98, 77, 98, 102, 84, 65 | 52, 98, 93, 147, 96, 97 / 99, 77, 98, 102, 84, 65 |
| Pool acquisition chain ending `connect@pg-pool:190` | 41, 44, 40, 52, 74, 80 / 63, 36, 54, 38, 51, 42 | 43, 44, 40, 52, 74, 81 / 65, 37, 55, 38, 51, 42 |
| Coalescer executor entry `:109` | 196, 133, 145, 145, 192, 214 / 174, 100, 165, 147, 154, 142 | 203, 133, 146, 146, 196, 217 / 179, 102, 169, 149, 155, 147 |

The host-ready wall-minus-monotonic offset also steps by −15.035 ms between 1-1 B and 1-1 C, in addition to the quoted −88.694 ms step. This supports the report's statement that wall fields are unsuitable as a bridge.

**B/C path analysis.** All 129 cited `file:line` references resolve to the described code in current bytes. The 13 named production files match both run manifests; `observer.ts` matches both; `run.ts` matches the diagnostic manifest only. Every one of the 1,072 original and 1,267 diagnostic samples has only `pool` under `components.control.store`; neither journal nor cleanup file contains `writes` or `paired`; no `control_failure_diagnostics` record exists. Each failed-pair window has 18,000 control attempts, zero lookup and redispatch attempts, 900 provider business calls and 9,000 settled operations (8,100 data, 900 delivery).

**Failed-window process analysis.** All three table blocks, sample offsets, interval lengths and provider call rates reproduce.

**Original failure analysis.** The gate arithmetic, triplet table, component decomposition, boundary lines 47764/49629 and 55100/56965, lead/tail offsets, tail contributions, event-loop active times and operation counts reproduce. "62 samples" excludes the pre-start boundary sample. The temporal table does not reproduce from its own cited lines 47767/48687/49619 and 55103/56023/56954; the sums are right and the midpoint split is off:

| Approximate interval | Report C / B engine us | Recomputed C / B engine us | Recomputed C−B |
| --- | --- | --- | --- |
| 0 → 30 s | 10,733,368 / 10,473,657 | 10,725,561 / 10,468,193 | +257,368 |
| 30 → 60 s | 12,986,088 / 10,536,380 | 12,993,895 / 10,541,844 | +2,452,051 |

The late share is 90.501% instead of 90.415%. The recomputed values agree with the later process analysis.

## New observations from the retained journals

CPU rates below are user+system microseconds per second between the retained samples nearest 0, 30 and 59 seconds after each offered-load start. Offered work is constant: provider calls and control attempts per second differ by at most 0.24% between halves in every window.

**The 2-2 sequence of the original run.**

| Window half (UTC start) | Provider | Three workers | Coordinator |
| --- | ---: | ---: | ---: |
| 2-1-D second (14:41:13) | 17,270 | 330,053 | 123,752 |
| 2-2-C first (14:41:46) | 15,476 | 252,008 | 105,519 |
| 2-2-C second (14:42:16) | 18,224 | 297,686 | 136,541 |
| 2-2-D first (14:42:48) | 16,932 | 325,623 | 120,825 |
| 2-2-D second (14:43:18) | 17,276 | 326,927 | 122,472 |
| 2-2-B first (14:43:51) | 15,469 | 255,585 | 93,359 |
| 2-2-B second (14:44:21) | 15,650 | 257,428 | 93,936 |

In its first half, 2-2-C used 2.46% more engine CPU than 2-2-B's first half. The gate excess arises in C's second half, where provider, workers and coordinator rise by 17.8%, 18.1% and 29.4%. D immediately afterwards equals the previous D window.

**Wall-time evidence for the same interval** (median / p90 milliseconds per 10-second bin of 2-2-C):

| Bin | Worker root loader | Control intent ACK | Provider begin transaction | Browser first event | Host generator lag |
| --- | --- | --- | --- | --- | --- |
| 0–10 s | 5.73 / 6.27 | 2.34 / 3.81 | 0.75 / 0.95 | 19.60 / 21.50 | 0.00 / 1.06 |
| 10–20 s | 5.86 / 6.54 | 1.89 / 3.84 | 0.74 / 0.98 | 19.60 / 21.70 | 0.00 / 0.84 |
| 20–30 s | 5.87 / 6.55 | 2.24 / 3.83 | 0.74 / 0.90 | 19.30 / 21.80 | 0.00 / 0.97 |
| 30–40 s | 6.04 / 7.11 | 2.74 / 4.60 | 0.79 / 1.13 | 20.35 / 23.80 | 0.00 / 0.90 |
| 40–50 s | 6.73 / 7.47 | 2.90 / 4.87 | 0.93 / 1.33 | 21.65 / 29.40 | 0.00 / 0.80 |
| 50–60 s | 6.59 / 7.49 | 2.83 / 4.87 | 0.83 / 1.05 | 21.00 / 27.30 | 0.00 / 0.83 |

The first 10-second bin of 2-2-D still has a root loader of 6.25 / 7.32 ms; later D bins are 5.5–5.6 ms. 2-2-B stays at 5.8 / 6.3–6.6 ms throughout. The slowdown therefore covers about 14:42:16–14:42:58 UTC and includes the source PostgreSQL round trip and the provider's own PostgreSQL transactions, which run in other containers of the same VM. The host-side generator lag does not move.

**Co-movement across all windows.** For each measured window, take the second-half / first-half CPU-rate ratio per component:

| Run | Windows | Workers ~ coordinator | Provider ~ workers | Provider ~ coordinator | Median ratio |
| --- | ---: | ---: | ---: | ---: | --- |
| Original | 15 | 0.978 | 0.822 | 0.802 | 1.00–1.02 |
| Diagnostic | 18 | 0.979 | 0.679 | 0.723 | 0.99–1.00 |

Other common shifts exist: original 1-3-B (coordinator 1.135, workers 1.092, provider 1.088) and diagnostic 1-1-D (1.189, 1.130, 1.108). The coordinator moves about 1.2–1.6 times as far as the workers in these episodes. The same variant on identical work varies between windows by a maximum/minimum engine-CPU factor of 1.209 for B, 1.183 for C and 1.179 for D in the original run and 1.138, 1.153 and 1.170 in the diagnostic run. These are descriptive correlated counts without a significance claim.

**Whole-window C/B by component.**

| Run / set | Provider | Workers | Coordinator | Engine |
| --- | ---: | ---: | ---: | ---: |
| Original 1-1 | 1.0400 | 0.9484 | 1.0775 | 0.9826 |
| Original 1-2 | 1.0744 | 1.0159 | 1.1053 | 1.0409 |
| Original 1-3 | 1.0501 | 0.9733 | 1.0613 | 0.9982 |
| Original 2-1 | 0.9522 | 0.9344 | 0.9715 | 0.9447 |
| Original 2-2 | 1.0798 | 1.0690 | 1.2903 | 1.1282 |
| Diagnostic 1-1 | 1.0607 | 0.9856 | 1.0736 | 1.0107 |
| Diagnostic 1-2 | 1.1147 | 1.0411 | 1.1438 | 1.0709 |
| Diagnostic 1-3 | 0.9857 | 0.9724 | 1.0623 | 0.9990 |
| Diagnostic 2-1 | 1.0561 | 1.0065 | 1.1249 | 1.0410 |
| Diagnostic 2-2 | 1.0128 | 0.9869 | 1.0924 | 1.0170 |
| Diagnostic 2-3 | 1.0181 | 0.9428 | 1.0332 | 0.9688 |

The provider performs identical work in B and C and is outside the acceptance total. Its ratio is a rough indicator of the VM's CPU speed during the two windows, not a correction factor; no normalized value replaces the frozen gate.

**Host facts, read on 28 November.** The host is Mac17,9 with an Apple M5 Pro: five cores at performance level 0 ("Super") and ten at level 1 ("Performance"). The VM has eight vCPUs. The same single-threaded loop ran 32.23 million iterations per second at default QoS with 99.1% of its cycles on the upper tier and 9.73 million at background QoS with 0% there, a factor of 3.31 (background QoS may also lower frequency). The Lima host agent logged a constant host–guest clock difference of 100–102 ms through the whole failed run, so the guest clock did not stall. The macOS unified log and the `pmset` log no longer contain 13 November. The runner takes no power assertion and sets no scheduling policy. Spotlight indexing covers the project, evidence and Colima directories.

## What remains unknown

The retained evidence cannot show which host mechanism slowed the VM: placement of vCPU threads on the lower core tier, runnable wait behind another host workload, frequency or thermal state. It contains no host CPU series, no guest steal or cgroup throttling counters and no per-process instruction counts. The persistent coordinator excess of C (diagnostic 1.033–1.144 per set, 1.0880 pooled) is still unattributed between parser/validation cost per request and SQL submission count.

## Bounded observation proposed for the main owner

- **Question.** When engine CPU per attempt shifts at constant offered work, did the VM process execute the same instructions with a lower upper-tier cycle share, more cycles per instruction or more runnable wait, or did its instruction count rise?
- **Missing observable.** Cumulative counters of the VM process from `proc_pid_rusage(RUSAGE_INFO_V6)` once per second: CPU time, instructions, cycles, upper-tier cycles and time, runnable time, per-QoS CPU time, energy. Every five seconds, cumulative CPU seconds of all host processes from `ps`. Both are readable without privileges. The observer is a separate host process outside the VM and outside the frozen source tree; it reads counters only.
- **Finite experiment.** Exactly one invocation of the existing `tests/pro/run.mjs performance-pg17-comparison` on the existing rc12 target with source `878bf402…`, the same artifacts and browser, original warmup, window order, rate, resources, deadlines, the 1.1 gate and the original stop rule. No profiler flag. No repetition.
- **Decision.** If CPU-per-attempt shifts follow tier share, cycles per instruction or runnable wait while instructions per attempt stay flat, the repair is a recorded, reversible host scheduling correction for the VM, retained for qualification like the clock policy, followed by the affected PG17 and PG18 comparisons. If instructions per attempt rise with CPU, the cause is guest software and the next observation is the existing `store.writes.paired` and parser input aggregates. If no shift of at least 10% occurs, the run supplies only a baseline and no further run follows without a new decision.
- **Status of its result.** Diagnostic only. A pass does not clear the 13 November failure; a gate failure stops offered load under the original rule and is preserved.

## Prerequisites before any runtime action

- The Colima profile `pqe-pro` has been stopped since 22 November. A start creates a new VM boot identity and guest-agent PID, so the recorded clock policy (drop-in `c17cf29e…`, guest agent without `CAP_SYS_TIME`, synchronized NTP) must be verified again read-only and recorded with the new identities before load.
- The runner's own Docker host inspection must confirm daemon `c3e844ee-784f-4b7c-805d-d2130ae584a8`, context `colima-pqe-pro` and the recorded socket; profiles start through the existing `tests/pro/profiles.mjs up`.
- The host is on battery with a one-minute idle sleep on battery. A run needs AC power and a held power assertion.
- No `.runtime/*.lock` guard exists; 241 GiB are free.

PG18 comparison with the patched browser, the successor freeze, the independent exact review, the complete 69-stage qualification and both uninterrupted 7,200-second soaks remain pending and are unaffected by this report.

## Reproduction outline

Profiles: per file, build the child→parent map from `nodes[].children`, map each sample to its root-to-leaf chain keyed by function name, URL without `file:///opt/pqe/` and one-based line; self counts by leaf, inclusive counts once per sample per frame, contexts as the chain up to the first frame of a category. Journals: stream `sample` records; a window's boundary samples are the last sample before its `active_window_start` line and the last before its `window_summary` line; half-window rates use the samples nearest 0, 30,000 and 59,000 ms after the start's `monotonicMs`; latencies come from `attempt` records binned by `dueMs` and from `telemetry.recentTerminals`, `phases` and `provider.store.transactions.recent` deduplicated by identifier. Tier calibration: one Python counting loop for one second under default QoS and under `taskpolicy -b`, reading its own `ri_cycles` and `ri_pcycles`.
