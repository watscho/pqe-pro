# PG17 comparison CPU failure: integrated offline analysis

The failed set 2-2 is dominated by one 22-second interval in the second half of its C window during which the whole stand ran slower. Coordinator, all three workers and the provider used more CPU for unchanged work, and request and database timings rose in the same seconds. Outside that interval the rate-based C/B engine ratio of the triplet is 1.039. Intervals with the same signature occur in all four rc12 comparison runs on the M5 reference host, in B, C and D windows. Their origin is not established. This evidence justifies no production correction, and the failed result remains failed.

## Scope

This analysis was made on 27–28 November 2026 at the human's direct request to start the offline investigation described in [HANDOFF.md](../../../../HANDOFF.md). It integrates the [original failure analysis](../2026-11-13T14-26-59.485Z-performance-pg17-comparison/cpu-comparison-analysis.md), the [failed-window process analysis](failed-window-process-analysis.md), the [coordinator stack analysis](control-cpu-stack-analysis.md) and the [B/C control-path analysis](bc-control-path-analysis.md).

It ran on a different machine (Apple M1 Pro), not on the rc12 M5 reference host. It read the checkout and the private `evidence-and-artifacts` group, reconstructed with `docs/handoff/transfer.py` as described in the [transfer instructions](../../../handoff/TRANSFER.md); all 19 parts authenticated and the compressed stream matched its manifest. Only standalone Python over retained JSON and JSONL was executed. No project module, test, static check, build, service, database, browser, Docker or load was run, and no performance or soak run was started. No earlier evidence was changed. The only write is this report. It is neither an independent review receipt nor qualification evidence.

## Input bindings

| Run (UTC start) | Result | `performance.jsonl` SHA-256 | `performance-result.json` SHA-256 |
| --- | --- | --- | --- |
| `2026-11-12T20-49-04.652Z-performance-pg17-comparison` | passed | `a24dceb17f5c0bddf0e56bdc2114fa71da0878834df82be852860dd07f8f595f` | `f858c05fe29fab697d080af585428f9673ea4a0424083a047c9b7d197adca655` |
| `2026-11-12T21-11-53.683Z-performance-pg18-comparison` | passed | `fb78a38239235eac44d3519d33d0c53744072c4e7e7afead3a0d2e6b26cbc6dd` | `934a7005bcf2e84f6dc93f39a2715121a6bf0c690372f33cc233291179bb0c84` |
| `2026-11-13T14-26-59.485Z-performance-pg17-comparison` | failed | `20763f78bcc7a81c660f94418718311289bebf2e383801cac85d27fa5c97c361` | `3276eb52fdef5c5254911bc64d0117494e632ecc27055d43c8cf0ce691e469cc` |
| `2026-11-13T15-35-05.203Z-performance-pg17-comparison` | diagnostic_passed | `55eaa776af342abf2f83106f97936e0e463dcee766f89d2b9c24f90b21bb178a` | `3f79a5772ee3d3dd2be83c7e666bc1ca028fcb6493dcc9f0edd79bae1fb7fa1b` |

The two 13 November journal hashes equal those recorded in the earlier reports. The journals and the two 12 November directories exist only in the private archive, not in the Git checkout.

## Checks of the saved reports

The recorded arithmetic reproduces. From the two checked-in result files, every per-triplet C/B engine ratio, the coordinator and worker totals of the failed pair (C 16,501,475 + 7,261,436 us, B 15,435,747 + 5,627,706 us) and the six diagnostic ratios equal the values in the earlier reports. From the raw journals, the per-process interval rates of the failed-window process analysis reproduce within sampling selection.

The same workload does not cost the same CPU from window to window. Within the failed run, engine CPU for the identical B workload ranges from 21,063,453 to 25,472,112 us per window (max/min 1.209), for C 1.183 and for D 1.179. The per-triplet limit is 1.1.

## Method

Each journal `sample` is taken about once per second. For every interval between consecutive samples inside an active window, the script computes per-process CPU rate (user plus system delta over host-monotonic time) and three timings taken from records that first appear in that sample:

- **root elapsed**: median `rootElapsedMs` of new worker terminal records, deduplicated by request ID. It spans execution start to root completion, so it contains worker, coordinator round-trip and PG17 time. All attempts are covered (30,600 and 36,000 records in the two 13 November runs).
- **provider commit**: median commit phase of new provider store transactions.
- **driver overhead**: median host-side `driverOverheadMs` of attempts due in that second.

A second is marked **slow** when its root elapsed exceeds 1.07 times the window's lower-quartile value and at least three of the five seconds centred on it do. The marker uses latency only, not CPU. A **slow interval** is a run of at least four slow seconds. Ratios below compare the mean over slow seconds with the mean over the remaining seconds of the same window. The threshold and smoothing were chosen for this analysis and were not predeclared.

## The failed triplet

Mean per-second values in 10-second bins of the failed pair. CPU columns are milliseconds of CPU per second of wall time.

| Window, bin | Engine | Coordinator | Workers | Provider | Root elapsed ms | Provider commit ms | Slow seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2-2-C 0–10 s | 349.9 | 104.4 | 245.5 | 15.83 | 5.85 | 0.201 | 0 |
| 2-2-C 10–20 s | 357.6 | 104.2 | 253.4 | 15.41 | 5.87 | 0.207 | 0 |
| 2-2-C 20–30 s | 361.9 | 106.9 | 255.0 | 15.04 | 5.90 | 0.198 | 0 |
| 2-2-C 30–40 s | 396.5 | 122.1 | 274.4 | 17.65 | 6.11 | 0.227 | 2 |
| 2-2-C 40–50 s | 457.8 | 146.8 | 311.0 | 18.39 | 6.74 | 0.270 | 10 |
| 2-2-C 50–60 s | 439.6 | 137.4 | 302.2 | 18.49 | 6.57 | 0.238 | 10 |
| 2-2-B 0–10 s | 346.8 | 94.3 | 252.5 | 14.80 | 5.83 | 0.194 | 0 |
| 2-2-B 10–20 s | 350.1 | 93.5 | 256.6 | 15.44 | 5.84 | 0.202 | 0 |
| 2-2-B 20–30 s | 349.2 | 92.7 | 256.5 | 16.17 | 5.81 | 0.206 | 0 |
| 2-2-B 30–40 s | 356.0 | 95.8 | 260.1 | 15.77 | 5.80 | 0.202 | 0 |
| 2-2-B 40–50 s | 347.0 | 92.5 | 254.5 | 14.99 | 5.85 | 0.198 | 0 |
| 2-2-B 50–60 s | 351.5 | 92.7 | 258.8 | 16.09 | 5.84 | 0.205 | 0 |

The change in C is a step, not a drift. Per-second engine rates from 33 to 41 seconds are 357, 400, 395, 353, 430, 454, 439, 428, 469. The level then holds to the end of the window. The next window, 2-2-D, starts normally.

Over the 22 slow seconds, relative to the other seconds of the same window: coordinator CPU x1.320, workers x1.203, provider x1.159, root elapsed x1.131, provider commit x1.232, driver overhead x1.087. The provider is outside the acceptance total and served about 15 business calls per second throughout, as the earlier process analysis recorded. Business and metadata dispatch counts of the two windows are identical, as the original analysis recorded.

The estimated extra engine CPU of the slow seconds is 1,902,318 us (slow-second mean minus other-second mean, times 22 seconds). That is 70.5% of the measured C-minus-B gap of 2,699,458 us. The rate-based C/B over all seconds is 1.129 and over the non-slow seconds 1.039. These figures are descriptive. They are not an acceptance calculation and do not change the recorded failure.

## The same signature in all four runs

| Run | Slow seconds of active seconds | Slow intervals (warmup included) |
| --- | ---: | ---: |
| 12 November 20:49 PG17, passed | 91 / 1200 (7.6%) | 6 |
| 12 November 21:11 PG18, passed | 56 / 1200 (4.7%) | 6 |
| 13 November 14:26 PG17, failed | 109 / 1020 (10.7%) | 7 |
| 13 November 15:35 PG17, diagnostic | 96 / 1200 (8.0%) | 13 |

Slow intervals in measured windows last 4 to 22 seconds. In 30 of the 32 marked intervals engine CPU is above the rest of its window, by up to x1.336 in measured windows; the two exceptions are weak 5-second detections in diagnostic 1-3-B. Each run's first warmup seconds are also marked and carry process start-up cost, so they are not comparable with the others.

Measured windows with at least five slow seconds are 4 B, 6 C and 10 D. These counts are too small to relate the intervals to a variant.

Slow intervals of the failed run:

| Start (UTC) | Window | Offset | Duration | Engine CPU | Provider CPU | Root elapsed | Provider commit |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 14:27:22 | warmup | 1 s | 12 s | x1.568 | x1.556 | x1.256 | x1.209 |
| 14:29:01 | warmup | 100 s | 20 s | x1.251 | x1.146 | x1.149 | x1.267 |
| 14:30:00 | 1-1-B | 37 s | 7 s | x1.171 | x1.084 | x1.102 | x1.069 |
| 14:31:47 | 1-1-D | 21 s | 16 s | x1.105 | x1.101 | x1.080 | x1.156 |
| 14:37:03 | 1-3-B | 29 s | 20 s | x1.184 | x1.117 | x1.085 | x1.152 |
| 14:37:40 | 1-3-C | 4 s | 6 s | x1.203 | x1.074 | x1.127 | x1.116 |
| 14:42:24 | 2-2-C | 38 s | 22 s | x1.238 | x1.159 | x1.131 | x1.232 |

## Effect on per-triplet ratios

`All` is the rate-based C/B over every second of the pair and tracks the recorded ratio. `Non-slow` uses only seconds not marked slow. `Slow s` gives slow seconds in C and in B.

| Run | 1-1 | 1-2 | 1-3 | 2-1 | 2-2 | 2-3 |
| --- | --- | --- | --- | --- | --- | --- |
| 12 Nov 20:49, all | 0.986 | 1.003 | 0.989 | 0.966 | 0.985 | 0.966 |
| 12 Nov 20:49, non-slow | 0.944 | 1.003 | 0.989 | 0.974 | 0.985 | 0.966 |
| 12 Nov 20:49, slow s C / B | 22 / 0 | 0 / 0 | 0 / 0 | 0 / 4 | 0 / 0 | 0 / 0 |
| 12 Nov 21:11, all | 0.959 | 0.987 | 0.979 | 1.000 | 0.986 | 0.974 |
| 12 Nov 21:11, non-slow | 0.959 | 0.991 | 0.979 | 0.994 | 0.986 | 0.982 |
| 12 Nov 21:11, slow s C / B | 0 / 0 | 0 / 3 | 0 / 0 | 4 / 0 | 0 / 0 | 0 / 4 |
| 13 Nov 14:26, all | 0.983 | 1.040 | 0.998 | 0.945 | **1.129** | not run |
| 13 Nov 14:26, non-slow | 1.002 | 1.040 | 1.038 | 0.945 | 1.039 | not run |
| 13 Nov 14:26, slow s C / B | 0 / 7 | 0 / 0 | 6 / 20 | 0 / 0 | 22 / 0 | not run |
| 13 Nov 15:35, all | 1.011 | 1.071 | 1.000 | 1.041 | 1.018 | 0.970 |
| 13 Nov 15:35, non-slow | 0.985 | 1.061 | 0.992 | 1.041 | 1.008 | 0.983 |
| 13 Nov 15:35, slow s C / B | 7 / 0 | 4 / 0 | 5 / 19 | 0 / 0 | 11 / 0 | 0 / 5 |

A slow interval in C raises the triplet ratio and one in B lowers it. In the failed run's set 1-3 a 20-second interval fell in B, and the recorded ratio is 0.998 against a non-slow 1.038. In the 12 November PG17 run a 22-second interval fell in C of set 1-1 at x1.144 and the triplet still passed at 0.986, because its non-slow ratio was 0.944. The failed set combined the strongest measured-window interval of that run with a C window, a clean B window and a higher non-slow ratio.

## Coordinator sensitivity

In all 20 measured windows with at least five slow seconds, coordinator CPU rises more than worker CPU: mean x1.196 against x1.129, provider x1.105. In the failed 2-2-C the values are x1.320, x1.203 and x1.159. The coordinator therefore contributes disproportionately to the gate total during a slow interval. The retained records do not explain this. The coalescer's `paired` counter named in the B/C path analysis is still the existing observable that would show whether pairing changes in those seconds.

## Steady C/B shift between 12 and 13 November

The mean non-slow C/B is 0.977 and 0.982 in the two 12 November runs and 1.013 and 1.012 in the two 13 November runs. The frozen inputs differ between those dates: package SHA-256 `0455605591934d6de9433425f85b1231e579e9233426088b717dc645ef94e1fc` against `145ac0786bc2e5b62447ef523ff03b47475bb2674a9867eb24f771b95220b480`, all three worker, control and provider images, and 38 entries of the frozen `candidateInputs` map (680 against 686 entries). The 13 November records add `referenceBrowser` and `proxyProtocol` (browser `h2`, upstream `http/1.1`), which the 12 November records do not contain. This analysis did not separate those changes. The shift stays below the limit on its own and reduces the margin left for a slow interval.

## Consequences for the saved hypotheses

- **Shared parsing, Zod and SQL-write stacks (stack analysis).** The persistent coordinator C-over-B excess is real and is present in passing runs. It is part of the steady ratio, not of the 2-2 excess, which appears in the same seconds in processes that do not execute coordinator code.
- **Pairing and TLS (B/C path analysis).** Neither is needed to explain the failed triplet. Pairing remains a candidate for the coordinator's higher sensitivity above.
- **Common runtime or host influence (process analysis).** That report raised it as a hypothesis from one window. The timing series and the three other runs now support it: a stand-wide slowdown that is not specific to variant C.

## Limits

- Root elapsed includes coordinator round trips, so the marker is not independent of the coordinator. The observations independent of the coordinator command path are worker CPU and provider CPU. Provider commits use the same physical PostgreSQL server as the coordinator store.
- The marker cannot see a window that is slow throughout, and nothing is observed between windows.
- Samples are concurrent HTTP reads, not atomic cross-process snapshots. Per-second rates carry that jitter.
- Driver overhead is measured on the host and is higher in 31 of 32 marked intervals. Higher in-flight concurrency during slower responses could produce the same rise, so it does not prove a host-level cause.
- No host or guest resource series was retained: no core frequency or residency, host process CPU, per-vCPU accounting or cgroup counters. Host scheduling or frequency, other host load and VM-level contention all remain hypotheses.
- The non-slow ratio is a diagnostic decomposition. It is not a second acceptance definition.

## Continuation for the main owner

No source edit follows from this evidence. The original comparison remains failed; neither this decomposition nor a later clean run erases it.

The missing observation is the origin of the slow intervals. It needs host and VM time series during offered load on the reference stand, retained beside the unchanged process CPU samples: for example host core-cluster frequency and residency with per-process host CPU, per-vCPU guest accounting, and a fixed-work calibration probe inside the VM. The existing `store.writes.paired` at matched boundaries answers the separate coordinator-sensitivity question. These are proposals. A runtime observation requires the reference host or an explicitly authorized new target, the applicable physical bindings and a new finite authorization, because the coordinator profile invocation and both witness allowances are consumed. This report starts and authorizes none of it.

The 1.1 limit, the per-triplet rule and the workload stay unchanged. Excluding seconds, pooling triplets or repeating until a ratio passes is not available. Any rule that declares a window environmentally invalid would change acceptance semantics and needs an explicit human decision before a run. The affected PG17 and PG18 comparisons, the successor freeze, exact review, the complete qualification and both uninterrupted two-hour soaks remain open.

## Reproduction

The standalone script below produced every per-second figure in this report. Its argument is the restored `docs/evidence/pro` directory of the private archive. It uses only the Python standard library, reads the four journals and prints to stdout.

```python
import json, statistics as st, sys
from pathlib import Path

ROOT = Path(sys.argv[1])  # restored docs/evidence/pro from the private evidence archive
RUNS = ('2026-11-12T20-49-04.652Z-performance-pg17-comparison',
        '2026-11-12T21-11-53.683Z-performance-pg18-comparison',
        '2026-11-13T14-26-59.485Z-performance-pg17-comparison',
        '2026-11-13T15-35-05.203Z-performance-pg17-comparison')
THRESHOLD = 1.07
KEYS = ('root', 'eng', 'ctl', 'wrk', 'prov', 'commit', 'drv')


def total(cpu):
    return cpu['user'] + cpu['system']


def load(path):
    windows, samples, drivers, seen_root, seen_tx = [], [], {}, set(), set()
    with path.open() as stream:
        for line in stream:
            if line.startswith('{"type":"operation_intents"'):
                continue
            r = json.loads(line)
            kind = r['type']
            if kind == 'active_window_start':
                windows.append({'id': r['window'], 'start': r['monotonicMs']})
                drivers[r['window']] = []
            elif kind == 'active_window_end':
                windows[-1]['end'] = r['monotonicMs']
            elif kind == 'attempt' and r.get('driverOverheadMs') is not None:
                drivers[r['window']].append((r['dueMs'], r['driverOverheadMs']))
            elif kind == 'sample':
                root, commit = [], []
                for w in r['workers']:
                    for x in w['telemetry']['recentTerminals']:
                        if x['rootElapsedMs'] is not None and x['requestId'] not in seen_root:
                            seen_root.add(x['requestId'])
                            root.append(x['rootElapsedMs'])
                c = r['components']
                for x in c['provider']['store']['transactions']['recent']:
                    key = (x['kind'], x.get('operationId') or json.dumps(x['phases'], sort_keys=True))
                    if key not in seen_tx:
                        seen_tx.add(key)
                        if x['phases'].get('commit') is not None:
                            commit.append(x['phases']['commit'])
                samples.append({'t': r['monotonicMs'], 'at': r['at'], 'root': root, 'commit': commit,
                                'ctl': total(c['control']['process']['cpu']),
                                'wrk': sum(total(w['process']['cpu']) for w in r['workers']),
                                'prov': total(c['provider']['process']['cpu'])})
    return windows, samples, drivers


def seconds(window, samples, driver):
    out = []
    for a, b in zip(samples, samples[1:]):
        off = (b['t'] - window['start']) / 1000
        if not (0.5 <= off <= (window['end'] - window['start']) / 1000 + 0.2) or len(b['root']) < 5:
            continue
        dt = (b['t'] - a['t']) / 1000
        drv = [v for due, v in driver if (off - dt) * 1000 <= due < off * 1000]
        ctl, wrk = (b['ctl'] - a['ctl']) / dt / 1000, (b['wrk'] - a['wrk']) / dt / 1000
        out.append({'off': off, 'at': b['at'], 'root': st.median(b['root']), 'ctl': ctl, 'wrk': wrk,
                    'eng': ctl + wrk, 'prov': (b['prov'] - a['prov']) / dt / 1000,
                    'commit': st.median(b['commit']) if b['commit'] else None,
                    'drv': st.median(drv) if drv else None})
    base = sorted(x['root'] for x in out)[len(out) // 4]
    flags = [x['root'] > THRESHOLD * base for x in out]
    for j, x in enumerate(out):
        x['hot'] = sum(flags[max(0, j - 2):j + 3]) >= 3
    return out


def mean(key, rows):
    values = [x[key] for x in rows if x[key] is not None]
    return st.mean(values) if values else float('nan')


def ratios(rows):
    hot, cold = [x for x in rows if x['hot']], [x for x in rows if not x['hot']]
    return {k: mean(k, hot) / mean(k, cold) for k in KEYS}


drv_up = drv_n = 0
amplification = []
for run in RUNS:
    windows, samples, drivers = load(ROOT / run / 'performance.jsonl')
    windows = [w for w in windows if 'end' in w]
    per = {w['id']: seconds(w, samples, drivers[w['id']]) for w in windows}
    hot_n, all_n = sum(x['hot'] for s in per.values() for x in s), sum(len(s) for s in per.values())
    print(f'RUN {run} hot_seconds {hot_n}/{all_n} = {hot_n / all_n:.3f}')
    for wid, rows in per.items():
        short = wid.replace('comparison-mixed-', '')
        cold = [x for x in rows if not x['hot']]
        j = 0
        while j < len(rows):
            k = j
            while rows[j]['hot'] and k + 1 < len(rows) and rows[k + 1]['hot']:
                k += 1
            if rows[j]['hot'] and k - j + 1 >= 4:
                hot = rows[j:k + 1]
                q = {key: mean(key, hot) / mean(key, cold) for key in KEYS}
                drv_n += 1
                drv_up += q['drv'] > 1
                print(f"  EPISODE {hot[0]['at']} {short:6} at {hot[0]['off']:4.0f}s dur {len(hot):2d}s  " +
                      ' '.join(f'{key} x{q[key]:.3f}' for key in KEYS))
            j = k + 1
        if wid != 'warmup' and sum(x['hot'] for x in rows) >= 5 and len(cold) >= 5:
            q = ratios(rows)
            amplification.append((run[5:16], short, sum(x['hot'] for x in rows), q))
    for block in ('1-1', '1-2', '1-3', '2-1', '2-2', '2-3'):
        b, c = per.get(f'comparison-mixed-{block}-B'), per.get(f'comparison-mixed-{block}-C')
        if not b or not c:
            print(f'  TRIPLET {block} incomplete')
            continue
        row = {}
        for name, rows in (('B', b), ('C', c)):
            hot, cold = [x for x in rows if x['hot']], [x for x in rows if not x['hot']]
            excess = (mean('eng', hot) - mean('eng', cold)) * len(hot) * 1000 if hot else 0
            row[name] = (mean('eng', rows), mean('eng', cold), len(hot), excess)
        print(f"  TRIPLET {block} rate_ratio_all {row['C'][0] / row['B'][0]:.3f} rate_ratio_cold {row['C'][1] / row['B'][1]:.3f} "
              f"hot_seconds C {row['C'][2]} B {row['B'][2]} excess_us C {row['C'][3]:.0f} B {row['B'][3]:.0f}")
    if run.startswith('2026-11-13T14-26'):
        for short in ('2-2-C', '2-2-B'):
            rows = per['comparison-mixed-' + short]
            for i in range(6):
                seg = [x for x in rows if i * 10 <= x['off'] < (i + 1) * 10 or (i == 5 and x['off'] >= 60)]
                print(f"  BIN {short} {i * 10:2d}-{(i + 1) * 10}s eng {mean('eng', seg):6.1f} ctl {mean('ctl', seg):6.1f} "
                      f"wrk {mean('wrk', seg):6.1f} prov {mean('prov', seg):5.2f} root {mean('root', seg):5.2f} "
                      f"commit {mean('commit', seg):.3f} drv {mean('drv', seg):.2f} hot {sum(x['hot'] for x in seg)}")
        rows = per['comparison-mixed-2-2-C']
        print('  STEP 2-2-C ' + ' '.join(f"{x['off']:.0f}:{x['eng']:.0f}" for x in rows if 33 <= x['off'] <= 42))

print('AMPLIFICATION windows', len(amplification))
for when, short, n, q in amplification:
    print(f"  {when} {short:6} hot {n:2d}s ctl x{q['ctl']:.3f} wrk x{q['wrk']:.3f} prov x{q['prov']:.3f}")
print('  ctl_above_wrk', sum(q['ctl'] > q['wrk'] for *_, q in amplification),
      'mean ctl x%.3f wrk x%.3f prov x%.3f' % tuple(st.mean(q[k] for *_, q in amplification) for k in ('ctl', 'wrk', 'prov')),
      'by_variant', {v: sum(s.endswith(v) for _, s, _, _ in amplification) for v in 'BCD'})
print(f'DRIVER_OVERHEAD_UP {drv_up}/{drv_n} episodes')
```
