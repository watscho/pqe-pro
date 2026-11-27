# M5 legacy routing and independent qualification

13 November 2026, Asia/Tbilisi. This closes the selected legacy routing module and records independent original PRO prerequisites. It does not clear the HTTP/2 transport failure or certify a release.

## Change and scope

The existing dev, resilience and fleet Nginx owners now derive their runtime directories from the explicitly selected guarded legacy PostgreSQL target. For rc12 they use `.runtime/candidate-20261112-m5-rc12/nginx-9180`, `nginx-9480` and `nginx-9680`; the reload helper accepts exactly the same fleet directory. Each owner creates its required initial log directory. Legacy Playwright results/screenshots and resilience results/reports use fresh dated output paths. Resilience report links account for the additional directory level.

Eight maintained files changed: `scripts/dev.mjs`, `scripts/report-resilience.mjs`, `playwright.config.ts`, `tests/e2e/lab.spec.ts`, `tests/resilience/harness.ts`, `tests/resilience/resilience.test.ts`, `tests/fleet/owners.ts` and `tests/fleet/reload-nginx.ts`. Application/package/image code, dependencies, assertions, workloads, deadlines and resource bounds did not change. No new test cases were authored; the already approved original Long scenarios provide behavior verification.

Scoped formatting, zero-warning lint, all four strict type programs and hunk review passed after each actual correction. The final executable binding is [legacy-reload-source.json](legacy-reload-source.json), SHA-256 `67fb4c12e0615fa44a322478c5b24af9006b6a03cd39217e1563f324d93ba1b8`, with 857 maintained inputs. Successor freezes retain their predecessors; documentation reconciliation after execution is a separate binding.

## Executed regression

| Original command | Result | Evidence and scope |
| --- | --- | --- |
| `npm run test:e2e` | 16/16; 7.840 seconds | [Chromium/WebKit results](../../../../artifacts/e2e/2026-11-12T23-56-36.937Z-ac2df236-905e-4637-bb88-c29792326646/results.json); real legacy Nginx/native PostgreSQL, including desktop/mobile layout |
| `npm run test:resilience` | 8/8; 19.048 seconds | [Raw results](../../resilience/2026-11-12T23-56-53.280Z-d575f972-debe-443d-88e3-e1e9151641c5/results.json), [report](../../resilience/2026-11-12T23-56-53.280Z-d575f972-debe-443d-88e3-e1e9151641c5/report.md); original load/cancellation/backpressure and owned PostgreSQL stop/start |
| `npm run test:fleet` | 6/6; 14.549 seconds | [Raw results](../../fleet/2026-11-13T00-00-16.031Z/result.json), [source/history audit](../../fleet/2026-11-13T00-00-16.031Z/audit.json), [report](../../fleet/2026-11-13T00-00-16.031Z/report.md); three workers, guarded backend suspension, worker crash and explicit reconciliation |
| `npm run test:coordinator-recovery` | 11/11; 10.051 seconds | [Raw results](../../coordinator-recovery/2026-11-13T00-00-55.735Z/result.json), [source/history audit](../../coordinator-recovery/2026-11-13T00-00-55.735Z/audit.json), [report](../../coordinator-recovery/2026-11-13T00-00-55.735Z/report.md); exact owner/journal fixtures, SIGKILL and preserved debt |
| `npm run db:check` | CHECKPOINT and pg_amcheck exit 0 | [Post-fault integrity](../2026-11-13T00-01-56.870Z-m5-legacy-integrity/integrity.json) on the same guarded native rc12 PostgreSQL 17.6 target |

Browser/resilience passed before the renderer-only link correction and exact fleet-reload guard correction. Their runtime/test inputs remain unchanged, so they are reused without repeating traffic. The complete fleet/recovery suites pass after the guard correction. All final suites report zero failures, skips and cancellations. Resilience finishes with zero owned database backends and no cleanup/unhandled/listener failures. Fleet/recovery finish with zero readers and zero canonical-journal reservations, no cleanup/runtime/proxy errors; both report audits match all listed source hashes.

The [first fleet run](../../fleet/2026-11-12T23-58-53.002Z/result.json) remains failed: the old exact reload-path guard refused the new namespace. The other five cases stopped before execution. Cleanup still confirmed zero readers/reservations. The earlier 16/16 browser run with a missing initial Nginx log-directory alert is retained. The original resilience report with incorrect relative links remains preserved beside its corrected rendering; raw results are unchanged.

Playwright evaluates configuration in workers, so explicit screenshots are in the fresh worker output directory rather than beside the parent JSON reporter. The [desktop screenshot](../../../../artifacts/e2e/2026-11-12T23-56-37.468Z-ecf7d693-5dce-456b-8691-6a9b1cb5cd90/output/lab-Nginx-delivers-visible-35b8a-ked-on-the-same-group-latch-chromium/lab-desktop.png) and [mobile screenshot](../../../../artifacts/e2e/2026-11-12T23-56-37.468Z-ecf7d693-5dce-456b-8691-6a9b1cb5cd90/output/lab-mobile-workspace-stays-b9b88-and-all-transports-complete-chromium/lab-mobile.png) were visually inspected; the viewport assertion passes and all outputs remain retained.

## Other independent original prerequisites

The prior serial continuation on source `2a101f4601796114ae20a29d45849d556a55b4679efa52c30f10bcb88fd7d3ce` passes 64 native/component cases across HTTP, provider, application, boundary, SSR, startup, control, control-pool, PostgreSQL races, metrics, feature containment, backpressure and distributed faults. Its run directories span 12 November 23:39:22–23:45:36 UTC. The SSR suite already executes the registered Catalog/Work Items domain case on both PG17/PG18; no duplicate standalone domain invocation is needed. Every runner reports zero source drift. The legacy routing change does not alter these runtime inputs.

On source `67fb4c12e0615fa44a322478c5b24af9006b6a03cd39217e1563f324d93ba1b8`, whole-project zero-warning lint, Prettier check and inward dependency validation pass; the current canonical four-program typecheck is reused. `npm run check:spec` passes all 20 executable appendix/parser cases. The existing assertion runner passes [1160 unit cases](units-assertions.jsonl) and [1028 qualification-contract cases](qualification-contracts-assertions.jsonl), with no failures, skips or cancellations. The pinned [offline Prometheus qualification](../2026-11-13T00-05-27.637Z-observability/outcome.json) passes version, rule syntax, configuration and synthetic rule evaluation, with confirmed container cleanup and no external network or notifications.

## Preservation and remaining gates

[Preservation evidence](legacy-preservation.json) binds all nine historical proxy/report/screenshot files and the exact predecessors of the two mutable report indexes. Their recorded digests remain unchanged; new fleet/recovery indexes point to new reports while the predecessors remain preserved. The canonical fleet journal belongs to native cluster UUID `7f1aed59-2b46-435b-a294-04f41829928f`; no older target, history or debt was reset or retired.

The current private package remains `artifacts/distribution/2026-11-12T22-24-46.486Z/progressive-query-engine-0.1.0.tgz`, SHA-256 `145ac0786bc2e5b62447ef523ff03b47475bb2674a9867eb24f771b95220b480`, and the role-image manifest remains `artifacts/images/5b372f30-1fe7-448c-9626-14aaa0c8fdf2/manifest.json`. No package/image rebuild was required.

The [HTTP/2 connection-replacement failure](../2026-11-12T23-07-14.125Z-performance-pg18-stress/transport-diagnosis.md) still blocks dependent stress, skew, affected comparisons and soaks. No further witness or unchanged loaded rerun occurred. Neither two-hour soak has started. Exact independent final review and the complete frozen 69-stage qualification remain outstanding; no RC-ready, 10/10, publication or deployment claim follows from these component results.
