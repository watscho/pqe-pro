Coordinator CPU stack analysis of the retained PG17 comparison diagnostic

The profiles show a persistent C-associated sampling excess in shared request parsing, two Zod frames and one PostgreSQL query-write stack. They do not isolate a C-only execution path, establish the cause of the original CPU-gate failure, or identify order or elapsed time as its cause. The saved clocks do not support an exact crop to the offered-load boundaries. No source repair follows from these samples alone.

This is a read-only diagnostic analysis of run `d35e49b9-4fd5-4ebc-89ab-e3924eb6cb84`, using all 18 `control-cpu-comparison-*.jsonl` files in this directory and selected records from [performance.jsonl](performance.jsonl). The recorded source binding is `878bf402ff89e3013eb8fc6eb4469002e8dffba93232c6658f88153f0f40b805`; this task did not recalculate the full source inventory. The analysis is not a formal security review, release receipt or qualification pass. Only this report was written. No project modules were executed, tests authored/run, static checks run, runtimes started, load offered, dependencies installed, or other chats contacted. This task started no performance or soak run.

[performance-result.json](performance-result.json) records `diagnostic_passed`, 36,000 full responses including warmup, 18 completed measured windows, and the instrumented-attribution-only scope. Each measured window has 1,800 attempts. The original [CPU failure analysis](../2026-11-13T14-26-59.485Z-performance-pg17-comparison/cpu-comparison-analysis.md) and its failed result remain authoritative for that run: set 2-2 C/B engine CPU was **1.1281583793502423**, against **1.1**. The later diagnostic did not reproduce that failure and cannot erase it.

All 18 profile hashes match [control-cpu-analysis-v1.json](control-cpu-analysis-v1.json), whose SHA-256 is `40f437e6dac0d8136fe2e4e5039af4ab8e0a062682804dcae89e0db620e67375`. Its result, outcome and original-result hash bindings also match the retained bytes. Additional input bindings checked here are:

| Input | SHA-256 |
| --- | --- |
| performance.jsonl | `55eaa776af342abf2f83106f97936e0e463dcee766f89d2b9c24f90b21bb178a` |
| performance-result.json | `3f79a5772ee3d3dd2be83c7e666bc1ca028fcb6493dcc9f0edd79bae1fb7fa1b` |
| outcome.json | `80a7eebba6f554187dc7cd3e4fc37b6c124774abd31aa7b02fe2f80e7c6aa3f6` |
| performance-frozen.json | `926f2dbba514fedd46a84d010514580edd0e40ab151e0364b9a735e8797b1082` |
| Original performance-result.json | `3276eb52fdef5c5254911bc64d0117494e632ecc27055d43c8cf0ce691e469cc` |

The individual profile hashes remain in the existing v1 file; no second profile inventory was created.

**Counting and caller reconstruction.** Each profile was handled separately. Its node IDs are unique, its `nodes.children` edges give each non-root node exactly one parent, node 1 is the sole root, every sampled ID resolves, and all nodes resolve to that root without a cycle. All 18 profiles have matching sample/delta lengths and nonnegative deltas. A node ID was never joined to a different profile. Self counts come from `samples`, not `hitCount`. Frames are aggregated by function name, URL and one-based declaration line; only the common `file:///opt/pqe/` URL prefix is removed. Script ID and column are not aggregation keys. Blank-URL generated functions can therefore remain ambiguous.

A self-sample belongs to its leaf frame. An inclusive frame/category count includes a sample once if that frame/category appears anywhere on its reconstructed chain; recursion is deduplicated. Caller contexts retain the complete root-to-first-category chain. A second view groups that chain by its nearest preceding project frame. Inclusive categories overlap, so their columns must not be added. Only saved synchronous parent edges are used; missing async callers, elided frames and inlining are not reconstructed speculatively. Lines below refer to the compiled URLs retained in the profile, rather than TypeScript source lines.

There are 201,503 samples in total, of which 27,435 have a leaf other than `(idle)`. Non-idle includes `(program)` and GC, so it is not a count of business execution alone. Sampling was requested every 5,000 microseconds, but neither a count nor a sum of `timeDeltas` is process CPU time. Those deltas include wall time between observations, scheduling and unavailable stack periods. No sample-to-CPU conversion, duration-of-GC estimate or sample-based acceptance calculation is made here.

The full per-window self counts follow in chronological order. Position is the window's position within its B/C/D triplet; duration covers the whole profile, including surrounding quiescence. `bounded` means all functions in bounded-json.js, `zod` means all URLs beneath node_modules/zod, and `timers` combines node:timers and node:internal/timers.

| Window | Position | Profile s | Samples | Non-idle | bounded | Zod | pg-pool | coalescer | timers | GC |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1-1 B | 1 | 62.186 | 10656 | 1525 | 30 | 212 | 83 | 145 | 114 | 36 |
| 1-1 C | 2 | 62.180 | 10985 | 1614 | 67 | 261 | 104 | 73 | 93 | 45 |
| 1-1 D | 3 | 62.335 | 11374 | 1560 | 48 | 274 | 71 | 66 | 87 | 53 |
| 1-2 C | 1 | 62.383 | 11446 | 1469 | 58 | 263 | 69 | 71 | 79 | 48 |
| 1-2 D | 2 | 62.572 | 11658 | 1570 | 53 | 286 | 55 | 28 | 72 | 62 |
| 1-2 B | 3 | 62.553 | 11394 | 1350 | 40 | 222 | 89 | 63 | 73 | 44 |
| 1-3 D | 1 | 62.622 | 11665 | 1684 | 94 | 312 | 69 | 38 | 62 | 91 |
| 1-3 B | 2 | 62.736 | 11037 | 1416 | 53 | 240 | 101 | 80 | 74 | 40 |
| 1-3 C | 3 | 62.771 | 11036 | 1669 | 68 | 289 | 93 | 82 | 103 | 36 |
| 2-1 B | 1 | 62.933 | 10894 | 1448 | 37 | 260 | 137 | 63 | 91 | 39 |
| 2-1 C | 2 | 63.033 | 11101 | 1548 | 71 | 236 | 92 | 86 | 99 | 48 |
| 2-1 D | 3 | 63.145 | 11419 | 1676 | 66 | 314 | 83 | 64 | 86 | 67 |
| 2-2 C | 1 | 63.202 | 11182 | 1532 | 54 | 245 | 95 | 85 | 95 | 47 |
| 2-2 D | 2 | 63.373 | 11437 | 1509 | 52 | 294 | 54 | 64 | 72 | 61 |
| 2-2 B | 3 | 63.233 | 10839 | 1446 | 44 | 206 | 102 | 102 | 125 | 33 |
| 2-3 D | 1 | 63.352 | 11428 | 1509 | 65 | 256 | 60 | 75 | 105 | 54 |
| 2-3 B | 2 | 63.397 | 10792 | 1468 | 36 | 212 | 113 | 96 | 93 | 43 |
| 2-3 C | 3 | 63.629 | 11160 | 1442 | 49 | 200 | 73 | 85 | 105 | 40 |

The B/C/D totals and B/C non-idle shares put the absolute differences in context:

| Category | B self | C self | D self | B / C inclusive | B self share | C self share |
| --- | --- | --- | --- | --- | --- | --- |
| bounded | 240 | 367 | 378 | 240 / 367 | 2.774% | 3.957% |
| zod | 1352 | 1494 | 1736 | 1528 / 1679 | 15.625% | 16.110% |
| pool | 625 | 526 | 392 | 1041 / 907 | 7.223% | 5.672% |
| coalescer | 549 | 482 | 335 | 2030 / 1851 | 6.345% | 5.197% |
| timers | 570 | 574 | 484 | 1229 / 1127 | 6.587% | 6.189% |
| gc | 235 | 264 | 388 | 235 / 264 | 2.716% | 2.847% |
| program | 668 | 769 | 523 | 668 / 769 | 7.720% | 8.292% |

B/C/D non-idle totals are 8,653 / 9,274 / 9,508. Their measured coordinator CPU totals are 39,845,710 / 43,352,605 / 51,855,813 microseconds. These are separate measurements. D has materially higher process CPU than C, while its non-idle sample count is only slightly higher; in 1-1, D even has fewer non-idle samples than C. A sample ratio cannot be substituted for a process-CPU ratio. The collector's own recorded CPU totals are 79,710 / 79,363 / 80,969 microseconds. The collector is a separate process sharing the coordinator cgroup; its resource competition and the inspector's work inside the coordinator remain instrumentation effects. Subtracting collector CPU would not remove inspector overhead or transform samples into uninstrumented measurements.

For all six pairs, the retained per-process CPU deltas show C above B in the coordinator. The release calculation includes workers plus coordinator, and every diagnostic engine ratio remains below the unchanged 1.1 limit:

| Set | Order | B control CPU us | C control CPU us | C−B control us | C/B control | C/B engine |
| --- | --- | --- | --- | --- | --- | --- |
| 1-1 | B/C/D | 7036658 | 7554252 | +517594 | 1.073557 | 1.010725 |
| 1-2 | C/D/B | 6559148 | 7502577 | +943429 | 1.143834 | 1.070872 |
| 1-3 | D/B/C | 7075526 | 7516137 | +440611 | 1.062273 | 0.998994 |
| 2-1 | B/C/D | 6577127 | 7398305 | +821178 | 1.124854 | 1.040951 |
| 2-2 | C/D/B | 6179346 | 6750475 | +571129 | 1.092425 | 1.017040 |
| 2-3 | D/B/C | 6417905 | 6630859 | +212954 | 1.033181 | 0.968833 |

The same order does not give a fixed excess: C/D/B yields coordinator gaps of 943,429 and 571,129 us; B/C/D gives 517,594 and 821,178 us. Coordinator CPU also decreases over the later block, particularly C's last two windows. Rotation reduces one simple order confound but does not independently randomize elapsed time, optimization state, heap state, scheduling, or request cadence. The data establish variation plus a persistent coordinator C excess in this instrumented run; they do not identify its mechanism or an order effect.

**Bounded JSON parsing.** The often-cited B 240 / C 367 values are file-wide self counts, not self counts of the exported function alone. The function breakdown is:

| Frame | B self | C self | D self |
| --- | --- | --- | --- |
| value@dist/shared/application/bounded-json.js:36 | 133 | 186 | 204 |
| parseBoundedJson@dist/shared/application/bounded-json.js:2 | 49 | 92 | 82 |
| string@dist/shared/application/bounded-json.js:21 | 40 | 62 | 62 |
| whitespace@dist/shared/application/bounded-json.js:16 | 18 | 27 | 30 |

The dominant saved chain is:

`(root) → processTicksAndRejections@node:internal/process/task_queues:72 → runMicrotasks → readBody@dist/execution/presentation/node/control-server.js:56 → parseBoundedJson@dist/shared/application/bounded-json.js:2`.

Its inclusive counts by set 1-1, 1-2, 1-3, 2-1, 2-2, 2-3 are B **30, 40, 51, 36, 44, 36** and C **67, 58, 66, 71, 54, 49**, totals **237 / 365**; D totals 374. The remaining 3 B / 2 C / 4 D bounded-file samples have a saved `value` entry beneath runMicrotasks without readBody or parseBoundedJson visible. That limited missing context was retained rather than filled in. The parser does not have sampled descendants outside its own file in these profiles, so its category-inclusive and file-wide self totals coincide.

File-wide C−B differences are **+37, +18, +15, +34, +10, +13**: positive in all six pairs, including both orientations of B versus C in time. This is the clearest stable category association. Its pooled non-idle share rises from 2.774% to 3.957%, and C's raw count is 52.917% higher. It is still a small fraction of the captured non-idle stacks, and the frames all belong to common control-request parsing. [ControlServer.readBody](../../../../src/execution/presentation/node/control-server.ts) uses this parser for bounded, duplicate-key-aware JSON; [bounded-json.ts](../../../../src/shared/application/bounded-json.ts) then performs the final JSON.parse. The source inspection explains the saved caller relationship, not the C/B difference. Samples do not measure parser invocation counts, input bytes/shape, or CPU per parse. The original matched business/metadata-call counts cannot establish equal parser cost or sampling phase in this later run.

**Zod.** File-family self counts rise by 142 (1,352 → 1,494), but per-pair differences are **+49, +41, +49, −24, +39, −12**. Whole-family inclusive counts are 1,528 / 1,679. Two individual frames have positive self-count differences in every pair: `inst._zod.run@node_modules/zod/v4/core/schemas.js:97` is **164 / 217** (differences +15, +3, +7, +13, +7, +8), and `inst._zod.check@node_modules/zod/v4/core/checks.js:362` is **34 / 65** (+4, +2, +6, +5, +8, +6). Neither establishes a universal increase across Zod callers.

Selected nearest project callers before the first Zod frame show why a single pooled Zod hotspot is insufficient. These are inclusive sample counts, once per sample for that category, not function-call counts; the selected rows do not exhaust Zod:

| Saved nearest project caller | B | C | D |
| --- | --- | --- | --- |
| DatabaseQueryObservation@dist/shared/infrastructure/database-query-observation.js:90 | 602 | 587 | 595 |
| parseEnvelope@dist/execution/presentation/node/control-server.js:29 | 170 | 189 | 263 |
| snapshot@dist/execution/presentation/node/control-response-milestones.js:137 | 89 | 104 | 128 |
| operation@dist/execution/presentation/node/control-admission-diagnostic.js:57 | 64 | 89 | 110 |
| parseControlTaskBudget@dist/execution/infrastructure/http/control-budget.js:21 | 71 | 95 | 91 |
| #handle@dist/execution/presentation/node/control-server.js:139 | 57 | 100 | 91 |
| parseDatabaseQueryObservation@dist/shared/infrastructure/database-query-observation.js:60 | 56 | 58 | 102 |
| response@dist/execution/presentation/node/control-admission-diagnostic.js:75 | 65 | 71 | 60 |

The largest group, DatabaseQueryObservation constructor/schema work beneath `#autocommitQuery`, is slightly lower in C. Its number/int/safeParse subcontexts also vary across windows. Envelope parsing, budget parsing and admission/milestone validation show some C increases. These common validation and observation paths are useful attribution targets, but the evidence does not justify blaming Zod globally or removing validation.

**pg-pool, coalescing and timers.** pg-pool self counts fall **625 → 526**, inclusive **1,041 → 907**; self differences by pair are **+21, −20, −8, −45, −7, −40**. Its `connect:190` self frame alone rises slightly (151 → 158), while `cb:36` falls 127 → 98, `_pulseQueue:127` falls 118 → 107, and the anonymous `index.js:203` leaf falls 107 → 79. There is no stable whole-pool excess in C.

The major pool continuation context `processTicksAndRejections → <anonymous>@node_modules/pg-pool/index.js:203` has inclusive B **52, 98, 92, 147, 95, 97**, C **98, 77, 98, 102, 84, 65**. A separate acquisition chain is `<anonymous>@control-write-coalescer.js:109 → #writes@postgres-store.js:177 → #executeWrites:834 → #autocommitQuery:888 → connect@fenced-pool.js:94 → connect@pg-pool/index.js:190`; its B counts are **41, 44, 40, 52, 74, 80**, C **63, 36, 54, 38, 51, 42**. Caller context separates acquisition from driver callbacks; combining them into one hot frame would hide the changing directions.

Coalescer self counts fall **549 → 482**, inclusive **2,030 → 1,851**. Self differences are **−72, +8, +2, +23, −17, −11**; `#flush:91` alone is 266 / 243. The timer-entry chain `processTimers:526 → listOnTimeout:546 → <anonymous>@control-write-coalescer.js:88` has inclusive B **238, 53, 93, 81, 154, 111**, C **85, 85, 109, 105, 116, 138**. The first B window dominates its negative aggregate difference. The async executor entry at coalescer.js:109 has B **196, 133, 145, 145, 192, 214**, C **174, 100, 165, 147, 154, 142**. Preparation/response interpretation beneath postgres-store.js:870 → coalescer.js:75 moves oppositely, 120 / 149 inclusive. None of these is a consistent C-only coalescer regression.

Combined timer self counts are nearly flat **570 / 574**, inclusive **1,229 / 1,127**. Self differences **−21, +6, +29, +8, −30, +12** change sign. Within them, `unenroll@node:timers:71` is 208 / 233, whereas `processTimers@node:internal/timers:526` is 79 / 53. The full processTimers-entry subtrees have B **286, 83, 119, 117, 213, 161**, C **123, 113, 145, 134, 154, 180**, including coalescer descendants. The [coalescer source](../../../../src/execution/infrastructure/coordination/control-write-coalescer.ts) has both a same-scope immediate flush and a one-millisecond fallback timer. Different scheduling/batching is a possible explanation for redistribution between these paths; the profiles do not measure the batch mix or prove that explanation. Timer samples are not counts of timers or deadline expirations.

Three exact leaf chains, aggregated by the requested function/URL/line identity, have C above B in **every** pair:

| Leaf / context described below | B by set | C by set | B total | C total |
| --- | --- | --- | --- | --- |
| writev | 28, 38, 35, 38, 28, 32 | 50, 50, 41, 42, 46, 34 | 199 | 263 |
| _addHeaderLine@node:_http_incoming:405 | 8, 7, 5, 12, 8, 8 | 13, 11, 16, 18, 12, 12 | 48 | 82 |
| value@dist/shared/application/bounded-json.js:36 | 1, 3, 2, 1, 5, 3 | 2, 6, 13, 7, 6, 6 | 15 | 40 |

The first is the common SQL submission chain `(root) → processTicksAndRejections:72 → runMicrotasks → #autocommitQuery@postgres-store.js:888 → query@pg/lib/client.js:668 → _pulseQueryQueue:616 → submit@pg/lib/query.js:152 → Writable.uncork@node:internal/streams/writable:518 → clearBuffer:742 → doWrite:585 → Socket._writev@node:net:1031 → Socket._writeGeneric:994 → writevGeneric@node:internal/stream_base_commons:121 → writev`. All writev self contexts combined are 438 / 478, with mixed pair differences **+19, +17, +4, −16, +25, −9**. The consistent SQL continuation is therefore more specific than the generic writev frame. It neither measures PostgreSQL server CPU nor proves extra SQL statements, writes, retries, or pool operations.

The second is `(root) → parserOnHeadersComplete@node:_http_common:77 → parserOnIncoming@node:_http_server:1100 → get@node:_http_incoming:113 → _addHeaderLine@node:_http_incoming:405`. The third is the dominant readBody/parser chain above followed by two recursive `value@bounded-json.js:36` frames. These are stable C-associated differences in shared infrastructure, rather than unique C code. Among the 512 exact sampled leaf chains absent from B, the largest has only seven C samples, distributed **2, 2, 0, 2, 0, 1**; none occurs in all six C windows. Absence from B's statistical samples is not proof that B cannot execute a chain. Generated/anonymous frames and missing async edges also limit exclusivity claims.

**GC, compiler states and temporal variation.** GC has 235 / 264 self samples, per-pair differences **+9, +4, −4, +9, +14, −3**. The largest individual GC sample count is D 1-3 (91); C 2-2 has 47. The saved GC pseudo-frame is directly beneath the root, so it supplies no allocating caller chain. Only `(root)`, `(idle)`, `(program)` and `(garbage collector)` special frames occur in the nodes; no `(compiler)` frame is present. This does not exclude compilation, deoptimization, concurrent GC, or native work. `(program)` increases 668 → 769 with pair differences **−31, +19, +52, +46, +4, +11**, but it cannot be relabelled compiler CPU. Active coordinator GC durations and JIT/deoptimization events were not retained in these files. Explicit worker heap-collection events outside measured traffic do not supply them.

The following bins use **elapsed time from each profile's own start**, computed from cumulative timeDeltas. Each cell is B / C. They are not claimed to be exact active-load halves; in particular, the ≥60-second bin still overlaps the small final part of offered traffic as well as settlement/quiescence. No samples were dropped from the whole-profile totals.

| Set | Non-idle <30 s | Non-idle 30–60 s | Non-idle ≥60 s | bounded <30 s | bounded 30–60 s |
| --- | --- | --- | --- | --- | --- |
| 1-1 | 774 / 803 | 742 / 805 | 9 / 6 | 9 / 26 | 21 / 41 |
| 1-2 | 653 / 750 | 694 / 712 | 3 / 7 | 20 / 31 | 20 / 27 |
| 1-3 | 667 / 839 | 748 / 827 | 1 / 3 | 24 / 36 | 29 / 31 |
| 2-1 | 723 / 746 | 721 / 795 | 4 / 7 | 17 / 37 | 20 / 34 |
| 2-2 | 726 / 756 | 714 / 761 | 6 / 15 | 23 / 20 | 20 / 34 |
| 2-3 | 724 / 719 | 730 / 708 | 14 / 15 | 22 / 20 | 13 / 29 |

The parser excess is already present in the first bin in the first four pairs, while the last two pairs have small first-bin deficits and second-bin excesses. Non-idle C−B differences in the second bin are **+63, +18, +79, +74, +47, −22**, so there is no universal late-window surge. These bins are descriptive sample distributions, not six additional CPU acceptance tests.

An independent temporal view uses only host-journal monotonic sample timestamps and retained cumulative coordinator CPU counters. For each offered-load start, the nearest samples to +0, +30 and +60 seconds are 5.832–16.023 ms after their requested locations. Subtracting their user+system counters yields these approximate **C−B coordinator CPU** differences. The complete-window CPU calculation remains unchanged.

| Set | Approx. first 30 s C−B CPU us | Approx. second 30 s C−B CPU us |
| --- | --- | --- |
| 1-1 | 147603 | 365298 |
| 1-2 | 582049 | 362153 |
| 1-3 | 387386 | 48250 |
| 2-1 | 395019 | 425386 |
| 2-2 | 340760 | 233204 |
| 2-3 | 75957 | 148690 |

For diagnostic 2-2 the second-half coordinator difference is +233,204 us, with +340,760 us in the first half. It does not show the original run's striking late engine-CPU growth. Components and sample origins differ, so those numbers must not be equated to the original engine-half totals. At the directly comparable whole-window scope, original 2-2 had coordinator/worker gaps **+1,633,730 / +1,065,728 us**; diagnostic 2-2 has **+571,129 / −202,313 us**, engine gap **+368,816 us**, C/B **1.017040263314242**. The diagnostic retains a smaller common coordinator C excess while lacking the original worker increase and gate failure. It supplies no historical stack or causal proof for the original +2,699,458-us engine gap.

**Clock suitability for active-window cropping.** The host's active_window_start/end use the driver process's performance.now(). CDP startTime/endTime are coordinator/VM monotonic microseconds, and the collector's monotonicMs is relative to its own newly launched process. No saved common epoch or calibrated offset binds these three origins. The ready event provides a causal ordering: Profiler.start has completed before the host records ready; workload starts afterward, and capture finishes after the window returns through settlement/quiescence. This establishes coverage, not a precise conversion.

The wall-clock fields are demonstrably unsuitable as an exact bridge. In **all 18** windows, host ready.wallMs is **54–160 ms earlier** than the collector's preceding startRequestedAtUnixMs, and **81–185 ms earlier** than its already-emitted control_cpu_started.wallMs. For 1-1 B: ready is 1794584250084; collector request is 1794584250138 and completion is 1794584250165. These events are ordered oppositely by their nominal Unix timestamps. Between 2-3 D and 2-3 B, host ready.wallMs−ready.monotonicMs changes by about **−88.694 ms**. The collector startRequestedAtUnixMs−CDP startTime/1000 stays within a roughly one-millisecond range over all 18 captures. This describes recorded clock disagreement; it does not identify a clock owner or authorize a clock-policy change.

Host active start is 69.886–202.756 ms after the host ready event. The empirical value CDP startTime/1000−host ready.monotonicMs ranges from **78,653,423.289 to 78,653,426.822 ms**. Its narrow range is consistent with different monotonic origins plus a variable handshake delay, but fitting that offset would assume the missing one-way timing relationship. Whole-profile and collector wrapper durations agree to within a millisecond, which establishes compatible duration scales rather than a shared epoch. Exact active-start/end clipping, clock-corrected stack CPU, or a precise start-plus-30-second stack comparison cannot be recovered from these records. The report therefore keeps full profiles and explicitly labelled profile-relative bins.

The original failure analysis already checked gate arithmetic, component deltas, matched B/C business/metadata calls and cleanup. Those checks were reused rather than repeated over the entire old journal. Their scope does not fill the missing diagnostic clock bridge, parser input measurements, allocation/JIT attribution, or uninstrumented failure stacks. Sampling interval and periodic load can also interact; no IID assumption, p-value or significance claim is made from these correlated counts.

**Concrete continuation for the main owner.** No source edit is justified by this report. The precise unresolved question is: when the **actual workers-plus-coordinator CPU ratio** increases, does a workload-aligned coordinator CPU increase occur in the shared readBody/parser, envelope/budget validation, or SQL submission paths, and does it coincide with GC/compiler/runtime work? The missing observation is that co-occurrence, rather than another clean ratio or a larger pooled sample total.

Before any further runtime action, the main owner should make the timing observable concrete in its existing failed-scenario repair plan: retain bounded same-VM monotonic markers for offered-load start/end and the midpoint, with an independently checked CDP-to-marker mapping and synchronization uncertainty, alongside the original process CPU samples. For the existing parser lead, bounded aggregates of actual command type/count and input-byte/shape distribution would distinguish more parsing work from sampling/cadence effects without retaining bodies. If a coordinator CPU increase remains unattributed, bounded active coordinator GC/JIT events are the missing evidence for those hypotheses. These are proposed observations, not a request to remove bounds or validation.

The least expanded faithful runtime proposal is one predeclared diagnostic of the already failed comparison scenario, retaining the original warmup, 60-second window workloads/order, rate, resources, deadlines, exact target/artifacts and 1.1 gate, with the above synchronization/attribution and a finite stop rule. It must be reviewed by the main owner within its existing authority before execution; this analytical delegation launches or authorizes none of it. A failure must stop new offered load under the original rule; neither a failure nor a clean result permits repetitions until a desired ratio appears. No new target, witness, release acceptance, external action or additional reviewer is implied. A future clean diagnostic would still not repair the historical failure. Final source correction, exact candidate review, unchanged qualification and both uninterrupted two-hour PRO soaks remain separate main-owner gates.

The following standalone Python fragment reproduces parent reconstruction, frame/category/caller aggregations, per-profile bins, the clock checks, shared-stack consistency and the host-sample CPU halves. It reads only the retained files and uses the standard library; output goes to stdout. The complete retained deltas and category totals, not weighted wall-time CPU estimates, are its units.

```python
from pathlib import Path
from collections import Counter, defaultdict
from functools import lru_cache
import hashlib, json

D = Path('/Users/Vacho_Aivazov/Documents/pqe/docs/evidence/pro/'
         '2026-11-13T15-35-05.203Z-performance-pg17-comparison')
V = json.loads((D / 'control-cpu-analysis-v1.json').read_text())
P = {}
def add(m, k, n=1):
    m[k] += n

def frame(n):
    f = n['callFrame']
    return (f['functionName'] or '<anonymous>',
            f['url'].removeprefix('file:///opt/pqe/'), f['lineNumber'] + 1)

def categories(f):
    name, url, _ = f
    checks = {
        'bounded': url == 'dist/shared/application/bounded-json.js',
        'zod': url.startswith('node_modules/zod/'),
        'pool': url == 'node_modules/pg-pool/index.js',
        'coalescer': url.endswith('/control-write-coalescer.js'),
        'timers': url in ('node:timers', 'node:internal/timers'),
        'gc': name == '(garbage collector)', 'compiler': name == '(compiler)',
        'program': name == '(program)', 'idle': name == '(idle)',
    }
    return {k for k, value in checks.items() if value}

for file in sorted(D.glob('control-cpu-comparison-*.jsonl')):
    raw = file.read_bytes()
    rows = [json.loads(line) for line in raw.splitlines()]
    ident = file.name[len('control-cpu-'):-6]
    assert hashlib.sha256(raw).hexdigest() == V['profiles'][ident]['sha256']
    profile = next(r['profile'] for r in rows if 'profile' in r)
    nodes = {n['id']: n for n in profile['nodes']}
    assert len(nodes) == len(profile['nodes'])
    parent = {}
    for n in nodes.values():
        for child in n.get('children', []):
            assert child in nodes and child not in parent
            parent[child] = n['id']
    assert set(nodes) - set(parent) == {1}
    @lru_cache(None)
    def chain(i):
        return (chain(parent[i]) if i in parent else ()) + (frame(nodes[i]),)
    for i in nodes:
        chain(i)
    q = dict(profile=profile, rows=rows, self=Counter(), inclusive=Counter(),
             stack=Counter(), cat=Counter(), inc=Counter(), ctx=defaultdict(Counter),
             anchor=defaultdict(Counter), bins=[Counter() for _ in range(3)])
    assert len(profile['samples']) == len(profile['timeDeltas'])
    t = 0
    for i, dt in zip(profile['samples'], profile['timeDeltas']):
        assert i in nodes and dt >= 0
        t += dt
        stack = chain(i)
        leaf = stack[-1]
        q['self'][leaf] += 1
        q['stack'][stack] += 1
        q['inclusive'].update(set(stack))  # recursion counted once per sample
        q['cat'].update(categories(leaf))
        slot = 0 if t < 30_000_000 else 1 if t < 60_000_000 else 2
        q['bins'][slot].update(categories(leaf))
        q['bins'][slot]['nonIdle'] += leaf[0] != '(idle)'
        first = {}
        for j, f in enumerate(stack):
            for c in categories(f):
                first.setdefault(c, j)
        for c, j in first.items():
            q['inc'][c] += 1
            q['ctx'][c][stack[:j+1]] += 1
            callers = [f for f in stack[:j] if f[1].startswith('dist/')]
            q['anchor'][c][callers[-1] if callers else ('[no project caller]', '', 0)] += 1
    q['nonIdle'] = len(profile['samples']) - q['cat']['idle']
    P[ident] = q
assert len(P) == 18

E = defaultdict(dict)
S = []
with (D / 'performance.jsonl').open() as stream:
    for line_no, line in enumerate(stream, 1):
        r = json.loads(line)
        kind = r['type']
        if kind in ('active_window_start', 'active_window_end',
                    'control_cpu_capture_ready', 'window_summary'):
            E[kind][r.get('window', r.get('id'))] = dict(r, line=line_no)
        if kind == 'sample':
            S.append((r['monotonicMs'], r['components']['control']['process']['cpu'], line_no))

def query(s, v):
    return P[f'comparison-mixed-{s}-{v}']
def aggregate(v, field):
    total = Counter()
    for ident, q in P.items():
        if ident.endswith('-' + v):
            total.update(q[field])
    return total

def cpu(s):
    return s[1]['user'] + s[1]['system']

for ident, q in sorted(P.items()):
    ready = E['control_cpu_capture_ready'][ident]
    start = next(r for r in q['rows'] if r['type'] == 'control_cpu_started')
    print('PROFILE', ident, q['nonIdle'], dict(q['cat']), dict(q['inc']),
          'bins', [dict(b) for b in q['bins']],
          'ready-minus-start-wall-ms', ready['wallMs'] - start['wallMs'],
          'profile-start-minus-host-ready-ms', q['profile']['startTime']/1000 - ready['monotonicMs'])
    begin = E['active_window_start'][ident]['monotonicMs']
    near = [min(S, key=lambda x: abs(x[0] - begin - d)) for d in (0, 30000, 60000)]
    print('CPU_HALVES', ident, cpu(near[1])-cpu(near[0]), cpu(near[2])-cpu(near[1]),
          'sample-lines', [s[2] for s in near])

for v in 'BCD':
    print('TOTAL', v, dict(aggregate(v, 'cat')))
    for c in ('bounded', 'zod', 'pool', 'coalescer', 'timers'):
        context = Counter()
        anchor = Counter()
        for ident, q in P.items():
            if ident.endswith('-' + v):
                context.update(q['ctx'][c])
                anchor.update(q['anchor'][c])
        print('CALLER', v, c, context.most_common(5), 'ANCHOR', anchor.most_common(9))
B, C = aggregate('B', 'stack'), aggregate('C', 'stack')
sets = ('1-1', '1-2', '1-3', '2-1', '2-2', '2-3')
print('C_ONLY_ALL_SIX', sum(k not in B and all(query(s, 'C')['stack'][k] > 0 for s in sets) for k in C))
for k, n in C.most_common():
    if all(query(s, 'C')['stack'][k] > query(s, 'B')['stack'][k] for s in sets):
        print('CONSISTENT_SHARED_EXCESS', k, [query(s, 'B')['stack'][k] for s in sets],
              [query(s, 'C')['stack'][k] for s in sets])
```
