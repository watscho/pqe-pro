# Frozen local performance qualification

Profile: pg17. Mode: skew. Result: passed.

| Window | Offered | Attempts | Drops | Full | Cancellation intent | Cancellation fired | Active seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| warmup | 3600 | 3600 | 0 | 3600 | 0 | 0 | 120.001 |
| tenant-skew-90-percent | 3600 | 3600 | 0 | 3118 | 1080 | 482 | 120.001 |

Raw evidence: performance.jsonl. Frozen input/profile/threshold contract: performance-frozen.json. Detailed bounded cohorts/comparisons and violations: performance-result.json.

Browser latency is validated DOM commit, not paint/image readiness. Engine CPU includes the three worker processes and the compiled coordinator; provider CPU is reported separately. Generators, browser and observers are excluded. CPU per attempt is reported only for isolated variant windows. Cancellation intent, timer firing, actual outcome and transport-close result remain distinct. Only a native AbortError after an observed abort is an aborted transport close; other close failures fail the gate. No active-window forced GC, threshold relaxation, automatic debt reconciliation or business retry is performed.

This is only the declared frozen local reference profile; deployment-specific infrastructure/providers remain outside certification.

Violations: none recorded.
