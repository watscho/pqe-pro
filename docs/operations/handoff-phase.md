# Operational phase instrumentation checkpoint

Date: 26 October2026. This checkpoint implements the authorized phase/cost instrumentation track. The parent owns reference runtime/process wiring, optional policy, private controller/provider metrics, exports/configuration, final build/images/native/performance/soak verification. No native/Docker/DB/browser/full build/check, fault, migration, publication or external message was executed by this track. Existing `featureEnabled(context.kind)` gate and all dispatch rechecks are preserved.

## Changed maintained paths

- `src/execution/application/generic-contracts.ts`: optional synchronous typed `Telemetry.phase`, immutable finite phase/outcome/reason vocabulary, exception-contained emission and error-code-only sanitized classification. No raw error text/body/context is inspected or serialized.
- `generic-engine.ts`: one exception-contained phase forwarding method and explicit pre-owner preparation admission rejection observation. No new admission/source grant.
- `source-facade.ts`: actual source queue waits, persisted intent ACK and acquired ACK timing, adapter-start attempt observation, cumulative original-settlement unknown remote outcomes. Physical reports, original promise ownership, deadline rechecks, call tokens, feature kind checks and settlement/release logic remain intact.
- `execution-owner.ts`: preparation/preparation/execution admission and logical loader timing; actual accepted encoded publication bytes and initial enqueue; accepted cell/group outcomes/reasons including pending resolution and validated D output; cleanup, cancellation cleanup and later confirmed release. The tracked original loader promises and idempotent transport ownership are retained. Encoder wrapping captures the actual existing encoding result once; no second encoding or queue is introduced.
- `src/execution/presentation/node/query-server.ts`: optional `onPhase` callback, actual query Node-writer acceptance/bytes/writableLength observation, write/backpressure timing, initial write, protocol faults and interrupted transport. Health/metrics/unknown-route writes are excluded from query byte/phase counters. Existing terminal/drain callbacks remain compatible. `writeBounded` has an optional fourth observer argument whose exceptions are contained.
- `src/telemetry/{bounded,phase,resources,validation}.ts`: strict schemas, prototypes/accessors/symbol rejection,32-phase copied immutable ring, fixed global phase histograms/counters, bounded reasons/cells, source attempt/byte/unknown aggregates, writer high water, optional actual cost/event-loop resource fields and hard text cap.
- `tests/pro-instrumentation.test.ts`: four pure ownership/observer/writer tests. `tests/pro-telemetry.test.ts`: expanded to11 tests with strict phase/resource validation, true heading-anchor checks, maximal phase/registry/source text bound and absence of correlation IDs in labels.
- `ops/observability/{dashboard.json,alerts.rules.json,README.md}`:19panels and9rules, including protocol fault and local-only unknown outcome visibility. `docs/operations/telemetry.md` reflects current boundaries; earlier component handoffs/evidence remain historical.

## Exact parent composition contract

The existing `GenericQueryEngine` collector already receives core/facade observations through `options.telemetry.phase`. `QueryServer` defaults to the same engine phase collector. Therefore **no `onPhase` callback is required** to collect Node phases. If the parent supplies `onPhase`, it replaces that fallback; wire exactly `record => telemetry.phase(record)` once, not both forwarding paths. Do not install an async sink on this synchronous port. Existing `onTerminal` and `onDrain` callbacks are unchanged.

`SourceFacades.snapshot()` now adds cumulative safe-integer `unknownRemoteOutcomes` per source. It records the original settlement report's bounded0/1unknown value once, before durable settlement acknowledgement. An invalid/rejected original settlement promise retains the existing conservative classification (`debt`, HTTP unknown1). Unknown remote outcomes are cumulative reports, not current active remote tasks, debt reservations or evidence of remote shutdown. The global `remote_unknown` phase/counter emits only for `local_io`; per-source resource counters retain their declared scope.

`ResourceMetrics.render()` remains compatible with existing samples. New **optional** fields:

```ts
interface WorkerMetricExtensions {
  // Real Node histogram p99 in ms. Omit if unconfigured, null before a valid sample.
  readonly eventLoopP99Ms?: number | null;
  readonly sources: {
    readonly id: string;
    readonly capacityScope: "local_io" | "local_and_remote";
    readonly active: number;
    readonly queued: number;
    readonly debt: number;
    readonly businessCalls?: number;
    readonly controlStatements?: number;
    readonly unknownRemoteOutcomes?: number;
  }[];
}
```

Parent wiring for the reference composition should obtain one fresh `postgres.snapshot()`, `delivery.snapshot()` and `engine.sources.snapshot()` per scrape. For the registered PostgreSQL source set `businessCalls=postgres.businessStatements`, `controlStatements=postgres.controlStatements`, `unknownRemoteOutcomes=facadeEntry.unknownRemoteOutcomes`. For HTTP set `businessCalls=delivery.businessRequests`, omit `controlStatements`, and pass that source's own unknown counter. Do not infer either adapter cost from phase completion, count retries that did not happen or merge remote unknowns into active/debt gauges.

The parent owns actual Node `monitorEventLoopDelay` lifecycle, warmup/sample/reset semantics and nanoseconds→milliseconds conversion. Pass finite0–60000ms or null/omit as defined; stop/disable its histogram on runtime close. The renderer emits `pqe_process_event_loop_delay_seconds` only for an actual numeric sample. New optional source families are emitted only when provided: `pqe_source_business_calls_total`, `pqe_db_control_statements_total`, `pqe_source_remote_outcomes_unknown_total`. Their fixed labels are registered source and declared capacity scope.

If public API support is desired, parent explicit exports should include `TelemetryPhase`, its finite vocabulary types/constants as appropriate, and `phaseRecordSchema`/`PhaseRecord`. No export/root configuration path was edited here. Native strict resource snapshots may need to acknowledge the additive facade counter and bounded `recentPhases` diagnostic field; do not loosen unrelated schemas. Private JSON diagnostic size and full text size must be checked for the actual reference configuration after build.

## Truthful metric interpretation

| Observation                  | Actual boundary                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| preparation admission        | Engine/owner preparation gate; rejected pre-owner work performs no request/auth I/O                                                                                                                     |
| preparation                  | Core owner creation through prepared request/identity/domain context, including its admission wait; failures before preparation I/O remain visible                                                      |
| execution admission          | Original execution lease acquire wait; no extra grant or retry                                                                                                                                          |
| source queue                 | Original registered source admission wait; success means a lease was returned, not remote work executed                                                                                                 |
| source intent/acquired ACK   | Original durable authority await; acquired ACK begins **after** physical acquisition, so it is not driver pool acquire latency                                                                          |
| source dispatch              | Existing adapter `start()` invocation attempt; no remote execution/success assertion                                                                                                                    |
| loader                       | Logical loader-await completion/rejection; existing final monotonic acceptance validation still applies                                                                                                 |
| publication                  | Existing accepted encoded event queue transfer; counts actual encoder byte length, including its framing; B's internal events are not wire NDJSON                                                       |
| initial enqueue              | Core owner creation to accepted initial publication; excludes HTTP time before core owner creation                                                                                                      |
| writer accepted/output bytes | Node `response.write(bytes)` accepted query payload; excludes HTTP headers and proves no browser receipt                                                                                                |
| writer buffer high water     | Maximum observed `ServerResponse.writableLength` immediately after query write, including Node framing; not application channel reservation or OS TCP queue                                             |
| initial write                | HTTP handler start to the initial query payload's Node-writer acceptance; no enrichment-only/error/health/metrics sample                                                                                |
| cell/group outcome           | Only whole validated accepted patches/pending resolution or validated D response. Cells aggregate counts by status/reason; group failure reason is its first incomplete category, not every cell reason |
| cleanup/cancellation cleanup | Logical cleanup start/first explicit cancellation to report disposition; missing transport acknowledgement and physical uncertainty retain ownership                                                    |
| late cleanup                 | Later positive original settlement/transport acknowledgement releases previously quarantined ownership; not timer-based debt clearing                                                                   |
| interruption/protocol fault  | Server-observed interrupted query write/close or rejected validated publication/aggregate; not a substitute for SDK/browser EOF telemetry                                                               |

Global stage/outcome counters, finite reason aggregates and fixed-stage histograms avoid a query×stage×task label product. Correlation request/operation IDs live only in bounded private rings. There are no tenant/principal/group/entity/address/URL/error-text labels. Diagnostic rings overwrite oldest records and never promise a complete trace history or an OpenTelemetry exporter.

Collector bounds are128terminal records,32source spans and32phase records;64registered query IDs plus synthetic unregistered;22fixed stages,12outcomes,17reasons,10task kinds. Actual legal stage combinations are narrower than the cross product. Histograms retain only the13fixed timed stages, without per-query/task multiplication. Writer/phase byte observations are bounded independently. Collector text is capped at196608bytes; maximal legal phase aggregates with64query IDs plus16registered resource sources are tested beneath the existing262144-byte text endpoint cap. The parent must retain that final encoded-response guard when adding other private families.

## Focused executed checks and remaining gates

The focused command `node --test tests/pro-telemetry.test.ts tests/pro-instrumentation.test.ts tests/pro-engine.test.ts tests/pro-source-breaker.test.ts` passes40tests:11collector/resource/assets,4new instrumentation,20existing engine/lifecycle and5breaker/feature tests. File-scoped zero-warning ESLint, Prettier and read-only owned-path TypeScript diagnostics are recorded under `docs/operations/evidence/phase/`. No thresholds/deadlines/assertions were weakened. The test anchor normalization was corrected to validate real Markdown heading slugs after adding the existing comma-bearing incident heading link.

Pure tests prove source calls/grants remain exactly root+one group when every observer throws, initial precedes optional dispatch, original unsettled source retains its lease, local-only unknown increments once without invented debt, missing transport acknowledgement quarantines until explicit closure, and a throwing writer observer does not alter drain/write ownership. Controlled Node response buffering is component proof, not a real slow-reader/TCP/proxy campaign.

Parent must run full quality/test/build, refresh tarball/images/frozen hashes and relevant native PG17/18/proxy/browser/cancellation/drain/distributed regressions before release. Actual controller/provider budget/pool/role-slot metrics, event-loop lifecycle, independent offered load, physical driver-acquire observation, SDK-side EOF telemetry, promtool/Grafana/notification/operations exercises and complete frozen performance/soak acceptance remain parent-owned or explicitly unqualified. No old failed debt was touched or reclassified, and the new candidate profile allowlist was not changed.

This is a finished source checkpoint. Stop editing these shared paths until the parent integrates and qualifies the candidate.
