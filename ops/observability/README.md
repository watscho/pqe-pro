# PQE reference observability assets

These private, provider-independent assets use the metric contract in `docs/operations/telemetry.md`. They contain no credentials, source data, tenant identifiers, external runtime resources or deployment automation. They do not modify a running monitoring service.

Import `dashboard.json` into an operator-owned Grafana instance and select its private Prometheus datasource. Configure a verified-TLS, bearer-file-protected scrape only after the parent wires the private text endpoint. Do not route that endpoint publicly. The worker `/metrics` is private JSON; `/metrics/prometheus` is private aggregate text. Keep both denied on public routing and preserve verified TLS/bearer authentication. New phase and optional host cost/event-loop fields require fresh parent-native qualification.

`alerts.rules.json` is a JSON-formatted YAML Prometheus rule document. Run the pinned deployment tool's `promtool check rules` and a rule evaluation/delivery exercise before use. JSON and expression references are checked by focused repository tests; no real Prometheus/Grafana validation or notification delivery is claimed here. Alert annotations point to repository runbooks; the deployment owner must convert them to the approved internal documentation base URL.

Do not copy dashboard panel results into RC performance acceptance. Frozen workload evidence distinguishes browser first/full, logical outcome, HTTP cleanup, physical debt and durable generation reservations. Dashboard execution-to-initial latency is neither browser first-useful latency nor server enqueue latency.

The reference alert set now imports both `alerts.rules.json` and `component.rules.json`: fourteen production-reference alerts cover worker ownership/memory/readiness, all three scrape roles, missing roles and durable controller/provider debt/pool fencing. Qualification-only proposal rules and dashboard recording wrappers are test assets and are not deployed imports. See `docs/operations/reference-alert-adoption.md`. The guarded offline evaluator is `node scripts/qualification/observability.mjs --execute`; it creates local evidence and sends no external notification.
