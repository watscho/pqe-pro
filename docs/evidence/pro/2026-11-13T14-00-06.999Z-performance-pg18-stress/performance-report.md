# Frozen local performance qualification

Profile: pg18. Mode: stress. Result: passed.

| Window | Offered | Attempts | Drops | Full | Cancellation intent | Cancellation fired | Active seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| warmup | 3600 | 3600 | 0 | 3600 | 0 | 0 | 120.001 |
| stress-15-1 | 900 | 900 | 0 | 778 | 270 | 122 | 60.001 |
| stress-15-2 | 900 | 900 | 0 | 780 | 270 | 120 | 60.003 |
| stress-15-3 | 900 | 900 | 0 | 779 | 270 | 121 | 60.000 |
| stress-30-1 | 1800 | 1800 | 0 | 1559 | 540 | 241 | 60.002 |
| stress-30-2 | 1800 | 1800 | 0 | 1560 | 540 | 240 | 60.002 |
| stress-30-3 | 1800 | 1800 | 0 | 1560 | 540 | 240 | 60.001 |
| stress-60-1 | 3600 | 3600 | 0 | 3061 | 1080 | 480 | 60.001 |
| stress-60-2 | 3600 | 3600 | 0 | 3052 | 1080 | 489 | 60.001 |
| stress-60-3 | 3600 | 3600 | 0 | 3048 | 1080 | 493 | 60.002 |
| stress-120-1 | 7200 | 7200 | 0 | 3915 | 2160 | 1058 | 60.000 |
| stress-120-2 | 7200 | 7200 | 0 | 3109 | 2160 | 1266 | 60.002 |
| stress-120-3 | 7200 | 7200 | 0 | 3234 | 2160 | 1213 | 60.002 |

Raw evidence: performance.jsonl. Frozen input/profile/threshold contract: performance-frozen.json. Detailed bounded cohorts/comparisons and violations: performance-result.json.

Browser latency is validated DOM commit, not paint/image readiness. Engine CPU includes the three worker processes and the compiled coordinator; provider CPU is reported separately. Generators, browser and observers are excluded. CPU per attempt is reported only for isolated variant windows. Cancellation intent, timer firing, actual outcome and transport-close result remain distinct. Only a native AbortError after an observed abort is an aborted transport close; other close failures fail the gate. No active-window forced GC, threshold relaxation, automatic debt reconciliation or business retry is performed.

This is only the declared frozen local reference profile; deployment-specific infrastructure/providers remain outside certification.

Violations: none recorded.
