# Telemetry contract and deployment integration

This document describes the current telemetry integration and the operations artifacts from 26 October 2026. Authored dashboards, alert rules and focused pure tests are not a completed operations exercise or PRO-19 acceptance. The parent owns reference-runtime integration and guarded native qualification.

## Collection and meaning

Configure `BoundedTelemetry` once on the engine. `QueryServer` delivers each HTTP terminal observation to that collector unless the server has its own `onTerminal` callback. If an explicit callback diverts records elsewhere, the engine still counts logical outcomes. Check that override when logical counters advance without matching HTTP observations.

Only HTTP requests with an execution or enrichment handle produce a terminal record. A problem response before the first query event can carry `logical: "preinitial_failed"` and `transport: "interrupted"` even when the problem document reached the caller. A `quarantined` cleanup observation remains in the counters after late release. Use the live quarantine gauge for current occupancy.

`BoundedTelemetry` accepts only strict runtime-validated plain data records. Unknown keys, symbols, accessors, exotic prototypes, invalid phase/outcome pairs, invalid durations and out-of-range group counts are rejected. Rejections increment a saturating counter without recording the rejected payload. The registry accepts 1–64 distinct query identifiers. The engine also emits its synthetic `unregistered` query label for preinitial failures before query selection. Metric labels never contain request, operation, tenant, principal, product, destination, raw URL or error text.

The collector keeps at most 128 copied immutable HTTP terminal records, 32 copied immutable source spans and 32 bounded phase observations. Query counters have at most 325 keys, HTTP terminal counters at most 12 keys and source phase counters at most 28 keys. Duration histograms have three route keys each. Rings overwrite the oldest records. Restarting the process resets the counters and rings. There is no timer, queue, network client, exporter dependency, sampling worker or unbounded asynchronous sink. Reserve fixed collector/process overhead separately from request-owned memory. Load qualification must still measure real RSS and heap.

A source span correlates the server-generated request ID and operation ID with the configured source ID. Logical `success/failed` and physical `settled/debt` are validated as separate phases. Both phases may exist for one operation: do not sum them as business calls. Logical success cannot release physical debt. These bounded records are structured correlation records, not a full OpenTelemetry trace exporter or replay log.

| Emitted family                                               | Meaning                                                                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `pqe_requests_total{query,outcome}`                          | Engine logical outcomes, including preinitial failures that own an execution handle; not every rejected HTTP request                       |
| `pqe_transport_terminals_total{operation,transport,cleanup}` | HTTP final observations after handle cleanup acknowledgement                                                                               |
| `pqe_http_terminal_seconds{operation}`                       | HTTP start to final terminal observation, including cleanup; not browser full latency or pure logical execution time                       |
| `pqe_execution_initial_seconds{operation}`                   | After preparation, before execution admission through accepted initial publication; excludes preparation, transport write and browser time |
| `pqe_source_phase_outcomes_total{task,phase,outcome}`        | Observed source logical/physical phase outcomes, without high-cardinality source IDs                                                       |
| `pqe_telemetry_rejected_total`                               | Invalid instrumentation records, with no raw payload retention                                                                             |

Histograms use fixed seconds buckets `.005,.01,.025,.05,.1,.2,.4,.8,1.5,3,5,+Inf`. Their cumulative buckets, sum and count remain bounded; they are not raw sample storage. A `null` root duration means absent measurement and does not create a zero-latency sample. The execution-to-initial and HTTP-terminal families deliberately do not impersonate the specification's unimplemented enqueue/write/preparation/queue/acquire/browser SLIs.

`ResourceMetrics` takes a startup-owned source registry (1–16 distinct IDs). Each scrape must supply exactly that set with declared `local_io`/`local_and_remote` scopes, finite nonnegative safe integer gauges, readiness/drain state, process memory and current engine ownership. Missing/duplicate/foreign sources or unknown fields fail the scrape instead of producing zero. The host supplies this sample directly from trusted runtime snapshots; this is not a public payload parser. It must not pass external objects, accessors or network bodies to the renderer.

## OpenTelemetry export

`new BoundedTelemetry(queries, { exporter })` passes every accepted aggregate to a `TelemetryMetricsExporter` once, after validation and after the local count, with the same label keys and values as the Prometheus text. `openTelemetryMetrics(meter)` (`src/telemetry/opentelemetry.ts`) is the exporter for a host's OpenTelemetry `Meter`; the packages do not depend on OpenTelemetry, and the meter's type is declared structurally (`OpenTelemetryMeter`). It creates the instruments once:

| Prometheus family                                                                 | OpenTelemetry instrument                                                             | Kind                                       |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------ |
| `pqe_*_total` counts                                                              | the same name without `_total`, no unit                                              | counter                                    |
| `pqe_publication_bytes_total`, `pqe_output_bytes_total`                           | `pqe_publication`, `pqe_output`, unit `By`                                           | counter                                    |
| `pqe_http_terminal_seconds`, `pqe_execution_initial_seconds`, `pqe_phase_seconds` | the same name without `_seconds`, unit `s`, the buckets above as explicit boundaries | histogram                                  |
| `pqe_writer_buffer_high_water_bytes`                                              | `pqe_writer_buffer_high_water`, unit `By`                                            | observable gauge, the last high-water mark |

`openTelemetryInstruments` lists the exact names. A throwing exporter changes neither execution nor the local aggregates; `exportFailures()` counts its failures. `tests/pro-opentelemetry.test.ts` checks the exporter against the real `@opentelemetry/sdk-metrics` (a development dependency only). The metrics exporter keeps retrospective source records in the bounded diagnostic ring.

## Execution traces

Since 0.5.0, the optional [tracing adapter](../../packages/README.md#traces-with-opentelemetry) starts a `pqe.execution` span under the active host context. Each `pqe.source.call` child includes admission time. The host SDK controls sampling and export. Enabling the metrics exporter alone does not start spans.

Read `pqe.execution.outcome` alongside `pqe.cleanup.disposition`. A query can finish while cleanup has quarantined capacity. A cancelled source span marks the end of the logical call. Use settlement records to establish when the physical work stopped. The execution span ends at the first cleanup report, so later recovery falls outside that span.

## Scrape boundary

The reference worker protects JSON `/metrics` and text `/metrics/prometheus` with the same hashed bearer credential and verified TLS. The public Nginx path denies the `/metrics` prefix. The phase additions require a fresh compiled/native regression before acceptance; no production deployment is claimed here.

Text metrics contain only `telemetry.prometheus()` plus registered `ResourceMetrics` aggregates, use `text/plain; version=0.0.4; charset=utf-8`, `Cache-Control: no-store` and a262144-byte writer bound. Collector text is independently bounded at196608bytes. Private JSON diagnostics retain bounded correlation rings; text metrics never contain them. Never store the bearer credential in dashboard JSON, scrape URL, evidence or Git. Mount credential/CA files privately, verify hostname/CA and restrict the metrics network. See [phase wiring](handoff-phase.md) for the actual optional resource cost/event-loop contract.

A scrape must expose its own failure (`up=0`), not return an old successful response or fabricated zeros. Add only bounded deployment labels such as role/profile/instance from operator-owned configuration; never derive them from request headers. Static worker replicas have finite target labels; retain old target series according to host retention policy.

## Dashboard and alert assets

- `ops/observability/dashboard.json`: importable Grafana Prometheus dashboard, datasource selected by operator. Route `operation` is transport variant; do not compare variants without identical cohorts/data/budgets.
- `ops/observability/alerts.rules.json`: JSON-formatted YAML rule document for Prometheus. Validate with `promtool check rules ops/observability/alerts.rules.json` in the pinned operations tool image before deployment. No Prometheus/Grafana binary or image was installed or run by this track.

Safety alerts use the reference frozen memory limits and debt ownership invariants. A 15-second scrape/evaluation interval is detection cadence, not permission to exceed a qualification gate between samples. Readiness and scrape alerts use a short 30-second noise guard; debt/quarantine/memory rules use no persistence delay. The nine authored rules are not an approved production paging policy: assign on-call ownership and routing, test delivery, and set availability/completeness burn thresholds from approved SLOs before a deployment. Intended cancellation must be separated from service error before any availability burn rule.

## Privacy and retention

Only server-generated correlation identifiers and configured query/source IDs belong in records. Never reuse user identity, authorization context, SQL parameters, destination tokens, JWTs, headers, cursor bodies or provider payloads as those IDs. A syntactically valid string is not a privacy guarantee; the host owns provenance.

Diagnostic rings are sensitive private operator data. The default collector has no persistent log sink. If the host adds one, specify access controls, retention duration, deletion policy, redaction review and bounded failure behavior before enabling it. Do not capture heap dumps or raw process environments into public evidence; use protected incident storage with a separate review. Counters may reset on restart: use `rate`/`increase`, not raw subtraction across generations.

## Phase observations and remaining boundaries

The optional synchronous `Telemetry.phase` port now records truthful preparation/preparation-admission/execution-admission, source queue, intent/acquired/settlement acknowledgement, logical loader boundary, initial enqueue/write, encoded publication/writer bytes, writer buffer high water, published cell/group outcomes/reasons, cleanup/cancellation cleanup/late release, protocol faults and server-observed interruption. No observer owns a grant or settlement; synchronous exceptions are contained. No new source call, retry, timer, cancellation acknowledgement or resource release is introduced by observation.

Phase histograms are global fixed-stage aggregates; phase outcomes have only stage/outcome labels, reasons are a separate finite aggregate, and published cells use fixed outcome/reason labels with weighted cell counts. Source attempts are labeled only by task kind. Correlation IDs remain bounded ring fields. Missing events are not generated as zero samples. `source_acquired_ack` measures the durable ACK after physical acquisition; it is not physical driver acquisition latency. `loader` observes the logical loader-await boundary; existing final deadline validation still decides acceptance. Initial enqueue starts at core owner creation, initial write at HTTP handler start; neither proves browser receipt, and different origins must not be subtracted as a network duration.

`source_settle_ack` measures the existing original `authority.settle` promise on normal and pre-dispatch cleanup paths. A pending or failed acknowledgement retains its existing lease/debt ownership; the observer never supplies release proof. Fixed `control_unavailable`, `control_rejected`, `generation_fenced` and `stale_authority` reasons identify control failures without retaining raw causes; overload uses its existing fixed reason. These records use the existing bounded rings and metric writer limits. [Actual-facade tests](../evidence/pro/2026-10-27-settlement-ack-telemetry/report.md) verify pending ownership, fail-closed rejection, sanitized reasons and observer failure containment.

The source facade adds cumulative `unknownRemoteOutcomes` from original settlement reports (including conservative invalid-report classification), once per original operation. This counter is separate from debt and never counts active remote work. Its global unknown-outcome phase is emitted only for `local_io`. Host-wired per-source counters retain the declared scope so strict uncertainty cannot masquerade as local-only cleanup.

Parent composition still owns actual adapter business/control-cost and event-loop histogram wiring, physical driver acquire instrumentation, SDK-side EOF/protocol observations, independent offered load, physical cancel/probe pools and durable controller/provider/role-slot metrics. Actual browser first/full timing comes from the validated browser path, not clock subtraction. Controller/provider operations exercises and final native evidence remain unqualified until the parent records them. Empty panels remain missing evidence; never infer remote settlement, zero debt or production SLO achievement from missing data.
