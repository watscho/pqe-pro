# PG17 comparison host-tier observation

Result of the single bounded observation defined in [cpu-evidence-integration.md](../2026-11-13T15-35-05.203Z-performance-pg17-comparison/cpu-evidence-integration.md) and authorized through [reference-host-macos27-proposal-v2.json](../2026-11-12T18-12-14.000Z-m5-host-readiness/reference-host-macos27-proposal-v2.json). Diagnostic only. It does not clear the 13 November failure, which was recorded under macOS 26.7.2, and it is not release evidence.

## Answer to the declared question

When guest CPU per unit of work shifted, the VM executed nearly the same number of instructions with more cycles per instruction and a lower share of cycles on the upper core tier. The shifts follow the CPU use of other host applications, chiefly the Codex desktop application. The declared decision branch is the first one: the repair is a host condition for measurement intervals, not a source change.

## Run

| Fact | Value |
| --- | --- |
| Run | `987cc5c6-a74b-4145-80b5-6bef4fd4b371`, 2026-11-28 05:06:46–05:27:57 UTC |
| Command | `node tests/pro/run.mjs performance-pg17-comparison`, `candidate-20261112-m5-rc12`, rc12 image manifest `5b372f30…`, project nginx 1.29.8 |
| Source | 863 members, binding `7d4ac82944af5bbb6010fce27d1268ddcec163c34219542f64a1510913d0da8d`; differs from 878bf402 only in the M5 host memory check and its contract test |
| Artifacts | Worker `ecc283a4`, control `e78acb2b`, provider `8613e9f1`, package `145ac078`: identical to 13 November |
| Browser | Chromium 156.0.8078.4 `f842f52e`, whole bundle verified before and after |
| Host | macOS 27.2.1 (26B131), AC power for the whole run, VM boot `629ef9bf-e9ea-4aa9-b9c4-7401b41e9d4e` |
| Outcome | Passed. 36,000 full responses, zero drops, no violation, empty source drift, cleanup without failures, no retained guard |
| Observer | `host-cpu-observer.jsonl`, SHA-256 `a07ce9232020c03afabce49fc6f71b320f19718bfad8e0f14994ba66ee8f7582`, 1,281 one-second ticks; script `host-cpu-observer.py` |

## Gate values of this run

| Set | Order | Provider C/B | Workers C/B | Coordinator C/B | Engine C/B |
| --- | --- | ---: | ---: | ---: | ---: |
| 1-1 | B/C/D | 0.8484 | 0.7959 | 0.8306 | 0.8058 |
| 1-2 | C/D/B | 1.1862 | 1.0536 | 1.1255 | 1.0743 |
| 1-3 | D/B/C | 1.1319 | 1.0427 | 1.1339 | 1.0705 |
| 2-1 | B/C/D | 0.9790 | 0.9159 | 0.9480 | 0.9253 |
| 2-2 | C/D/B | 1.0261 | 0.9665 | 1.0604 | 0.9918 |
| 2-3 | D/B/C | 1.0962 | 1.0324 | 1.2087 | 1.0806 |

All six triplets are below 1.1. The same variant on identical work nevertheless varied between windows by a maximum/minimum engine-CPU factor of 1.615 for B, 1.633 for C and 1.541 for D. The pass is therefore not evidence of a stable measurement environment.

## Observation

Each measured window is split at the journal samples nearest 0, 30 and 59 seconds after its start, giving 36 half-windows, 12 per variant. Guest values are user+system CPU of the three workers and the coordinator. VM values are deltas of the `com.apple.Virtualization.VirtualMachine` process counters from `proc_pid_rusage` v6 at the observer ticks nearest the same wall times; the host driver's wall-minus-monotonic offset varied by 1.8 ms over the run.

| Variant | Guest engine CPU rate, max/min | VM instructions per second, max/min | Correlation with cycles per instruction | Correlation with upper-tier cycle share | Correlation with VM instructions |
| --- | ---: | ---: | ---: | ---: | ---: |
| B | 1.78 | 1.10 | +0.975 | −0.975 | +0.782 |
| C | 1.80 | 1.08 | +0.995 | −0.966 | +0.182 |
| D | 1.79 | 1.05 | +0.998 | −0.985 | +0.516 |

Examples for variant B, identical offered work:

| Half-window | Guest engine us/s | VM instructions/s | Cycles per instruction | Upper-tier share | Other host CPU, cores | Codex CPU, cores |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2-3-B first | 344,586 | 4.39e9 | 0.574 | 0.982 | 1.67 | 0.02 |
| 2-2-B first | 345,615 | 4.23e9 | 0.581 | 0.981 | 1.64 | 0.02 |
| 1-1-B first | 587,542 | 4.49e9 | 0.888 | 0.857 | 3.05 | 1.02 |
| 1-3-B second | 612,880 | 4.63e9 | 0.960 | 0.783 | 3.41 | 1.20 |

"Other host CPU" is the CPU of all host processes except the VM, from `ps` snapshots every five seconds; it includes the run's own generator and browser at about 0.9–1.5 cores.

Over the 36 half-windows the other-host CPU correlates with the VM's upper-tier share at −0.939 and with its cycles per instruction at +0.949. By process:

| Host process group | Mean cores | Maximum cores | Correlation with VM upper-tier share |
| --- | ---: | ---: | ---: |
| Codex application and renderer | 0.374 | 1.417 | −0.924 |
| ChatGPT application | 0.028 | 0.130 | −0.889 |
| Claude application | 0.016 | 0.052 | −0.680 |
| WindowServer | 0.394 | 0.523 | −0.443 |
| Google Chrome | 0.054 | 0.384 | −0.290 |
| Run's own generator and browser | 1.129 | 1.546 | +0.044 |

From 2-1-D second half to 2-3-B the Codex application used at most 0.04 cores; the VM then had 96–98% of its cycles on the upper tier and 0.58–0.71 cycles per instruction. In the quiet set 2-2 the engine C/B is 0.9918 with a coordinator ratio of 1.0604 and a worker ratio of 0.9665. In 2-3-C's second half 0.20 cores of Codex activity coincided with an upper-tier share of 0.941 and a set ratio of 1.0806.

All VM CPU time is accounted in the `legacy` QoS class, the unspecified default, which the scheduler may place on either core tier. Cycles per instruction also rise on the upper tier itself when other applications are busy, so tier share is a marker of the interference and not its only component.

## Interpretation

Guest processes report CPU time, not work. When other host applications compete, the VM's vCPU threads run partly on the lower tier and with a lower instruction rate, and every guest process is charged more CPU time for the same instructions. The C/B gate compares windows minutes apart, so a burst of host activity in one of them moves the ratio by several percent to tens of percent in either direction. With a quiet host the measured C/B engine ratio is about 1.0.

This explains the class of the 13 November failure: a VM-wide slowdown of about 40 seconds at constant work. It does not prove which application was active on 13 November; that host ran macOS 26.7.2, its logs are gone, and Codex was the operator of that run.

## Limits

One run on one host and operating-system version. Correlations over 36 correlated half-windows are descriptive without a significance claim. Process attribution uses cumulative CPU seconds by command name; processes below one cumulative CPU second are not recorded. The observer and the operator's own application ran on the same host; their CPU is included in the table. No scheduling policy was changed and no attempt was made to pin the VM.

## Consequence for the repair loop

- No source correction follows. The coordinator's C excess of about 6% in quiet windows stays inside an engine ratio of about 1.0.
- Host condition for every performance and soak interval: no other interactive application running, in particular Codex, ChatGPT, browsers and editors; no operator interaction; AC power; a held power assertion. The passive observer stays attached as a required observer so that each run records the VM's upper-tier share and competing host CPU.
- Raising the scheduling class of the VM process is a possible additional protection. It is untested and needs its own bounded check before use.
- Affected checks after the condition is in place: the PG17 and PG18 comparisons. Then the successor freeze, the independent exact review and the complete qualification with both uninterrupted 7,200-second soaks, all still pending.
