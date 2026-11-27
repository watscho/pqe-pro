# Failed-window process CPU analysis

Scope: analysis of existing immutable journals only. This is neither qualification evidence nor proof of a repaired cause. No runtime, tests or production change was made.

The original comparison failed its unchanged per-triple 1.1 engine CPU gate at C/B = 1.12815837935. The later instrumented comparison did not reproduce that failure. Both outcomes remain separate.

## Method

For each selected active window, choose the retained samples nearest 0, 30 and 59 seconds after its host-monotonic start. Compute each process CPU user+system delta divided by the actual elapsed host-monotonic interval. These are sampled interior intervals, not the exact acceptance boundaries; there is no interpolation. Three worker generations remain individually ordered as recorded. Provider CPU is a useful separate observation and is excluded from the acceptance engine total.

| Run / window | Process | First interval CPU µs/s | Second interval CPU µs/s | Second / first |
| --- | --- | ---: | ---: | ---: |
| original 2-2-C | control | 105518.90 | 136540.56 | 1.293991 |
| original 2-2-C | worker 1 | 85052.31 | 99141.69 | 1.165656 |
| original 2-2-C | worker 2 | 83168.97 | 98462.18 | 1.183881 |
| original 2-2-C | worker 3 | 83787.11 | 100082.33 | 1.194484 |
| original 2-2-C | provider | 15476.17 | 18223.66 | 1.177530 |
| original 2-2-B | control | 93358.89 | 93936.28 | 1.006185 |
| original 2-2-B | worker 1 | 85220.56 | 86937.34 | 1.020145 |
| original 2-2-B | worker 2 | 85126.96 | 84732.06 | 0.995361 |
| original 2-2-B | worker 3 | 85237.56 | 85758.21 | 1.006108 |
| original 2-2-B | provider | 15468.52 | 15649.95 | 1.011729 |
| diagnostic 2-2-C | control | 114581.82 | 108858.25 | 0.950048 |
| diagnostic 2-2-C | worker 1 | 85952.76 | 82333.11 | 0.957888 |
| diagnostic 2-2-C | worker 2 | 85570.56 | 83027.68 | 0.970283 |
| diagnostic 2-2-C | worker 3 | 86392.73 | 83315.14 | 0.964377 |
| diagnostic 2-2-C | provider | 16361.27 | 15419.84 | 0.942460 |

### Actual boundaries

- original 2-2-C: sample offsets 0.011610s, 30.010889s, 59.008134s; interval durations 29.999279s / 28.997245s; provider calls/s 15.000360 / 15.001425.
- original 2-2-B: sample offsets 0.007728s, 30.007367s, 59.006876s; interval durations 29.999639s / 28.999509s; provider calls/s 15.000180 / 15.000254.
- diagnostic 2-2-C: sample offsets 0.007420s, 30.007178s, 59.006303s; interval durations 29.999758s / 28.999125s; provider calls/s 15.000121 / 15.000453.

## Findings and limits

The failed C window has a simultaneous increase in coordinator, all three worker and provider process CPU rates in its second sampled interval, with approximately 15 provider business calls/s throughout. The original B window is much steadier. This adds a concrete cross-process observation to the earlier aggregate C/B analysis; it does not identify a cause. The raw original C samples also retain approximately 10 authorization/root calls/s and 100 control attempts/s per worker in both intervals. A higher offered/business rate does not explain this particular transition.

A common runtime/host influence is now a hypothesis worth distinguishing from command scheduling and batching. Correlation across processes cannot prove CPU-frequency, scheduler, VM, GC, JIT, TLS or coalescer attribution. The original journal has no active host/cgroup series or CPU stacks; it cannot establish one of those explanations retrospectively. Heap samples cannot supply missing GC duration. The diagnostic inspector changes observation conditions, so its successful gate cannot clear the original failure.

Before any new runtime action, integrate the parallel saved-profile and static B/C-path reports. Prefer existing observables; retain command/coalescer counters already produced by the runtime if a new bounded capture becomes necessary. Any additional diagnostic must specify the missing discriminating observation and a finite decision, preserve the original workload/gates, and remain separate from final acceptance. No automatic repeated diagnostic or speculative production patch is justified by this report.

## Input bindings

- `docs/evidence/pro/2026-11-13T14-26-59.485Z-performance-pg17-comparison/performance.jsonl`: SHA-256 `20763f78bcc7a81c660f94418718311289bebf2e383801cac85d27fa5c97c361`.
- `docs/evidence/pro/2026-11-13T15-35-05.203Z-performance-pg17-comparison/performance.jsonl`: SHA-256 `55eaa776af342abf2f83106f97936e0e463dcee766f89d2b9c24f90b21bb178a`.

Reproduction outline: stream each journal; use `active_window_start.window` to associate subsequent `sample` records until `active_window_end`; retain `monotonicMs`, each worker `process.cpu`, `components.control.process.cpu`, `components.provider.process.cpu`, and `components.provider.local.businessCalls`; select nearest offsets 0/30/59 seconds; divide cumulative deltas by the selected samples' exact monotonic time differences. No total-profile sample weights enter these calculations.
