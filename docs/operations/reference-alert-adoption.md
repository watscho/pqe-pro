# Reference alert adoption

## Decision and scope

Before candidate measurement freeze, the parent explicitly adopted four existing control/provider diagnostic rules into the reference production rule assets. This changes authored reference policy; it performs no deployment. `ops/observability/component.rules.json` contains `PqeControlDebt`, `PqeStoreQueue`, `PqeStoreFenced` and `PqeProviderUnknown`. Expressions, severities and persistence match the qualified proposals exactly. Production names and labels contain no qualification marker. Metric component labels remain control/provider; no static label overwrites that identity.

The original four `PqeQualification*` rules remain separate synthetic proposal-conformance fixtures. They are not a second production rule import. Reference operators import both files under `ops/observability/`, excluding qualification-only assets.

## Component ownership and pressure

Control debt and unidentified operations fire immediately and remain charged. Provider ledger unknown units or local debt fire immediately; cancellation acknowledgement does not establish source settlement. A fenced control/provider store fires immediately and never reopens through this alert policy. A nonempty bounded store queue requires 30 seconds before firing. Diagnose original ownership, authority and physical settlement using the recovery runbooks; do not enlarge pools, clear ledgers or replace settlement with elapsed time.

Retained unidentified-debt and permanently fenced-pool fixtures are copied without altering their input series into adopted-rule cases. Positive known settlement may clear its own series; unknown ownership remains firing. Worker memory, physical debt and readiness expressions and persistence remain unchanged.

## Missing role and scrape failures

`PqeMetricsUnavailable` now selects exactly the three reference jobs `pqe-worker`, `pqe-control`, and `pqe-provider`, retaining 30-second persistence. A failed configured scrape is different from a role with no series. `PqeMissingMetricsRole` evaluates three exact `absent(up{job="..."})` selectors, also persisting for 30 seconds. At most three role-absence alerts exist; an absence alert has a fixed job label and no invented instance label. A present failed scrape remains observable through MetricsUnavailable, even though absence is false.

Role presence does not prove that every expected instance exists or that every exporter family is present. Deployment-specific service discovery must supply per-instance inventory, protected scrape credentials/TLS, readiness semantics, routing, inhibition and delivery. Test Grafana rendering, real alert delivery, stale-series timing and Prometheus availability separately. These synthetic fixtures do not establish those properties.

## Parent integration and verification

There are 10 worker/reference availability rules plus four adopted component rules: 14 production alerts, four qualification-only alerts, 24 unchanged dashboard recordings, 27 synthetic scenario groups and 89 explicit alert assertions. All role scrape/absence cases include pending, firing and recovery; a fully absent reference has exactly three role alerts. The existing metric-name-preserving `label_replace` dashboard wrapper is unchanged.

The parent-owned `scripts/qualification/observability.mjs` currently has fixed asset indices. Append `ops/observability/component.rules.json` to its assets (index 8), preserving existing indices, and include `assets[8]` in its `check rules` paths alongside indices 0, 3 and 5. This also binds the new bytes into pre/post execution hashes. Both fixture rule imports already include the adopted file; their evaluation order includes `pqe-reference-component-safety`. Do not run the old tool and claim complete standalone rule-file hashing before adding that wiring.

Run the focused pure contract suite and scoped lint/format first. Parent then runs the unchanged pinned, offline promtool identity through its guarded shared queue. Preserve failed evidence and freeze the resulting asset hashes before performance measurement. No native promtool, Docker, network, build, live scrape, dashboard render or delivery was executed by this authoring track.

## Authoring checkpoint

Executed after all owned edits:

```sh
node --test tests/qualification/operations.test.mjs
node_modules/.bin/eslint tests/qualification/operations.test.mjs --max-warnings 0
node_modules/.bin/prettier --check ops/observability/alerts.rules.json ops/observability/component.rules.json ops/observability-qualification/contract.json ops/observability-qualification/prometheus.fixture.json ops/observability-qualification/rules.test.json tests/qualification/operations.test.mjs docs/operations/reference-alert-adoption.md
```

Nine pure tests pass without skips or failures; zero-warning ESLint and scoped Prettier pass. These tests bind exact rule expressions, counts, fixture imports, exporter metric names, runbook anchors and SHA-256 asset bytes. They do not execute PromQL. Parent must execute real promtool before accepting the new synthetic expectations.

Changed paths are the seven paths in the scoped Prettier command. Historical qualification component rules, both dashboards and dashboard recording bytes are unchanged. Parent-owned runner, source, acceptance/status documents and terminal-fault files were not edited in this task. This is a stopped authoring checkpoint, with no production deployment or RC certification claim.
