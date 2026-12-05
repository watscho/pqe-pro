# PG17 and PG18 comparisons under the quiet-host condition

Stabilization checks of 28 November 2026 after the [host-tier observation](../2026-11-28T05-06-45.632Z-performance-pg17-comparison/host-tier-observation.md). Scope: one invocation each of the two affected comparison stages on the existing rc12 target. They are not final acceptance; the complete qualification of a frozen candidate is still required.

## Condition

ChatGPT with Codex, Google Chrome and Telegram were closed by the user before the start. Visual Studio Code was terminated at the user's request at 05:42:33 UTC, during the unmeasured PG17 warmup (05:42:25–05:44:25). The operator's application stayed open and idle; it woke only for that request and on batch completion. AC power for the whole batch, a held power assertion, a guest-clock check (offset 14 ms) and the passive host observer were in place. Source binding `7d4ac82944af5bbb6010fce27d1268ddcec163c34219542f64a1510913d0da8d`; worker `ecc283a4`, control `e78acb2b`, provider `8613e9f1`, package `145ac078`; browser bundle verified before and after each run.

## Results

| Stage | Run | UTC | Outcome |
| --- | --- | --- | --- |
| `performance-pg17-comparison` | `fa16a6a4-1267-4b67-b0df-027ae00ee889` | 05:42:04–06:03:20 | Passed: 36,000 full, zero drops, no violation, empty drift |
| `performance-pg18-comparison` | `ef617561-d02e-4fc5-8778-1db0e78d8ea2` | 06:03:50–06:24:54 | Passed: 36,000 full, zero drops, no violation, empty drift |

No runtime guard remained after either run. Result hashes: PG17 `771c4867ceeada4bba2bf5910cca57fe49317c7d33c8c1c7c7aa1c131feeb7ee`, PG18 `364f3d3d514bde55396ea917013b1ed289ee84a519ddccf445fc318944361072`.

Engine C/B per set against the unchanged 1.1 limit:

| Set | Order | PG17 | PG18 |
| --- | --- | ---: | ---: |
| 1-1 | B/C/D | 0.9766 | 0.9872 |
| 1-2 | C/D/B | 0.9433 | 1.0001 |
| 1-3 | D/B/C | 1.0062 | 1.0073 |
| 2-1 | B/C/D | 1.0237 | 0.9727 |
| 2-2 | C/D/B | 0.9750 | 0.9844 |
| 2-3 | D/B/C | 1.0110 | 0.8796 |

Coordinator C/B ranges from 0.981 to 1.121 for PG17 and from 0.878 to 1.106 for PG18; worker C/B from 0.930 to 0.989 and from 0.880 to 0.979.

## Effect of the condition

| Measure | Observation run with other applications | PG17 quiet | PG18 quiet |
| --- | ---: | ---: | ---: |
| Same-variant engine CPU, max/min over windows: B | 1.615 | 1.083 | 1.127 |
| Same-variant engine CPU, max/min: C | 1.633 | 1.059 | 1.089 |
| Same-variant engine CPU, max/min: D | 1.541 | 1.053 | 1.069 |
| VM upper-tier cycle share, minimum over 36 half-windows | 0.754 | 0.896 | 0.950 |
| VM upper-tier cycle share, median | 0.94 | 0.978 | 0.980 |
| Largest engine C/B | 1.0806 | 1.0237 | 1.0073 |

## Residual disturbances

The remaining shifts coincide with system services that the user cannot simply close:

| Half-window (UTC) | Service, CPU cores | VM upper-tier share | Effect |
| --- | --- | ---: | --- |
| PG17 1-2-B, 05:49:36–05:50:35 | `XprotectService`, 0.46 then 0.99 | 0.930, 0.896 | That B window is the most expensive B window (max/min 1.083); set ratio 0.9433 |
| PG17 2-3-D, 06:00:05 | `spotlightknowledged`, 0.22 | 0.955 | D only |
| PG18 2-3-B, 06:22:43 | `opswat-gears-od`, 0.78 | 0.964 | That B window costs 1.22 times the cheapest B half-window; set ratio 0.8796 |

Both larger bursts fell into B windows and lowered the ratio. The same burst in a C window would have raised it by a similar amount, to roughly 1.07 and 1.13. A system-service burst can therefore still fail one triplet. These services are security and indexing functions and are not to be disabled.

## Consequence

- The quiet-host condition removes most of the variance and both affected comparisons pass with ratios around 1.0.
- A residual risk from system services remains for every comparison triplet of the final qualification. A possible protection is to raise the throughput and latency tier of the VM process with `taskpolicy -t 0 -l 0 -p <pid>`, which is reversible and ends with the VM process. Its effect is untested; a short synthetic check with the observer, without the stand, can show whether it keeps the VM on the upper tier while another host process is busy.
- Next after that decision: successor freeze of source `7d4ac829…` with the recorded host condition, independent exact review, and the complete qualification from the beginning with both uninterrupted 7,200-second soaks.

## VM scheduling-tier promotion check

One synthetic check of four 40-second phases ran at 06:32–06:36 UTC with the stand idle: four guest workers doing fixed bursty work (about 3 ms of work, 8 ms sleep), three host busy loops as competitor in phases B and C, and `taskpolicy -t 0 -l 0 -p <VM pid>` applied before phase C (exit status 0). Raw files and scripts are in `vm-tier-check-20261128T063221Z/`.

| Phase | Other host CPU, cores | VM upper-tier cycle share | Guest CPU per work unit, us | Relative |
| --- | ---: | ---: | ---: | ---: |
| A: quiet host, default tier | 0.26 | 0.281 | 174.1 | 1.000 |
| B: host busy loops, default tier | 3.45 | 0.877 | 81.3 | 0.467 |
| C: host busy loops, promoted | 3.4 | 0.858 | 89.6 | 0.515 |
| D: quiet host, promoted | 0.28 | 0.226 | 179.8 | 1.032 |

- The promotion changes nothing: B and C agree, and A and D agree. The VM's CPU time stays in the `legacy` QoS class. It is not adopted. The setting stays on the current VM process until the next VM start; no effect of it was measured.
- With an almost idle host the VM's bursty threads ran mostly on the lower tier and the same guest work cost about twice the CPU time. With the upper cluster already busy they ran mostly on the upper tier. Together with the stand runs (98% upper tier at about 1.6 cores of the run's own host load, 75–88% at 3–4 cores) the placement depends on total host activity in a non-monotonic way.
- Limits: one synthetic workload unlike the stand's; the competitor's attempt to use user-interactive QoS did not take effect, so it ran as default-QoS load; the last five-second process snapshot of phase C fell after the busy loops were stopped, so its competitor figure is taken from phase B's rate.
- Consequence: no user-level setting was found that protects the VM from system-service bursts. The quiet-host condition and the attached observer remain the controls. A triplet that coincides with a recorded system-service burst remains possible in the final qualification.
