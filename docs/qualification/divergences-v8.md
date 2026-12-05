# Divergence review of freeze v8

Recorded 5 December 2026. This is the verbatim decision document produced by a read-only review of the 125 "Known divergences" entries on the domain and engineering pages, against the code and the specification. It is the input for v9; the owner decisions taken on it are in [decisions.md](decisions.md) and the work plan in [v9-plan.md](v9-plan.md). Per-entry records with code and specification quotes are in [divergences-v8-items.json](divergences-v8-items.json).

Nothing in the repository was changed. I checked these claims against the code: G1-04, G1-05, G1-09, G1-14, G1-19/G3-04, G1-20, G1-21, G2-01/G2-12, G2-02, G2-05, G2-19, G2-27, G2-30, G3-01, G3-05, G4-06, G4-09, G4-17 and G4-18. I also looked at how the stress harness classifies outcomes. When I started, no qualification process or `.lock` file was running.

## 1. Summary

- **125 entries** (G1 30, G2 30, G3 30, G4 35). 109 are confirmed, 15 are partly confirmed and 1 is refuted (G1-15).
- **19 are not divergences.** 12 are classified as not a divergence (G1-15, the one refuted entry, is among them). 7 are notes about the domain pages only.
- Merging duplicates folds 45 entries into 19 clusters, which leaves **about 99 distinct issues**.
- Corrections to the input list:
  - **G1-05:** the reference catalog PostgreSQL capacity is **6**, not 20. `postgresSourceConfigSchema` allows at most 6, and `src/reference/runtime.ts` requires exactly 6. So 32 preparation slots compete for 6 source slots, which makes the issue worse.
  - **G1-04:** the stress harness counts 504 as a failure (see section 7). This is a concrete risk to the pending run.
  - **G1-13/G1-28:** the code is right and only the specification text changes. The input said "spec".
  - **G2-27:** `verify-pro.mjs` already requires `PQE_PRO_QUALIFICATION_SET` to match the active set. The remaining gap is limited to scoped `tests/pro/run.mjs` runs and profile I/O.

**The five that matter most:**

1. **G2-19, no tenant predicates in packaged SQL (high, security).** Every Catalog and Work Items statement relies on row-level security alone, and §20 requires a tenant predicate in every business query. `catalog.authorize` even counts `catalog.products WHERE id=ANY($4)` without a tenant filter.
2. **G1-04, execution-admission codes are reversed (medium, client contract).** When the 25 ms execution admission expires, the client gets 504 `PREPARATION_TIMEOUT` instead of 503 `OVERLOADED`. The stress gate accepts 503 but counts a timeout as a failure.
3. **G3-01/G3-23/G3-03, a truncated stream is reported as a protocol error (medium, client contract).** `QueryStore` reports EOF without complete, and network failures in the middle of the body, as `PROTOCOL_ERROR`, and pending cells stay pending. This breaks the "EOF without complete is an interruption" rule in AGENTS.md and spec §17.3. The test `tests/pro-browser-store.test.ts:165` asserts this wrong behaviour.
4. **G1-21, deep or large request bodies give 500 (medium, correctness).** A body of depth 9 to 12, or with more than 4096 nodes, passes `readRequestBody` (maxDepth 12, no node limit). It then fails `assertPlain` with a plain Error and is answered 500 `INTERNAL_ERROR` instead of 400 `INVALID_REQUEST`.
5. **G1-05, preparation calls use root priority at the source gate (medium, correctness/scheduling).** Identity and authorization calls take root priority and the root reserve on the shared source gate, which has capacity 6. Preparation waiters with 200 ms deadlines can be granted ahead of admitted roots. Spec §10.3 asks for a separate class below root.

## 2. Merged duplicates

| Cluster                                               | Entries                                                                              | Handled in |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------- |
| Routes `/api/pqe/v1/query` vs `/v1/query/*`           | G1-18, G4-29, route part of G3-04 and G4-31                                          | §5         |
| Response headers                                      | G1-19, G3-04, G4-30, header part of G4-31                                            | §4         |
| Client state and code names                           | G3-02, G3-30, state part of G4-31                                                    | §4         |
| EOF / interruption                                    | G3-01, G3-23 (G3-03 depends on it)                                                   | §3         |
| ROLLBACK vs COMMIT                                    | G1-13, G1-28                                                                         | §5         |
| Timers outside the injected Clock                     | G1-22, G1-29                                                                         | §3         |
| Cancel reason                                         | G1-25 (host side) + G1-12 (telemetry)                                                | §3 / §4    |
| pageSize missing from cursor binding                  | G2-01, G2-12                                                                         | §3         |
| Input strings in characters, control characters       | G2-04, G2-13                                                                         | §3         |
| `INVALID_PAGINATION` plain error                      | G2-09, G2-17                                                                         | §3         |
| Missing enrichment or stats row                       | G2-02 (code), G2-14 (documentation)                                                  | §3         |
| Tenant predicates                                     | G2-19 + tenant part of G2-03                                                         | §3         |
| Control and provider table DDL only in tests          | G2-22, G4-13                                                                         | §4         |
| No owner composition for admit, budget, fence, retire | G2-23, G4-01                                                                         | §4         |
| Debt recovery, `reconcile()`                          | G1-16, G4-04                                                                         | §4 / §5    |
| §7.5 facets and §28 layout                            | G3-09, G3-18, G4-27                                                                  | §5         |
| §5.1 bounded contexts                                 | G2-11, G4-26                                                                         | §5         |
| "Production" in comments                              | G4-14, G4-21                                                                         | §3         |
| Lab legacy (one decision)                             | G1-11, G1-27, G2-07, G2-28, G4-32, G4-33, G4-35 (+ lab parts of G2-06, G2-08, G3-22) | §4         |
| Named-code test gaps                                  | G1-26, G4-08, G4-16, G4-25 (+ G3-11 for the reducer)                                 | §3         |

## 3. Fix in v9

All of these change frozen members (`src`, `tests`, `scripts`, root config), so each one belongs to the v9 candidate only.

| Id(s)                      | Title                                                                                                                            | Side to change                      | Sev. | Files                                                                                                                                                                                                         | Test                                                                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G2-19 (+G2-03 tenant part) | Add `tenant_id=$N` to every packaged business statement and subquery                                                             | code                                | high | `src/catalog/infrastructure/registered-sql.ts`, `src/work-items/infrastructure/sql.ts`, both `registered-query.ts` (pass `context.identity.tenantId`, extend parameter tuples)                                | `tests/pro/domains.test.ts`: fixture with permissive `USING (true)` policy + FORCE RLS proves the predicates alone isolate two tenants with identical IDs                              |
| G2-15                      | Work Items security paths untested (viewer/audit, out-of-board enrichment, second page, private-field scan on Work Items events) | tests                               | med  | `tests/pro/domains.test.ts`                                                                                                                                                                                   | the listed cases                                                                                                                                                                       |
| G1-21                      | Request depth 9–12 or >4096 nodes gives 500                                                                                      | code                                | med  | `src/execution/presentation/node/query-server.ts` (maxDepth 8, maxNodes 4096); `src/execution/application/execution-owner.ts` `#prepareRequest` (map structure errors to `QueryRejection("INVALID_REQUEST")`) | depth-9 body and a 5,000-node body under 16 KiB give 400, no identity call                                                                                                             |
| G2-02 (+G2-14 docs)        | Missing reviews row answers `not_found` instead of `INVALID_RESULT`                                                              | code                                | med  | `registered-sql.ts` `catalog.reviews` (LEFT JOIN products/reviews), `src/catalog/domain/registered-model.ts`, `registered-query.ts` reviews.load                                                              | domains test: deleted reviews row gives `INVALID_RESULT`; inaccessible product gives `not_found`                                                                                       |
| G3-11                      | Reducer rejection codes and store `CLIENT_DEADLINE` untested                                                                     | tests                               | med  | new `tests/pro-progressive-reducer.test.ts`, `tests/pro-browser-store.test.ts`                                                                                                                                | one named case per `ProgressiveReducer.accept` rejection; never-yielding transport gives `CLIENT_DEADLINE`, closed once                                                                |
| G1-04                      | Execution-admission expiry gives 504 `PREPARATION_TIMEOUT`; preparation deadline during that wait gives 503                      | code                                | med  | `execution-owner.ts` around `executions.acquire` (DEADLINE_EXCEEDED → OVERLOADED; on CANCELLED rethrow `preparation.signal.reason`) or `problem.ts`                                                           | extend `tests/pro-preparation-deadline-code.test.ts` with an execution_admission stage, both directions, no root call                                                                  |
| G3-01, G3-23, G3-03        | EOF without complete and network failure mid-body become `PROTOCOL_ERROR`                                                        | code (adds to the `/browser` types) | med  | `src/browser/store.ts` (status `interrupted`, `CLIENT_INTERRUPTED`, tag transport-iterator errors); `src/protocol/progressive.ts` (`interrupt()` closes pending groups, keeps base/ready)                     | rewrite the test at `tests/pro-browser-store.test.ts:165`; transport TypeError after initial gives `CLIENT_INTERRUPTED`; malformed event stays `PROTOCOL_ERROR`; packed consumer types |
| G2-01, G2-12               | Cursor binding omits pageSize                                                                                                    | code                                | med  | both `registered-query.ts`; copied binding in `tests/pro/catalog-pagination.ts`                                                                                                                               | different pageSize gives `INVALID_CURSOR`, same pageSize continues (both domains)                                                                                                      |
| G2-05                      | Delivery without `deliveryContextId` gives FORBIDDEN                                                                             | code                                | med  | `src/catalog/application/registered-query.ts` line 34                                                                                                                                                         | 400 `INVALID_REQUEST`, zero authorizer calls                                                                                                                                           |
| G3-05                      | `fetchTransport` discards pre-initial problem bodies                                                                             | code                                | med  | `src/browser/fetch-transport.ts` (read ≤4 KiB, strict problem schema), `src/browser/comparison-transport.ts`, `store.ts` (typed `REJECTED` + code/status)                                                     | 503 OVERLOADED surfaced; oversized or invalid body gives `TRANSPORT_ERROR` and cancels the reader                                                                                      |
| G1-20                      | Drain and unknown-route answers are `{"error":…}`; problem title is the lower-cased code                                         | code                                | med  | `query-server.ts` lines 373/380, `problem.ts` line 82 (title = `STATUS_CODES[status]`)                                                                                                                        | drain/unknown route return `application/problem+json` with requestId (the unknown-route code is a small choice, see §4)                                                                |
| G3-27                      | `test:postgres` and `dev` skip the run lock; resilience/soak do not check for foreign database clients                           | scripts/tests                       | med  | tests/postgres global helper, `scripts/dev.mjs`, `tests/resilience`, `tests/soak/run.ts`                                                                                                                      | starting with the lock held, or with a foreign backend present, refuses before load                                                                                                    |
| G3-26                      | PostgreSQL and driver versions written as literals into evidence                                                                 | tests/scripts                       | med  | `tests/postgres/qualification.test.ts:57-58`, `scripts/report-fleet.mjs`, `scripts/benchmark.mjs`                                                                                                             | renderer unit test; observed fields on next agreed run                                                                                                                                 |
| G4-11                      | Provider answers 503 for missing Authorization and malformed body                                                                | code                                | med  | `src/reference-provider/presentation/node/server.ts` (401 / 400 / keep 503)                                                                                                                                   | provider server test per failure class                                                                                                                                                 |
| G4-17                      | Provider `debt` field adds transient overdue jobs                                                                                | code                                | med  | `src/reference-provider/application/provider.ts` `snapshot()` + metrics renderer (separate `overdue`)                                                                                                         | overrun raises then lowers overdue; debt unchanged                                                                                                                                     |
| G2-20                      | `tenant_scope` policy without `nullif`; empty tenant_id allowed                                                                  | fixture SQL                         | low  | `tests/pro/source-schema.sql` (CHECK `tenant_id <> ''`, `nullif(current_setting(...),'')`)                                                                                                                    | reset setting sees zero rows; inserting `''` fails                                                                                                                                     |
| G2-27                      | Harness falls back to set `component` when the variable is unset                                                                 | tests                               | low  | `tests/pro/profiles.mjs`, `tests/pro/run.mjs` (call `assertActiveQualification`)                                                                                                                              | `profile-sets.test.mjs`: unset variable fails at I/O entry                                                                                                                             |
| G2-30                      | Lifecycle scripts disabled only by convention                                                                                    | root config                         | low  | `.npmrc` add `ignore-scripts=true`                                                                                                                                                                            | qualification check on `.npmrc`                                                                                                                                                        |
| G2-16                      | Loose Work Items row schemas (`owner_name` may be `""`, unbounded strings), unused `workPage`                                    | code                                | low  | `src/work-items/domain/model.ts`                                                                                                                                                                              | schema unit test                                                                                                                                                                       |
| G2-10                      | `reviewCount` has no upper bound                                                                                                 | code                                | low  | `src/catalog/domain/public-query.ts` `.max(2147483647)`                                                                                                                                                       | 2147483648 rejected                                                                                                                                                                    |
| G3-06                      | Patch items keep loader order                                                                                                    | code                                | low  | `src/execution/application/query-definition.ts` (reorder by `args.ids`)                                                                                                                                       | reversed loader gives root-ordered patch                                                                                                                                               |
| G2-04, G2-13               | Input strings counted in characters; control characters allowed                                                                  | code                                | low  | `src/catalog/domain/public-query.ts`, `src/work-items/domain/public-model.ts`, `model.ts` (byte-counting `text(n)`, ASCII cursor regex)                                                                       | control char or >limit bytes gives `INVALID_REQUEST`, no authorizer call                                                                                                               |
| G1-24                      | HttpSource size guards on server-built input answer 413/OVERLOADED                                                               | code                                | low  | `src/execution/infrastructure/http/source.ts` → `INTERNAL_ERROR`                                                                                                                                              | oversized root input gives 500, nothing sent                                                                                                                                           |
| G4-15                      | running/unknown provider status accepts any operation ID                                                                         | code                                | low  | `src/reference-provider/domain/model.ts`, `http/source.ts` statusSchema (64-hex)                                                                                                                              | schema tests                                                                                                                                                                           |
| G1-03                      | Non-zero preparation queue has no admission timeout                                                                              | code                                | low  | `src/execution/application/generic-engine.ts` (refine: queue>0 requires `preparationAdmissionTimeoutMs`), `execution-owner.ts`                                                                                | constructor rejects; queued preparation expires as OVERLOADED (reference queue is 0, latent)                                                                                           |
| G1-10                      | `maxQueuedTasks` of host adapters not capped at 128                                                                              | code                                | low  | `src/execution/application/source-facade.ts` constructor                                                                                                                                                      | 129 → `INVALID_SOURCE_REGISTRATION`                                                                                                                                                    |
| G4-22                      | Worker config strings without own bounds                                                                                         | code                                | low  | `src/reference/runtime.ts` schema                                                                                                                                                                             | empty/oversized values rejected                                                                                                                                                        |
| G4-19                      | `local_io` delivery breaks `/metrics/summary`                                                                                    | code                                | low  | `src/reference/runtime.ts` (reject `local_io` in reference config)                                                                                                                                            | config parse rejects it                                                                                                                                                                |
| G4-12                      | Provider status/cancel hold a preparation slot through the store call                                                            | code                                | low  | `src/reference-provider/presentation/node/server.ts` (release after auth/parse)                                                                                                                               | 32 slow status reads do not block dispatch; affects provider admission, so rerun affected provider stages                                                                              |
| G1-26, G4-08, G4-16, G4-25 | About 30 guard/refusal codes never named by a test                                                                               | tests                               | low  | new `tests/pro-adapter-guards.test.ts`, `tests/pro/coordination.test.ts`, provider and control-runtime tests                                                                                                  | first priorities: `SOURCE_SETTLEMENT_UNCONFIRMED`, `RETIREMENT_RACED_*`, `UNTRUSTED_PROVIDER_FENCE`, `PROVIDER_OPERATIONS_REMAIN_CHARGED`, `DRAIN_OWNERSHIP_UNCONFIRMED`               |
| G2-06                      | No adapter declares `cancellation` (Appendix A)                                                                                  | code                                | low  | `http/source.ts` (`local_abort`), `postgres/source.ts` (`active_cancel`), source port type                                                                                                                    | registration test                                                                                                                                                                      |
| G2-09, G2-17               | Inconsistent `has_next` throws a plain error (500 `INTERNAL_ERROR`)                                                              | code                                | low  | both `registered-query.ts` → `QueryRejection("INVALID_ROOT_RESULT")`                                                                                                                                          | fake-source cases in domains test                                                                                                                                                      |
| G1-07                      | Root boundary uses `DEADLINE_EXCEEDED` internally                                                                                | code                                | low  | `execution-owner.ts` (`ROOT_TIMEOUT` when the root deadline is before the total deadline)                                                                                                                     | telemetry test; HTTP stays 504 `ROOT_TIMEOUT`                                                                                                                                          |
| G1-25                      | QueryServer always reports `write_failed`                                                                                        | code                                | low  | `query-server.ts` line 463                                                                                                                                                                                    | recording handle: validation error does not report `write_failed`                                                                                                                      |
| G1-22, G1-29               | Presentation, TLS-cancel and coalescer timers bypass the Clock                                                                   | code                                | low  | `query-server.ts`, `postgres/tls-cancel.ts`, `coordination/control-write-coalescer.ts`                                                                                                                        | fake-clock tests                                                                                                                                                                       |
| G4-05                      | Owner-command errors classified by message substring                                                                             | code                                | low  | `coordination/postgres-store.ts` (closed map)                                                                                                                                                                 | table test incl. unknown → `CONTROL_REJECTED`                                                                                                                                          |
| G4-09                      | Business exceptions settle as `cancelled`                                                                                        | code                                | low  | `src/reference-provider/application/provider.ts` line ~210                                                                                                                                                    | thrown business error gives `rejected`, abort gives `cancelled`                                                                                                                        |
| G4-23                      | Control process prints no categorized startup record                                                                             | code                                | low  | `src/reference-control/runtime.ts`                                                                                                                                                                            | failed verify / `AUTHORITY_ALREADY_OWNED` record                                                                                                                                       |
| G3-19                      | Two database failure vocabularies                                                                                                | code                                | low  | `src/shared/infrastructure/startup-diagnostic.ts`                                                                                                                                                             | ENETUNREACH / 57014 consistent                                                                                                                                                         |
| G1-17                      | Variant `maxBytes` accepted above the 64 KiB result cap                                                                          | code                                | low  | `postgres/source.ts` constructor → `INVALID_SQL_VARIANT`                                                                                                                                                      | 65537 rejected                                                                                                                                                                         |
| G3-20                      | No architecture rules for `src/telemetry`, `src/shared/application`                                                              | scripts                             | low  | `scripts/check-architecture.mjs`                                                                                                                                                                              | negative fixture                                                                                                                                                                       |
| G4-02                      | `quiescent` receipt allowed by types but nothing accepts it                                                                      | code                                | low  | `distributed-ports.ts`, `fencing-journal.ts`, provider `receiptSchema`                                                                                                                                        | schema rejects `quiescent`                                                                                                                                                             |
| G3-17                      | `preDispatchDebt` counter not saturating                                                                                         | code                                | low  | `src/telemetry/bounded.ts`                                                                                                                                                                                    | review                                                                                                                                                                                 |
| G4-14, G4-21               | "Production" wording in comments                                                                                                 | code comments                       | low  | `src/reference/runtime.ts:93`, `src/reference-provider/runtime.ts:66`                                                                                                                                         | none                                                                                                                                                                                   |

## 4. Owner decisions

1. **G1-05, separate preparation class at the source gate.** Should identity and authorization calls get their own class below root, with their own bound, on the shared source gate?
   - (a) Add the class in `FairAdmission`. This matches §10.3, but it changes scheduling on the reference host, so stress, skew and comparison stages must be rerun.
   - (b) Amend §10.3 to the current behaviour. This costs nothing, but root fairness under preparation bursts stays unproven.
   - Recommendation: (a) in v9, with the reruns.
2. **G1-14, cleanup reserve in `statement_timeout`.** Should business SQL get the remaining budget minus a cleanup reserve, and refuse to start when nothing is left?
   - (a) Yes. This changes effective deadlines and needs reruns of the deadline and native PostgreSQL stages.
   - (b) Amend §14.2. Physical work can then outlive the logical deadline by up to `cleanupMs` (≤1000 ms), and source capacity stays held that long.
   - Recommendation: (a).
3. **G1-19, G3-04, G4-30, response headers.**
   - Spec: rename `X-Request-Id` to `x-pqe-request-id`, because the shipped SDK and UI depend on it.
   - Code: add `X-PQE-Protocol-Version: 1`, `charset=utf-8` and `Cache-Control: private, no-store, no-transform`.
   - Optionally make `fetchTransport` reject a response without the version header. Consequence: older servers become incompatible, which is acceptable for a private package.
   - Recommendation: all of it, in v9.
4. **G3-02, G3-30, G4-31, client state names.**
   - (a) Rewrite §17.2 to the shipped split (store status plus reducer phase) and the shipped codes, and add only `interrupted` (from §3).
   - (b) Rename the code to the spec names. This breaks the `/browser` types and the consumer tests.
   - Recommendation: (a). Keep `CLIENT_DEADLINE` unless a rename is recorded as a decision.
5. **G3-14, cursor verification order and where `kid` lives.**
   - (a) Try the MAC against each of the ≤4 keys before any JSON parse, and throw `INVALID_CURSOR` inside the codec.
   - (b) Move `kid` to its own token segment. This is a cursor format change.
   - Recommendation: (a), plus one line in §18.1.
6. **G2-03, packaged Catalog read model is narrower than §14.5.**
   - (a) Add price list, category, published and separate first-page variants to the fixture and SQL. This changes the workload data and needs reruns of every Catalog stage.
   - (b) Amend §14.5 to the packaged model.
   - Recommendation: (b) for v9; the tenant part is in §3 under G2-19.
7. **G2-21, should the RLS guard check policy content?** Requiring a `pg_policy` qual that references `pqe.tenant_id` (and is not literally `true`) closes the G2-19 single-control gap at startup. Its cost is coupling to the policy wording. Recommendation: yes, together with G2-19.
8. **G2-22, G4-13, table DDL for the control and provider ledgers.**
   - (a) Export versioned DDL from `src` and have the bootstrap consume it.
   - (b) Document the DDL as part of the reference fixture.
   - Recommendation: (a). The exported functions are unusable without the tables.
9. **G2-23, G4-01, owner path (admit, budget, fence, journal, retire).**
   - (a) Ship a trusted owner composition under `src/reference-control`.
   - (b) Add a normative specification section and leave operators to call the exported store methods.
   - Recommendation: (b) now, (a) when a consumer needs it.
10. **G1-16, G4-04, debt recovery.**
    - (a) Scope §14.10 to the lab adapter and state that packaged debt is cleared only by owner retirement with a receipt and a positive settlement probe.
    - (b) Add an owner-invoked `reconcile()` that uses `pg_stat_activity` proof.
    - Recommendation: (a).
11. **G4-06, worker settles a debt row to settled.** In `operation_settle_v8`, `phase <> 'settled'` allows debt → settled. Capacity is not released this way, because retire probes every resource.
    - (a) A v9 settle function that refuses debt. This needs a new install version and attestation.
    - (b) Document that late worker settlement is allowed.
    - Recommendation: (b), unless debt must be terminal by policy.
12. **G4-03, `fenced` generation state.** Nothing in `src` writes it, and retire refuses it, so a manually fenced row would hold its reservation forever.
    - (a) Drop the state.
    - (b) Let retire accept it with a verified receipt.
    - Recommendation: (b).
13. **G1-12, keep the cancel reason in telemetry?** Carrying `write_failed` and `internal_error` through costs little and separates server faults from client closes. Recommendation: yes, together with G1-25.
14. **G1-09, reference memory budget.** 128 MiB with factor 4 admits only about 3 maximum-size executions (50 rows, 4 groups, about 41 MiB each) and about 12 preparations in the authorization phase. Is that the intended reference budget? Changing it is a resource-limit change and needs reruns. Recommendation: keep it, correct §24.2 (see §5) and pin the number in a unit test.
15. **G3-15, cursor TTL and keyring bounds.**
    - (a) Cap the reference config at 900,000 ms and 2 keys.
    - (b) State 24 h and 4 keys in §18.1.
    - Recommendation: (a).
16. **G4-10, provider authorization of individual product IDs.**
    - (a) Scope §15.2 to upstreams that return per-ID protected data.
    - (b) Add a per-destination product allowlist.
    - Recommendation: (a). No per-ID data crosses tenants.
17. **G3-07, D-variant `elapsedMs`.**
    - (a) Server-derived sum of the two operations.
    - (b) Document that it carries client time.
    - Recommendation: (a). It is cheap, and the benchmark does not use the field.
18. **G3-08, `previousData` mode.** Mark it as not provided in v1 in §17.4, or implement it. Recommendation: mark it not provided.
19. **G2-18, more than one board per principal.** Change the fixture key and seed a second board, or keep one board. Recommendation: keep it unless PRO-11 needs more.
20. **G3-21, accessibility checks.** Playwright role and aria-live assertions need no new dependency. axe would be a new dependency and needs approval. Recommendation: the Playwright assertions.
21. **Lab legacy (G1-11, G1-27, G2-07, G2-08 lab part, G2-28, G3-22, G4-32, G4-33, G4-35, G2-06 lab part).**
    - (a) Retire the lab slice.
    - (b) Extend the name guard in `scripts/build-library.mjs` to every lab file, rename the clashing types and ids, and fix the hard-coded host path in `local-postgres-target.ts` (which also puts a personal path in tracked source).
    - Recommendation: (b) in v9, (a) later.
22. **G1-20, code for the unknown route.** §13 has none. Recommendation: 404 with a new `NOT_FOUND` code in the fixed problem list.

## 5. Specification corrections only

The code is right in each case. All of these edit the frozen specification, so they go into the v9 freeze.

- **G1-01:** §8.1/§8.2 should state required properties (one synchronous, first-wins terminal transition) instead of naming identifiers that do not exist.
- **G1-02:** align Appendix A `CleanupReport`, `LogicalOutcome` and `execute()` with §7.5 and `generic-engine.ts`. Adding new fields is optional.
- **G1-09:** §24.2 should derive capacity from the §12.2 formula and say that memory, not slots, bounds maximum-size concurrency.
- **G1-13, G1-28:** §14.2 should allow ROLLBACK to end a READ ONLY transaction.
- **G1-18, G4-29, route part of G3-04 and G4-31:** §6.1, §6.4 and §21.1 should use `/v1/query/ndjson`, `/v1/query/json` and `/v1/enrichment`, with the lab route marked historical.
- **G3-09, G3-18, G4-27:** update the §7.5 facet rows (extra exports) and replace the §28 tree with the current layout.
- **G2-11, G4-26:** §5.1 and §28 should name Work Items, the reference Delivery Provider and the reference roots.
- **G3-12, G3-13:** rewrite the §22 metric table to the shipped names and label keys, map old names to `pqe_phase_seconds{stage}`, and drop the "SDK" attribution.
- **G4-07:** §10.5 should read "no new delay, backoff or deadline; each attempt owns one expiry timer for the original absolute deadline".
- **G4-18:** §10.1 and §15.1 should give delivery as `local_and_remote` with capacity 6, or label 16/`local_io` as the lab profile.
- **G4-20:** §3 should say `--single-threaded` applies to all three reference roles. Do not change the launch policy.
- **G4-04** (with G1-10 in §4): scope §14.10 to the lab adapter.
- **G2-14:** optionally generalize §14.6 ("a missing enrichment row is `INVALID_RESULT`"), and state the rule on `docs/domains/work-items.md`.

## 6. Leave as is

Domain-page notes are outside the freeze manifest. Correct them only when no run is active.

- **G1-06:** a patch over its reservation is an engine defect and correctly fails; reword the page note.
- **G1-08:** `resource_limit` is an allowed value that simply is not used.
- **G1-15:** refuted; the specification already says PostgreSQL 17/18.
- **G1-23:** non-dispatch proof is ignored, but over-counting fails safe.
- **G1-30:** specification and code agree on `capacityScope`.
- **G2-08:** moving the row schemas out of `domain/` is churn without behaviour change; revisit with the lab decision.
- **G2-24, G2-25, G2-26:** stale or accurate notes in security.md; documentation only.
- **G2-29:** the non-strict JWT claims schema is an intended exception and is not a published DTO.
- **G3-10:** the reducer size re-check is defence in depth; the parser bounds wire bytes.
- **G3-16:** the terminal hook outside the Telemetry port is a presentation fact, as intended.
- **G3-22:** a lab-only selector over UUID-validated IDs; folded into the lab decision.
- **G3-24:** archived plan.
- **G3-25:** wording in `docs/soak-plan.md` only; the code matches the specification.
- **G3-28:** glossary wording; lowercase `preinitial_failed` and `preparation_admission` do exist.
- **G3-29:** the specification uses "cancellation debt" too.
- **G4-24:** composition-root helpers may import infrastructure.
- **G4-28:** a type-only `SqlVariant` import; move it only together with other port work.
- **G4-34:** the specification itself places fleet code in Catalog infrastructure.

## 7. Risk to the pending complete qualification

**No fix may land before the v8 run ends.** Every item in §3 to §5 touches a frozen member (the specification, `src`, `tests`, `scripts`, `.npmrc`, `package.json`). Landing one would void the v8 receipts and make a new candidate.

**Items that could make the run fail:**

- **G1-04 (most concrete).**
  - The stress gate (`tests/pro/performance/run.ts:649`) accepts only "explicit HTTP429/503" or overloaded skips, and counts timeouts as failures.
  - If offered load ever holds all 128 executions and a new request waits more than the 25 ms `admissionTimeoutMs`, the client gets **504 `PREPARATION_TIMEOUT`**. The harness then scores a correct shed as a failure.
  - Preparation (32 slots, queue 0) usually sheds first with 503, which keeps this unlikely.
  - Watch: any 504 `PREPARATION_TIMEOUT` in the stress, skew or soak stages (51 to 69 have never run on rc12) should first be checked against this path before anyone tunes the host.
- **G1-05.**
  - With 32 preparations competing for 6 catalog source slots, root calls of admitted executions can wait behind authorization calls during bursts.
  - This can show up as root queue time or root timeouts in stress and skew windows. It is a cause to rule out before blaming the host.
- **G3-27.** `npm run test:postgres` and `npm run dev` take no run lock. Running either during the run would load the host and the databases without being refused. Do not run them until the run ends.
- **G2-27.**
  - The complete start is protected, because `verify-pro.mjs` requires `PQE_PRO_QUALIFICATION_SET` to match the active set.
  - For the remaining rehearsal (stage 31, five runs of stage 37), `tests/pro/run.mjs` falls back to `component` (`.runtime/profiles`) when the variable is unset. Export `PQE_PRO_QUALIFICATION_SET=candidate-20261112-m5-rc12` explicitly.
- **G4-17.**
  - The provider's `debt` series includes transient overdue jobs, so the `pqe_provider_local_units{field="debt"} > 0` rule can fire without real debt.
  - Watch: before classifying a debt alert or a non-zero reading in stress or soak as a failure, check provider readiness, which uses only real debt, or wait for the overdue job to finish.
- **Stage 37 (open risk RC12V7-1).** That test targets the delivery HTTP source (6 business requests). G1-14 (PostgreSQL `statement_timeout`) is therefore not a plausible cause, and none of the listed items explains its timing.

**Items that could produce a misleading pass.** These need a caveat in the run report, not a rerun:

- **G2-19 / PRO-12:** tenant-isolation passes prove row-level security works. They do not prove the §20 tenant predicates, which do not exist.
- **G3-01 / PRO-16:** the browser store passes with a test that pins `PROTOCOL_ERROR` for truncated streams. That contradicts §17.3 and the protocol invariant in AGENTS.md.
- **G1-05 / PRO-04:** root reserve passes in unit tests, but preparation shares the root class at the source gate.
- **G3-26:** PostgreSQL and driver versions in the legacy evidence are literals, and `verify-pro` checks only that the string contains "17.6". Do not cite them as observed versions.
- **G1-21, G3-11, G1-26, G4-08, G4-16, G4-25:** these branches are not covered by any test, so a green run says nothing about them, including the refusal paths of settlement and fencing.
- **G1-09:** maximum-size concurrency is bounded at about 3 by memory. The stress workload uses `pageSize` 18, so the pass does not show the documented 128-stream figure.
