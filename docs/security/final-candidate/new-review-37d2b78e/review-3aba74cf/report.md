# Independent static source review — 3aba74cf

Date: 27 October 2026, Asia/Tbilisi. Source: `3aba74cff9ee1c2811391fabf9ed7257eb7cdef0f8cf78f760b45dd8186976d5`, 602 manifested inputs, rooted at `docs/evidence/pro/2026-10-27-current-3aba74cf-review/source/`.

The current maintained source assessment is complete by the independently reviewed source-1069 baseline and exhaustive current delta, with the PostgreSQL cancellation lifecycle re-examined after the failed smoke report. One source lifecycle/qualification issue remains open, L1 below. No additional reportable security vulnerability was established in the new measurement/collector delta. This is not candidate clearance: the PG18 smoke failed, actual rebuilt package/image bindings remain pending and no selected security receipt was updated.

## L1 — P2: cancellation can interrupt backend identity discovery

In the frozen `src/execution/infrastructure/postgres/source.ts:303-312`, cancel transport becomes eligible when `client` and BackendKeyData `key` exist. The key is assigned at lines 354–355, before the awaited backend identity SELECT at lines 357–363 has assigned `metadata`.

An abort delivered while that SELECT is pending can therefore start a CancelRequest against the identity query itself. If the identity query rejects before assignment, cleanup destroys the client but line 415 deliberately requires `metadata !== undefined` before attempting the independent PID/backend-start absence proof. With no metadata, the report at lines 424–439 remains debt and readiness is fenced. This is a concrete source ordering window and a possible way for cancellation during acquisition to strand an unidentified reservation. The conservative retention is the correct safety response once identity is lost; it must not be replaced by elapsed-time, backend-count or transport-close release.

This review did not execute the race or establish it as the cause of the observed PG18 smoke failure. Pool connection failure, metadata failure/cutoff or other uncertainty can also leave missing identity. The retained NULL-identity debt row does not distinguish those causes. No exploit, cross-tenant disclosure or premature capacity release is claimed.

The forthcoming narrow implementation must preserve cancellation intent without cancelling the identity-discovery statement before full identity is available, retain bounded cleanup and all original physical leases, and include deterministic actual-adapter evidence of the relevant ordering. Existing business-statement cancellation/settlement behavior and genuine uncertain-cutoff retention must remain intact. The parent owns execution and will provide a separately frozen fix; unfinished working-tree changes were not read. Original orphan reservations remain authoritative regardless of a later successful regression.

## Review coverage and identity

The ordered current manifest file map independently recomputes to `3aba74cf...`. Comparison with the last complete independent source assessment, `1069c20f...`, establishes 577 unchanged inputs, 21 modified inputs, four additions and no removal. The 15 CTE/admission/profile/warmup inputs previously reviewed match their final supplied delta identities exactly, including the corrected shared profile target and runner ports. The remaining nine performance/collector/test inputs and README change were read as complete files or complete diffs with supporting code context.

Targeted current-snapshot hashes matched for the ten newly reviewed performance/README files and the PostgreSQL source revisited for L1. No broad 602-file repeat or image checksum sweep was performed. Source-map byte identity is separate from semantic review; no count of hashed files is presented as source audit coverage. The source-1069 baseline, prior preliminary findings and port-issue closures remain unchanged historical records.

The 602-input inventory consists of 132 source inputs, 146 test inputs, 29 scripts, 268 operations inputs, four infrastructure inputs, four specification/status documents, one CI workflow and 18 root/configuration inputs. Notice payloads remain non-executable data, with legal assurance excluded.

Unchanged trust boundaries remain those independently traced in the baseline: bounded preparation/admission and ownership transfer; trusted OIDC/current domain authorization and D reauthorization; cursor bindings; authority epochs/idempotency/generation budgets; fencing and positive settlement; fixed SQL/read-only RLS/TLS/driver qualification; HTTP/provider ownership; framing/publication/backpressure; browser/React/SSR ownership/privacy; private configuration/telemetry/distribution; owned local fleet/bootstrap/fault/watchdog/cleanup; and artifact/CI/evidence integrity. L1 refines the lifecycle assessment of the unchanged PostgreSQL source after the new operational observation.

## Earlier deltas in this exact source

The two data-modifying CTEs preserve the command transaction, generation/authority/budget locks and scoped committed-outcome publication. Intent insertion feeds exactly one generation counter update; acquisition feeds resource insertion through RETURNING and requires one updated operation independently of an allowed resource conflict. Native assertions use genuine precommitted intents and bounded read-only backend identities, test rollback/no-resource/no-outcome negatives and stable backend reuse, and retain cleanup/fence failures.

AuthorityClient now wraps local gate failure before any RPC construction as definitive not_started with the original cause. The original post-dispatch lookup and uncertainty handling remains. That classification does not erase old remote uncertainty. The supplied two zero-RPC regressions were read previously and their exact versions match this snapshot.

Three explicit profile namespaces have fixed independent paths/ports and unchanged manifest/container/database/TLS/ambient-override guards. The credential-free frozen target metadata is shared by strict manifest validation and the watchdog. Active ports are exactly 56632/57632/58632; Q1/Q2 from the earlier subset are closed in this snapshot. No arbitrary namespace/DSN/path or old-ledger release was introduced. The mass-cancellation setup declares and validates cold grouped plus six concurrent full root warmups, then requires zero active/resource/debt state and an independent no-active-SQL/no-transaction precondition before the unchanged cancellation wave.

The README accurately distinguishes private engine/reference roles, the retained historical lab, undecided licensing and pending complete RC qualification. It does not claim performance or production acceptance.

## Internal performance evidence v2

The comparison schedule has eighteen fixed-variant 60-second windows at 30 fleet-wide logical attempts/s, two equally populated domains per window, unchanged rotations and 120-second warmup. This gives 32,400 measured attempts, 10,800 per variant and 5,400 per domain/variant. Stress/skew/soak schedules, cancellation intent, source/admission limits, timing/memory/cost thresholds and two 7,200-second active soak requirements remain unchanged. CPU/RSS are explicitly whole-window engine costs; there is no per-domain process CPU attribution claim.

`attemptResultSchema` versions internal evidence at 2, bounds request IDs, rejects duplicate IDs and requires an initial-first root ID. Browser observation captures bounded response IDs, requires the validated public initial ID to match the first response and preserves the original transport/deadline/close path. D supplies two distinct boundaries and both remain under its first-fetch budget. Public protocolVersion stays 1.

`Cohorts` bounds comparison joins at 1,800 attempts and at most two IDs per attempt; only all-full, no-cancellation/error/skip comparison outcomes enter that attribution path. It requires exact task/source/generation membership and one proof per attempt. Private root observations associate request IDs with the observed worker, reject duplicates/changed records and require root timing on the root boundary and null root timing on D enrichment. Overlapping identical terminal-ring samples are allowed. Noncomparison stress/skew/soak retains six aggregate cohorts and per-worker bounded terminal maps, with no duration-growing request-ID join. Histogram pooling merges fixed-bin counts rather than averaging p95 values.

The read-only intent lookup reuses the existing control observer after comparison quiescence. It selects only generation, operation ID, source, phase, identity-presence and unknown-outcome fields, with at most 32 attempts/64 IDs per query and LIMIT 257 followed by a maximum-256-row schema. It journals neither resource identity payloads, SQL parameters, credentials nor provider bodies. It adds no equivalent query during active soaks. Query timeout is still a runtime qualification boundary; a limited result count does not bound scan work on a large ledger.

Identity-bearing settled intents are attribution records, not an independent SQL dispatch trace. In particular, the acquired flag is derived from non-null resource identity and cannot alone prove adapter execution. In the restricted all-full reference comparison, exact task attribution is independently corroborated in producer and collector against actual `businessByKind` and delivery `businessRequests` deltas. That supports aggregate-counter-corroborated domain attribution; it does not create per-domain SQL event instrumentation or an equivalent claim for cancellation/stress.

The final collector rejects historical v1 records and reconstructs domain histograms, ID/root joins, intent counts, adapter-counter deltas and window worker/controller CPU from raw records. It compares reconstructed values to summaries, checks counter reset/coverage, independently checks each rotation triple and the pooled variants, and retains existing raw file/line/queue, timing, GC, memory, source-absence and immutable artifact gates. Corruption tests cover identities, witnesses, summaries/costs, counters, duplicate proofs and missing data. The 65,536-byte journal record and one-MiB writer queue caps remain fail-closed. These are reviewed controls and authored cases, not reviewer-executed measurement acceptance.

## Executed evidence and retained debt

The inspected corrected-integration receipt records quality, units, qualification contracts, specification and build exits 0 against source 3aba with no source drift. The parent reports native coordination and mass cancellation passing on both versions; none was executed by this reviewer.

The inspected post-smoke PG17 join receipt is explicitly limited to 50 full non-cancellation attempts, 67 boundary IDs and 265 settled intent rows; its three read-only lookups peak at 4.37 ms under the unchanged 500-ms query timeout. It records a 24,116-byte maximum line in that small preflight and explicitly claims neither per-domain executed SQL nor a comparison/performance gate. This is useful native boundary evidence, not an eighteen-window or long-soak result and not a cost bound for a larger generation ledger.

The inspected PG18 smoke-debt receipt records orphan generation `3f7a333e-3da6-4a35-b80f-c4732a293138`, one data authorization operation in debt with NULL resource identity and allocations of 13 source plus six provider units. Its independent read-only observations report zero other backends/transactions, but `debtModified` is false and the reservations remain charged. The earlier component and retained candidate-20261026 ledgers also remain historical/authoritative. Backend absence on any profile is not permission to release an unidentified intent or reuse another server's reservation. This review performs or recommends no automatic debt clearing.

No comparison, stress, skew or two-hour soak acceptance is established for this source. The failed PG18 smoke remains failed. Its cause remains unconfirmed pending deterministic lifecycle evidence and a separately frozen change. Actual rebuilt package/images have not yet been supplied for independent binding, and the selected security receipt remains the historical source-1069 receipt.

## Method and next boundary

Only ordinary source/diff/search/JSON/SHA-256 reads and new English review-output writes were used. No application/project code, test, compiler/build, formal scanner/preflight/finalizer, Docker, PostgreSQL, browser, external network, workload, fault, migration or installation was executed. No private runtime configuration/credential, maintained input, ledger/debt, parent evidence or prior independent receipt was changed. No additional agent/chat was contacted.

The two operational handoffs were read as context outside this manifested snapshot; the actual immutable code was the authority. Fresh advisories, exhaustive third-party/base-OS analysis, arbitrary downstream deployments/adapters and legal approval remain excluded and unclaimed.

Review the forthcoming exact lifecycle fix and deterministic evidence, compare its full immutable source delta, and bind actual rebuilt package/role images before considering any current security receipt. Parent-owned native qualification, physical cleanup and all measurement/soak/RC gates remain separate and open.
