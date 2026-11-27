# Coordinator CPU attribution diagnostic

Profile: pg17. Mode: comparison. Result: diagnostic_passed.

| Window | Offered | Attempts | Drops | Full | Cancellation intent | Cancellation fired | Active seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| warmup | 3600 | 3600 | 0 | 3600 | 0 | 0 | 120.003 |
| comparison-mixed-1-1-B | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.000 |
| comparison-mixed-1-1-C | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-1-1-D | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-1-2-C | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-1-2-D | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-1-2-B | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.000 |
| comparison-mixed-1-3-D | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-1-3-B | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.002 |
| comparison-mixed-1-3-C | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-1-B | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-1-C | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.000 |
| comparison-mixed-2-1-D | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-2-C | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-2-D | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-2-B | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-3-D | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-3-B | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.001 |
| comparison-mixed-2-3-C | 1800 | 1800 | 0 | 1800 | 0 | 0 | 60.000 |

Raw evidence: performance.jsonl. Frozen input/profile/threshold contract: performance-frozen.json. Detailed bounded cohorts/comparisons and violations: performance-result.json.

Browser latency is validated DOM commit, not paint/image readiness. Engine CPU includes the three worker processes and the compiled coordinator; provider CPU is reported separately. Generators, browser and observers are excluded. CPU per attempt is reported only for isolated variant windows. Cancellation intent, timer firing, actual outcome and transport-close result remain distinct. Only a native AbortError after an observed abort is an aborted transport close; other close failures fail the gate. No active-window forced GC, threshold relaxation, automatic debt reconciliation or business retry is performed.

This instrumented coordinator CPU diagnostic cannot certify a comparison, release gate or soak. GC VM-state samples are not total GC duration.

Violations: none recorded.
