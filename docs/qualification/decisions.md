# Decisions

The log of human decisions in the PRO qualification. Append one entry per decision, newest last: the date (Asia/Tbilisi), the question as it was put, the answer verbatim, what it permits, and when it is used up. Do not edit earlier entries; record a correction as a new entry.

Decisions before 4 December 2026 are recorded verbatim in [the archived AGENTS.md](../archive/2026-11-29-AGENTS.md) and in the closed operator workplan `docs/evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/module-workplan.md`. The entries below summarise those still relevant.

## Standing

| Date   | Answer (verbatim where quoted)                                                                                                                      | Permits                                                                                                                 | Status                       |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| 26 Oct | summary: approval of `docs/PQE-PRO-Implementation-Plan.md`; verbatim text in the archive                                                            | the complete PRO programme and its named qualification stages                                                           | in force                     |
| 12 Nov | "Разрешаю один новый M5-набор rc12 и точечный допуск Colima по плану версии 2. Продолжай PRO без повторных вопросов в рамках согласованного плана." | the single set `candidate-20261112-m5-rc12`, its three profiles, its native legacy target and the Colima reference host | in force                     |
| 13 Nov | summary: clock-owner repair within the failed-scenario repair scope; no separate human sentence                                                     | keep `CAP_SYS_TIME` removed from the VM guest agent, NTP retained                                                       | in force (machine state)     |
| 28 Nov | "Нужно продолжить работу и довести до конца чтобы было 10/10"                                                                                       | resuming the PRO goal                                                                                                   | suspended by the 29 Nov stop |
| 28 Nov | "сделал" (to the quiet-host request)                                                                                                                | the measurement host condition for every performance and soak interval ([host.md](host.md))                             | in force                     |

## Log

### 29 November 2026 — stop

- Answer: "Остановись короче, мы делаем оптимизацию в другом чате".
- Effect: the third complete start (run `ee5befeb`) was stopped after stage 50. Earlier "repair and continue" permissions ended. PRO goal work paused.

### 29 November 2026 — documentation overhaul

- Request: "Хорошо давай так, полностью перепишем Аgents.md. Используем бест практис инструкции на этот счет. если где то нужны скиллы используем их. docs/ поместим все нужны инструкции и описания, docs/domains тут опишем домены. Удалим все лишнее учитывая наши пред. ошибки."
- After the operator reported that a qualification was running: "Остановил прогон. ДЕЛАЙ ВСЕ так, чтобы было PRO!"
- Permits: rewriting `AGENTS.md` and the documentation, with sub-agents, accepting that the edits to frozen source members void the freeze v7 receipts.
- Does not permit: commits, a successor freeze, a review, or any qualification run.

### 5 December 2026 — commit the documentation and prepare v8

- Question: commit the documentation overhaul, and put four improvements into the successor freeze v8 (take `AGENTS.md` and the status documents out of the frozen source; keep the launcher in `scripts/qualification/`; add a no-load preflight to `verify-pro`; remove change-time from the remaining file-identity guards)?
- Answer: "Да на оба, коммить и готовь v8".
- Permits: one local commit of the documentation on a branch; implementing those four improvements, the v8 receipt paths, and their static checks and affected fast tests.
- Does not permit: a push, the freeze itself, a review, any stage run or a complete start. Those come as one question once v8 is ready.

### 5 December 2026 — the v8 chain

- Question: one freeze v8 with its local commit and annotated tag (no push), one independent review of v8 by a fresh local reviewer agent, the rehearsal (start the stand, `verify-pro --preflight`, scoped runs of stages 10, 13, 30, 31 and five runs of 37, the launcher's `--check-only`; an unexplained failure stops the chain), and one complete start through the launcher, eight to nine hours with only Claude and Finder open. A failure before offered load is repaired in scope and the start repeated once from stage 1; a failure after offered load stops and is reported.
- Answer: "Да, всю цепочку".
- Permits: exactly that chain, including the package and image rebuild the freeze needs and starting the existing rc12 stand.
- Does not permit: a push, a second review round, a second complete start after offered load, any new set, threshold or deadline change.

### 5 December 2026 — order of v8 run and v9 fixes

- Question: run the complete qualification on freeze v8 as it is and put the fixes from the divergence review into v9, or first make v9 with the main fixes?
- Answer: "Сначала v8".
- Effect: the v8 chain continues unchanged once the host is quiet. The run report must state what a pass does not prove (tenant predicates, interrupted-stream handling, untested refusal paths). The divergence review is kept as the input for v9.

### 5 December 2026 — v9 decisions and the v9 worktree

- Question: use the waiting time to take owner decisions for v9 and start v9 in a separate worktree?
- Answer: "Решения + v9 в worktree".
- Decisions, each the recommended option of [divergences-v8.md](divergences-v8.md) section 4:
  - G1-05: "Отдельный класс" (separate preparation class below root at the source gate).
  - G1-14: "Вычитать запас" (cleanup reserve subtracted from `statement_timeout`).
  - G1-19, G3-04, G4-30: "Да, всё это" (protocol version, charset and cache headers; specification renames the request id header).
  - Lab legacy: "Отгородить сейчас" (fence it off now, delete later).
- Permits: implementing v9 batch 1 and these decisions in branch `rc12-v9`, with static checks and fast tests. Does not permit committing, freezing or running Long suites for v9.

### 5 December 2026 — status always as text in git

- Message: "так же проконтролиру, чтобы весь наш статус был бы текстом всегда, чтобы можно было легко продолжать работу на другом компзе спулив с гита".
- Effect: everything needed to continue lives as text in the repository (`state.md`, `decisions.md`, `v9-plan.md`, evidence records already allowlisted). The operator commits these status documents after every change of state. Pushing to `origin` needs the owner's word.

### 5 December 2026 — pushing status

- Question: push `rc12-v8` with its tag to `origin` now, and from now on push status commits right after committing them?
- Answer: "Да, пушить".
- Permits: pushing the working branches (`rc12-v8`, and `rc12-v9` once it has commits) and freeze tags to `origin`, after each status or freeze commit. Does not permit force-pushing, pushing to `main`, deleting remote branches or tags, or publishing packages or images.

### 5 December 2026 — SQLSTATE 57014 classification (v9)

- Question: a business statement that ends with SQLSTATE 57014 while the adapter sent no CancelRequest: report it with the task's deadline outcome instead of `UPSTREAM_ERROR`?
- Answer: "Да, дедлайн".
- Effect: the v9 implementation in `src/execution/infrastructure/postgres/source.ts` (commit `86987ae` on `rc12-v9`) stands as written. A native PostgreSQL case for it runs in the agreed v9 testing stage.

### 5 December 2026 — change of direction: a reusable package, not a formal qualification

- The owner's goal, in their words: "Просто хотел написать пакет, который использовал бы на больших проектах".
- Proposal put to the owner: stop the v8 chain; take `rc12-v9` as the base; set up CI on GitHub Actions (static checks, fast tests, integration tests against PostgreSQL 16, 17 and 18 in service containers, the packed-consumer test); run the v9 database tests in CI and fix what fails; simplify `AGENTS.md` and the process to ordinary package development; decide separately on licence, publication and package contents.
- Answer: "Даваай".
- Effect: the PRO qualification programme is parked. Its records, stands and evidence stay as history and are not deleted. The v8 chain (rehearsal and complete start) will not run. The rc12 stand is stopped with its data kept. Work continues on `rc12-v9` with CI as the verification path. The licence, publication and package-contents decisions stay open.

### 5 December 2026 — simpler agent instructions

- Answer: "Упростить AGENTS.md" (choosing between simplifying the instructions and deciding the package contents).
- Effect: `AGENTS.md` now describes ordinary package development: commits and pushes of working branches are free, pushes to `main`, publication, licence and breaking changes need the owner. The qualification rules moved to `docs/archive/2026-12-05-AGENTS.md`, verbatim.

### 5 December 2026 — simpler development workflow

- Answer: "Да, упростить" (to simplifying `docs/development-workflow.md` as well).
- Effect: the workflow page describes ordinary package work (agree, implement, static checks, Fast and Long tests, CI, finishing). The previous version is archived verbatim as `docs/archive/2026-12-05-development-workflow.md`. The heading "Failures, diagnostics and reruns" and its anchor are kept for the specification's link.

### 5 December 2026 — separate packages per provider

- Question: publish each provider as its own package so a project installs only what it uses; either move the code physically into npm workspaces (two to three days) or keep the code in `src/` and publish several packages from one build (about a day).
- Answer: "ОК давай сделаем пока второй, просто чтобы довести до продакшена".
- Effect: eight packages built from `src/`: `@pqe/core`, `@pqe/node`, `@pqe/oidc`, `@pqe/source-postgres`, `@pqe/source-http`, `@pqe/coordination`, `@pqe/browser`, `@pqe/react`. The reference applications and the lab stay unpublished. The `@pqe` scope is a working name until the publishing decision. Operator's call, not the owner's: identity verification goes into its own `@pqe/oidc` so that `jose` is installed only where it is used.

### 5 December 2026 — licence and publication

- Request: "Лицензия и публикация". Answers: licence "MIT"; registry "Публичный npm"; scope "Оставить @pqe"; copyright holder "Vacho Aivazov".
- Effect: `LICENSE` (MIT) added; the eight package manifests drop `"private"` and declare `"license": "MIT"` and `publishConfig` for the public npm registry; the pack script, boundary and consumer tests enforce it. A manual release workflow and `scripts/publish.mjs` prepare publication ([releasing.md](../engineering/releasing.md)).
- Does not permit: the publication itself, creating npm accounts, organizations or tokens, or pushing to `main`. Each publication needs the owner's word.

### 5 December 2026 — npm scope `@pqe-pro`

- Message, after creating the npm organization: "сделал pqe-pro". Version: 0.1.0 kept as the first release (recommended over 0.0.1, which caret ranges pin to one version).
- Effect: the eight packages are renamed from `@pqe/*` to `@pqe-pro/*` in the manifests, the lockfile, `.npmrc`, the pack and consumer tooling, the tests and the current documentation. History under `docs/evidence/`, `docs/archive/` and earlier entries of this log keep the old name.
- Does not permit: the publication itself.

### 5 December 2026 — first publication, 0.1.0

- Question: publish the first release locally now or through GitHub Actions? Answer: "Локально, сейчас".
- Effect: the owner logged in to npm and ran `node scripts/publish.mjs --execute`; all eight `@pqe-pro/*` packages at 0.1.0 are public on npm, verified against the local tarballs. The release commit `2d1e468` is tagged `v0.1.0` and the tag is pushed.
- Used up: this answer covered the 0.1.0 publication only. The next version needs the owner's word again.

### 5 December 2026 — merge into `main`

- Question: merge `rc12-v9` into `main`? Answer: "Да, мержить".
- Effect: `main` is fast-forwarded to `rc12-v9` (no merge commit, no history rewritten) and pushed to `origin`. Further work continues from `main`.

### 5 December 2026 — "Делай все"

- Question: what next, with five proposals: read CI on `main`; a user README and package metadata, released as 0.1.1; decide `./internal/*`; PostgreSQL 18 and the adapter suites in CI (one to three days, an owner decision); clean up the documents naming the old single package. Answer: "Делай все".
- Effect: all five are in scope. Operator's choice where the answer named none: `./internal/*` stays and is documented as not a public interface (closing it needs another way for sibling packages to share modules). The CI host mode for the PRO database suites is approved by this answer, selected explicitly and never as a fallback.
- Does not permit by itself: pushing to `main` or publishing 0.1.1; each is asked by name.

### 5 December 2026 — merge `package-polish` and publish 0.1.1

- Question: merge `package-polish` into `main` (fast-forward) and publish 0.1.1? Answer: "Да, мержить и публиковать".
- Effect: `main` fast-forwarded to `b7843df`; the owner published 0.1.1 locally; all eight packages verified against the local pack; tag `v0.1.1` pushed. Used up with this release.

### 5 December 2026 — merge `ci-adapters`

- Question: merge `ci-adapters` into `main`? Answer: "Да, мержить".
- Effect: `main` fast-forwarded to `ci-adapters` (the PostgreSQL 17 and 18 source adapter job and the CI host mode) and pushed.

### 5 December 2026 — examples, PRO suites in CI, minimum Node

- Question: what next, with four proposals: trusted publishing from GitHub Actions; a runnable example application in CI; the coordination and domains suites in CI; anything else. Answer: "1 пропускаем, делаем 2 и 3; 4 нам нужно задать минимальную версию где все будет работать и все".
- Effect: trusted publishing is skipped. In scope: the example application (`examples/board`), the coordination and domains suites in CI, and the lowest Node version on which everything works, set in `engines` and documented.
- Operator's choice where the answer named none: the floor is Node 22.12.0, the oldest maintained line on which the fast suite and the example pass; Node 18 and 20 run the example but are past end of life and cannot run the test suite, so they are not claimed. The upper bound `<25` is dropped because Node 26 passes.
- Does not permit by itself: merging into `main` or publishing 0.1.2; each is asked by name.

### 5 December 2026 — CI mode for the coordination and domains suites

- Question: add a CI mode to the parked qualification bootstrap scripts so that the coordination and domains suites run in CI? Answer: "Yes, add CI mode".
- Effect: the control bootstrap chain, the Docker runtime fencer target and the provider fixture may gain an explicitly selected CI mode for the disposable `component` profiles on a GitHub-hosted runner (`PQE_PRO_DOCKER_HOST=github-actions`), never a fallback; the qualification-set paths keep their guards unchanged.
- Does not permit by itself: running these scripts against the qualification stands under `.runtime`, merging into `main` or publishing.

### 5 December 2026 — merge `examples-node-floor` and publish 0.1.2

- Question: merge `examples-node-floor` into `main` and publish 0.1.2? Answer: "Мержить и публиковать".
- Effect: `main` is fast-forwarded to `examples-node-floor` (CI run `47517606368` passed all nine jobs) and pushed; the owner publishes 0.1.2 locally from a pack of that commit, then the published tarballs are compared with the local pack and tag `v0.1.2` is pushed. Used up with this release.

### 5 December 2026 — merge the 0.1.2 publication record

- Question: merge the status commit that records the 0.1.2 publication into `main`? Answer: "Да, мержить".
- Effect: `main` is fast-forwarded to `examples-node-floor` and pushed. Used up with this merge.

### 5 December 2026 — upgrade `actions/upload-artifact`

- Question: upgrade `actions/upload-artifact` from v4, which runs on the deprecated Node 20, to a major version that runs on Node 24? Answer: "Да".
- Effect: the four CI upload steps use `actions/upload-artifact@v7` (Node 24 since v6; v7 adds ESM and an optional `archive` input, and the inputs used here are unchanged). Merging into `main` is asked by name.

### 5 December 2026 — merge `ci-upload-artifact-v7`

- Question: merge `ci-upload-artifact-v7` into `main`? Answer: "Да, мержить".
- Effect: `main` is fast-forwarded to `ci-upload-artifact-v7` (CI run `47545290317` passed all nine jobs) and pushed. Used up with this merge.

### 5 December 2026 — scope of 0.2.0

- Question: take the recommended list for 0.2.0? Code: verify the cursor MAC before parsing (G3-14, option a); the PostgreSQL RLS guard checks that each policy references `pqe.tenant_id` and is not literally `true` (G2-21); `fetchTransport` rejects a response without `X-PQE-Protocol-Version: 1`; carry `write_failed` and `internal_error` into telemetry and report `ROOT_TIMEOUT` at the root boundary (G1-12, G1-25, G1-07); route the presentation, TLS-cancel and coalescer timers through the injected Clock (G1-22, G1-29); retire accepts a `fenced` generation with a verified receipt (G4-03, option b). Specification only, each the recommended option of [divergences-v8.md](divergences-v8.md) section 4: items 4 (a), 6 (b), 9 (b), 10 (a), 11 (b), 16 (a) and 18. Left as they are: items 8, 14, 15, 17, 19, 20, the deletion of the lab code and 22. Answer: "Да, весь список".
- Effect: implemented on branch `v0.2.0-fixes`, checked by the fast suite and CI. The guard and the transport check are breaking changes, so the version becomes 0.2.0.
- Does not permit by itself: merging into `main` or publishing 0.2.0; each is asked by name.

### 5 December 2026 — merge `v0.2.0-fixes` and publish 0.2.0

- Question: merge `v0.2.0-fixes` into `main` and publish 0.2.0? Answer: "Мержить и публиковать".
- Effect: `main` is fast-forwarded to `v0.2.0-fixes` (CI run `47550910947` passed all nine jobs on `9b50c4e`; later commits change only status documents) and pushed; the owner publishes 0.2.0 locally from a pack of that commit, then the published tarballs are compared with the local pack and tag `v0.2.0` is pushed. Used up with this release.

### 5 December 2026 — merge the 0.2.0 publication record

- Question: merge the status commit that records the 0.2.0 publication into `main`? Answer: "Да, мержить".
- Effect: `main` is fast-forwarded to `v0.2.0-fixes` and pushed. Used up with this merge.

### 6 December 2026 — export the control ledger DDL and refresh the divergence lists

- Question: of the proposed next steps, take step 2 (bring the divergence lists on the domain pages up to date) and step 3 (export the ledger DDL for `@pqe-pro/coordination`, section 4 item 8 of `divergences-v8.md`, option a)? Answer: "давай 2 и 3".
- Effect: on branch `coordination-ledger-and-docs`, the control ledger DDL and the ordered installation steps are exported, a PostgreSQL 17 and 18 CI test pins them to the qualified fixture chain, and the divergence lists are rechecked. The provider ledger is not exported. The qualification bootstraps and `tests/pro/profiles.mjs` are not changed.
- Does not permit by itself: merging into `main` or publishing; each is asked by name.

### 6 December 2026 — merge `coordination-ledger-and-docs`

- Question: merge `coordination-ledger-and-docs` into `main`? Answer: "Да, мержить".
- Effect: `main` is fast-forwarded to `coordination-ledger-and-docs` (CI run `47565925512` passed all nine jobs on `77b9f12`; the later commit changes only the state) and pushed. Used up with this merge; publishing is not included.

### 6 December 2026 — OpenTelemetry metrics export and its development dependencies

- Question: start with OpenTelemetry among the proposed provider additions? Answer: "давай начни с OpenTelemetry". Follow-up question: add `@opentelemetry/api` 1.10.0 and `@opentelemetry/sdk-metrics` 3.1.2 (Apache-2.0) as development dependencies, not shipped in the packages, to test the exporter against the real SDK? Answer: "Yes, both dev deps (Recommended)".
- Effect: on branch `opentelemetry`, `BoundedTelemetry` gains an optional exporter and `@pqe-pro/core/telemetry` exports `openTelemetryMetrics`; the two packages are installed from the public registry as development dependencies only. The packages' runtime dependencies are unchanged.
- Does not permit by itself: merging into `main`, publishing, or any further dependency; each is asked by name.

### 6 December 2026 — four small decisions of the divergence review

- Question: continue on a separate branch, and which task next? Answer: "ок на отдельной ветке давай продолжим работу в чем проблема", then "Small decisions (Recommended)": section 4 of [divergences-v8.md](divergences-v8.md) items 22 (unknown route answers 404 with a new `NOT_FOUND` code), 17 (control D `elapsedMs` derived from server time), 20 (Playwright role and `aria-live` assertions, no new dependency) and 15 (reference cursor lifetime at most 15 minutes and at most two keys), each with its recommended option.
- Effect: on branch `small-decisions`, the fixed public problem codes gain `NOT_FOUND`, which widens the exported `PublicProblemCode` type; the reference configuration's cursor bounds become tighter; control D reports server time; a browser test of the reference query panel joins the CI `consumers` job. No dependency is added; axe is not used.
- Does not permit by itself: merging into `main` or publishing; each is asked by name.

### 6 December 2026 — merge `small-decisions` and publish 0.3.0

- Question: merge `small-decisions` (the OpenTelemetry exporter, the 0.3.0 version change and the four small decisions) into `main` and publish 0.3.0? Answer: "Мержить и публиковать".
- Effect: the changelog's Unreleased entry moves into 0.3.0; `main` is fast-forwarded to `small-decisions` (CI run `47611395777` passed all nine jobs on `292655b`; later commits change only the changelog and status documents) and pushed; the owner publishes 0.3.0 locally from a pack of that commit, then the published tarballs are compared with the local pack and tag `v0.3.0` is pushed. Used up with this release.

### 6 December 2026 — a document of future work

- Request: "Так же добавь док все будущих фич чтобы мы знали что делать" (also add a document of all future features, so that we know what to do).
- Effect: `docs/roadmap.md` collects the remaining work from the domain and engineering pages, the divergence review, the v9 plan, the CI TODO and the state, and is linked from the documentation index. It decides nothing; each **Ask first** item still needs its own answer.

### 6 December 2026 — fix the intermittent source adapter CI job

- Request: "Давай делать ближайший" (take the next roadmap item), the intermittent `source adapter` CI job.
- Effect: on branch `ci-adapter-diagnostics`, the race suite and the CI annotations name each failure, the CI step has per-test and step timeouts, `PostgresSource` repeats its absence query every 25 ms within its unchanged 500 ms deadline, and the native suite observes backends after `close()` within 750 ms. No threshold, deadline or outcome classification changed: a backend still present at the deadline stays debt. Temporary stress branches were pushed to reproduce and verify; force-pushing one was refused, so each attempt got a new branch.
- Does not permit by itself: merging into `main`, publishing, or deleting the stress branches; each is asked by name.

### 6 December 2026 — merge `ci-adapter-diagnostics` and prepare 0.3.1

- Question: merge `ci-adapter-diagnostics` into `main`? Answer: "Да, мержить". Effect: `main` is fast-forwarded to `bf7b917` and pushed; CI run `47619913551` passed all nine jobs. Used up with this merge.
- Question: release the adapter fix as 0.3.1? Answer: "Да, готовить 0.3.1". Effect: branch `v0.3.1` raises the version and names the changelog section. Does not permit by itself: merging into `main` or publishing; each is asked by name.

### 6 December 2026 — merge `v0.3.1` and publish 0.3.1

- Question: merge `v0.3.1` into `main` and publish 0.3.1? Answer: "Мержить и публиковать".
- Effect: `main` is fast-forwarded to `43f4b99` (CI run `47622238111` passed all nine jobs) and pushed; the owner publishes 0.3.1 locally from a pack of that commit, then the published tarballs are compared with the local pack and tag `v0.3.1` is pushed. Used up with this release.

### 6 December 2026 — investigate native PostgreSQL test teardown

- Request: "Давай делать ближайший пункт: выясни, почему тест PostgreSQL зависает после падения, и исправь очистку ресурсов."
- Scope: diagnose the native test's failure path and fix its resource cleanup. Verify against the disposable PostgreSQL 17 and 18 component profiles in CI.

### 6 December 2026 — merge the native PostgreSQL test cleanup

- Request: "Да, мержить `codex/postgres-test-cleanup` в `main` и проверить CI после мержа."
- Effect: fast-forward `main` to include `6206f0d`, push it to `origin`, and verify CI for the pushed commit.

### 6 December 2026 — investigate the packed React hydration check

- Request: diagnose the intermittent `consumers` failure after hydration and fix its cause.
- Scope: keep the assertions on the completed SSR snapshot, zero transport opens and the exact ownership and subscription counts. Verify with real browsers against the packed React 18 and React 19 consumers.

### 6 December 2026 — link GitHub and npm

- Answer: "Ссылки, документация и Trusted Publishing."
- Effect: add reciprocal public links, use GitHub Actions OIDC in the manual Release workflow and bind the npm trust to the `npm-release` environment restricted to `main`. A real publication still requires the owner's instruction naming the release.

### 6 December 2026 — save the eight npm Trusted Publishers

- Answer: "Да, сохраняй Trusted Publishing для всех восьми пакетов `@pqe-pro`."
- Effect: all eight package settings now show a GitHub Actions connection for `watscho/pqe-pro`, workflow `release.yml` and environment `npm-release`, with `npm publish` allowed. Validation awaits the first successful publication. This approval covers saving the connections.

### 6 December 2026 — merge the hydration and publishing branches and release 0.3.2

- Request: merge both working branches into `main`, verify CI, release 0.3.2 through GitHub Actions and verify Trusted Publishing and provenance for all eight packages.
- Effect: merge `codex/consumer-hydration` and `codex/npm-trusted-publishing`, run the Release workflow and verify the npm registry attestations against the release commit.

### 6 December 2026 — clean up merged branches

- Request: delete merged branches, including `codex/consumer-hydration` and `codex/npm-trusted-publishing`, and resolve the `v0.3.0` name collision while preserving the tag.
- Effect: delete merged working branches on the workstation and on `origin`. This includes both release-named branches, `v0.3.0` and `v0.3.1`. Keep unmerged branches, the two historical rc12 branches and all tags.

### 6 December 2026 — prioritise adapters

- Request: "Давай сначала адаптеры сделаем, у нас только react что еще добавить? и только postgress щас?"
- Effect: put adapter expansion ahead of the proposed CI work. The next framework, source and dependencies still need a choice.

### 6 December 2026 — add the Vue 3 client adapter

- Request: build the Vue adapter on the browser store and verify subscriptions, cancellation on unmount and SSR hydration. Take up MySQL 8.4 afterwards.
- Dependency approval: "Да, добавить Vue 3.5." Vue is a peer of the adapter and Vue 3.5.47 is pinned for the workspace and packed consumer. The SSR fixture uses the renderer already shipped with Vue.

### 6 December 2026 — remove Claude co-author attribution from main

- The owner explicitly approved rewriting and force-pushing `main` while preserving existing release tags and npm provenance.
- Effect: remove the Claude co-author trailers from the ancestry of `main`. Preserve every source tree, other author metadata, all release tags and the other published branches. Continue Vue work on a branch based on the rewritten history.

### 6 December 2026 — merge Vue 3 and take up MySQL 8.4

- Request: merge `codex/vue-adapter-clean` into `main`, verify CI after the merge, then start the MySQL 8.4 source adapter.
- Effect: advance `main` to include the clean Vue branch and check the pushed commit. Start by investigating the MySQL source contract, physical settlement and tenant isolation.

### 6 December 2026 — verify the MySQL 8.4 source boundary

- The owner approved `mysql2@3.26.1` and the official `mysql:8.4.13.1` image for a loopback-only disposable CI test.
- Scope: verify TLS, read-only tenant credentials, visibility of the original session from a separate connection, and positive absence after cancellation. Keep the database outside the parked stands and the source contract unchanged during this experiment.

### 6 December 2026 — implement the MySQL 8.4 source adapter

- Request: integrate cancellation with `SourceAdapter`, bound result buffering and verify the adapter against real MySQL in CI.
- The owner explicitly approved adding `"mysql"` to the public `SourceAdapter.kind` union. Consumers with exhaustive TypeScript switches can add a branch for the new kind.

### 6 December 2026 — merge the MySQL 8.4 source adapter

- Request: merge `codex/mysql-source-probe` into `main` and verify the main-branch CI run, including the disposable MySQL 8.4 job.
- Effect: fast-forward `main` to include the adapter and its CI job.

### 6 December 2026 — add a gRPC source before the next release

- Request: add another provider before the release.
- The owner approved adding `@grpc/grpc-js@1.14.7` and extending the public `SourceAdapter.kind` union with `"grpc"`. The pinned library provides the server for component verification. The adapter uses the local I/O capacity scope for unary gRPC calls.

### 6 December 2026 — merge the gRPC source adapter

- Request: merge `codex/grpc-source` into `main` and verify main-branch CI, including the live gRPC component job.
- Effect: fast-forward `main` to include the gRPC source and its TLS component suite.

### 6 December 2026 — add a client provider before release

- Request: add a shared client provider for the supported React and Vue integrations.
- Effect: share browser transport configuration through framework context and keep stores scoped to their query owners.

### 6 December 2026 — merge the client providers and take up Angular

- Request: merge `codex/pqe-client-provider` into `main` and verify the React and Vue browser suites in the post-merge run.
- Next: take up the Angular client adapter after main-branch CI passes.

### 6 December 2026 — implement the Angular client adapter

- The owner approved Angular 22.3.2 and RxJS 7.8.2, including Angular Core as the adapter's peer dependency.
- Run the Angular SSR and browser job on Node 24.16.0 to match Angular 22's supported runtime. Use zoneless change detection in the fixture.

### 6 December 2026 — merge the Angular client adapter

- Request: merge `codex/angular-adapter` into `main` and verify post-merge CI, including the Angular SSR and browser suite in Chromium and WebKit.
- Effect: fast-forward `main` to include the Angular package and its dedicated CI job.

### 6 December 2026 — prepare 0.4.0 and run the release dry run

- Request: prepare 0.4.0, verify Trusted Publishing for the four new packages and run the Release workflow in dry-run mode.
- The owner approved pushing the release commit to `main` after green branch CI and dispatching Release with `execute=false`.

### 6 December 2026 — register four new packages and configure Trusted Publishing

- The owner approved registering `@pqe-pro/vue`, `@pqe-pro/angular`, `@pqe-pro/source-mysql` and `@pqe-pro/source-grpc` in npm and granting the existing GitHub Release workflow permission to publish them.
- Use staged publishing to create the initial package entries with a registration-only version. A real 0.4.0 publication remains a separate owner decision.

### 6 December 2026 — publish 0.4.0 through GitHub Actions

- The owner approved publishing all twelve `@pqe-pro` packages at 0.4.0 through the existing Release workflow.
- After publication, verify that npm activated Trusted Publishing for the four new packages and that every 0.4.0 package has provenance from the release workflow.

### 6 December 2026 — update the 0.4.0 documentation in `main`

- The owner requested a review of the release documentation beyond the root README and approved pushing the checked documentation changes to `main`.

### 6 December 2026 — tag 0.4.0 and publish the GitHub Release

- The owner approved pushing the `v0.4.0` tag on npm release commit `6b9a7df` and publishing a GitHub Release with the 0.4.0 changelog notes. Verify CI on `main` after the documentation update.

### 6 December 2026 — merge the 0.4.0 release record and clean up merged branches

- The owner approved moving the release record from `codex/release-0.4.0` to `main`, checking CI there and removing the merged 0.4.0 branches.

### 8 December 2026 — take up OpenTelemetry tracing

- The owner asked to start with OpenTelemetry traces, taking up the tracing item from the package roadmap.

### 8 December 2026 — merge OpenTelemetry tracing

- The owner approved merging `codex/opentelemetry-tracing` into `main` and asked for verification of CI after the merge.

### 8 December 2026 — run the delivery provider suite in CI

- The owner asked to add the native delivery provider suite to CI.

### 8 December 2026 — merge delivery provider CI

- The owner approved merging `codex/delivery-provider-ci` into `main` and asked for verification that all three provider tests pass in post-merge CI.

### 8 December 2026 — run the HTTPS suite in the source adapter CI job

- The owner asked to run `http.test.ts` and `control-budget-http.test.ts` in a separate source adapter job step and verify both files in CI.

### 8 December 2026 — merge HTTPS component CI

- The owner approved merging `codex/https-component-ci` into `main` and asked for verification that both HTTPS test files pass in post-merge CI.

### 8 December 2026 — run the control pool suite in CI

- The owner asked to add `control-pool` to CI and verify all tests in the suite.

### 8 December 2026 — merge control pool CI

- The owner approved merging `codex/control-pool-ci` into `main` and asked for verification that all three pool tests pass in post-merge CI.

### 8 December 2026 — run application core in CI

- The owner asked to add a separate `application-core` step to the coordination and domains job and verify both tests with no skips.

### 8 December 2026 — merge application core CI

- The owner approved merging `codex/application-core-ci` into `main` and asked for post-merge CI verification.

### 8 December 2026 — run metrics summary in CI

- The owner gave the go-ahead for the proposed next work, which includes adding the native `metrics-summary` test to the source adapter CI job.

### 8 December 2026 — merge metrics summary CI

- The owner approved merging `codex/metrics-summary-ci` into `main` and asked for verification that the metrics summary test passes without skips in post-merge CI.

### 8 December 2026 — prepare the next package release

- The owner agreed to start the proposed package work. The first step is to prepare the OpenTelemetry release. Merging, publishing and pushing a release tag remain separate decisions.

### 8 December 2026 — release 0.5.0

- The owner requested the merge and release of 0.5.0, including updated npm and repository documentation.

### 8 December 2026 — release 0.5.1

- The owner approved merging `codex/npm-readme-links` into `main` and releasing 0.5.1. Verify all twelve package links in the published npm README.

### 11 December 2026 — account for HTTPS emission

- The owner approved changing HTTPS dispatch accounting after the proposed scope was described. Proven pre-emission failures settle locally and do not count as an unknown remote outcome. Keep the existing handling of possibly dispatched requests.

### 13 December 2026 — merge HTTPS accounting and address source ownership

- The owner requested the merge of `codex/http-dispatch-accounting` into `main` and a separate working branch from the updated mainline for the five findings.
- The owner explicitly authorized `git push origin main` for the HTTPS merge. The audit fixes stay on their own branch.
- For `local_and_remote`, treat a settled report with an unknown remote outcome as debt. Preserve the existing `local_io` behavior.
- Explicit PostgreSQL cancellation before result delivery must return `CANCELLED` while preserving independent physical settlement checks.

### 13 December 2026 — follow-up fixes and package release

- The owner requested fixes for all seven follow-up findings, a push and a release across the project's distribution channels including npm. This covers merging to main, the version tag, GitHub Release and all twelve public packages.
- Apply the existing preparation, root and group deadline rules at admission and publication. Keep conflicting physical evidence as debt and honour direct PostgreSQL cancellation during a local wait.

### 13 December 2026 — defensive verification

- The owner requested work on `codex/security-hardening`, starting with the dependency documentation, tenant isolation, enrichment authorization, cursor binding, physical settlement and coordination. Fix confirmed defects with regression tests and verify the branch in CI.
- The owner requested the P1 and P2 review of transports, resource ownership, telemetry, browser behavior and package integrity on the same branch, with regression tests for confirmed defects.

### 13 December 2026 — patch release preparation

- The owner requested preparation of patch release 0.5.3 on `codex/security-hardening` after P0, P1 and P2 verification.
- After successful branch CI, the owner authorized merging and pushing `main`, running the Release dry run, publishing all twelve 0.5.3 packages to npm and pushing the `v0.5.3` tag.
- The owner requested a public GitHub Release for the existing `v0.5.3` tag with a description of the changes.

### 14 December 2026 — DEV article

- The owner requested publication of a DEV article about PQE with links to the npm library and GitHub repository. The request covered one [published article](https://dev.to/watscho/zero-http-requests-one-busy-slot-a-nodejs-race-in-finally-35o3).

### 15 December 2026 — HTTP Provider SDK, Redis and Next.js

- The owner requested a reusable HTTP Provider SDK followed by Redis and Next.js, in that order.
- The owner approved extending `SourceAdapter.kind` with `"redis"` and adding the `next` dependency.

### 15 December 2026 — merge the integrations and publish to npm

- The owner requested merging `codex/http-provider-sdk` into `main` and publishing the next release of the `@pqe-pro` packages on npm.
- The owner approved registering `@pqe-pro/provider-http`, `@pqe-pro/source-redis` and `@pqe-pro/next` using public `0.0.0-stage` placeholders and enabling publication from `watscho/pqe-pro` through `release.yml` in the `npm-release` environment.
- The owner approved pushing the `v0.6.0` tag after npm publication.

### 15 December 2026 — memory budget review

- The owner requested the next item after 0.6.0, starting with the memory budget analysis and measurements. No change to a resource limit was requested.

### 15 December 2026 — client refreshes and release timing

- The owner requested the next item after the memory budget review, the `previousData` client mode. Keep the work together on the branch for a later joint release.

### 15 December 2026 — terminal telemetry

- The owner requested `terminal` on the public `Telemetry` port as the next item for the joint release.

### 15 December 2026 — CI coverage

- The owner requested broader CI coverage and deferred the joint release.

### 15 December 2026 — refusal paths

- The owner requested the next roadmap item, coverage for the 21 listed error codes. The joint release remains deferred.

### 15 December 2026 — accessibility

- The owner asked to continue with the next roadmap item after refusal coverage, the accessibility audit. The joint release remains deferred.

### 15 December 2026 — empty tenant IDs

- The owner asked to proceed with the first remaining item, rejecting empty tenant IDs in the PostgreSQL source fixture (G2-20). The joint release remains deferred.

### 15 December 2026 — multiple Work Items boards

- The owner asked to continue with the second item, supporting and testing multiple board memberships for a single Work Items principal (G2-18). The joint release remains deferred.

### 15 December 2026 — joint 0.7.0 release

- The owner authorized fixing release issues first, updating `main`, publishing all 15 packages to npm with `latest` after the dry run, pushing `v0.7.0` and publishing the GitHub Release.
- Review the classification of `GENERATION_TRANSITION_REJECTED` after the release. Any change to the outcome classification still needs an explicit decision.

### 15 December 2026 — generation transition classification

- For the next release, the owner approved changing only `GENERATION_TRANSITION_REJECTED` to `CONTROL_REJECTED`, keeping `not_started` after a successful rollback. The generation guard continues to return `GENERATION_FENCED`. An unconfirmed rollback remains `uncertain / CONTROL_UNAVAILABLE`.

### 15 December 2026 — delivery comparison

- Remove Legacy Lab completely. Preserve the active checks on the main engine, including PostgreSQL, browsers and load scenarios. Local commands may change.
- Use the standard PQE v1 query and enrichment routes, bodies, response codes and headers. Keep the public protocol unchanged.
- Derive the local application's logical memory budget from the memory plan for 32 preparations and 128 executions with 16 concurrent delivery calls, up to 1.8 GiB. Keep the package default at 128 MiB.

### 15 December 2026 — continue after the delivery comparison

- The owner asked to take the next roadmap item and keep all changes for a later joint release.

### 15 December 2026 — response limits

- The owner requested alignment of the specification and engine for `resource_limit` and `RESPONSE_LIMIT`. Keep the joint release for later.

### 15 December 2026 — continue after response limits

- The owner asked to continue with the next roadmap item and keep the changes for a later joint release.

### 15 December 2026 — Nginx in CI

- The owner requested integration tests through Nginx in CI and deferred the joint release.

### 15 December 2026 — continue after Nginx integration

- The owner asked to continue with the next CI coverage item. Keep the changes for the joint release.

### 15 December 2026 — release review and planning

- The owner requested verification of the published 0.7.0 packages and GitHub CI, and a written plan with estimates and proposed release groups. Leave task selection, implementation and any new release for a later decision.

### 16 December 2026 — public documentation

- The owner requested a landing page and full public API documentation, automatic GitHub Pages publication on pushes to main and a push to main limited to the site, automation and related documentation.

### 16 December 2026 — expanded integration reference

- The owner requested practical API documentation, examples, integration and operations guides, syntax highlighting, themes and linked navigation. The owner approved pushing the checked documentation changes to main and publishing through GitHub Pages.

## 16 December 2026 — Documentation and package homepage

The owner approved pushing the documentation, examples and homepage changes to main, deploying Pages and publishing all 15 packages together at 0.7.1. Database setup is restricted to disposable project-owned PostgreSQL, MySQL and Redis instances.

### 23 December 2026 — merge the unreleased work

- The owner approved combining `codex/release-plan` with `main` on a new working branch, pushing that branch and running CI. This does not cover pushing to `main` or a release.

### 23 December 2026 — stabilise the coordination job

- The owner approved starting the investigation of the unstable coordination job with diagnostics and repeated runs on a separate branch. This does not cover pushing to `main` or a release.

### 23 December 2026 — Next.js test failure

- The owner asked to investigate the intermittent Next.js test failure.

### 23 December 2026 — browser installation in CI

- The owner asked to investigate the browser installation that hung in the `postgres` job, and approved pushing the fix to the working branch after the test with slow servers.

### 23 December 2026 — 0.7.2 release

- The owner approved pushing all work of `codex/coordination-stability` to `main`, preparing the release and publishing it in full: all 15 packages on npm with `latest`, the `v0.7.2` tag and the GitHub Release.

### 23 December 2026 — next item postponed

- The owner declined to start Resilience in CI for now ("Не сейчас"). No other item is approved.

### 23 December 2026 — leaner documentation

- The owner asked whether the documentation is too heavy for coding agents and approved all four proposed steps ("Делай все четыре"): a short `state.md` with its history in the archive, a replace-not-append rule with a size test, an `.rgignore` for the records, and splitting the large references. The work goes to a separate branch. This does not cover pushing to `main`.

### 23 December 2026 — merge the leaner documentation

- The owner approved merging `codex/docs-lean` into `main` and pushing it after CI passed ("Влить в main"). This does not cover a release.

### 24 December 2026 — easier integration

- The owner asked how to make integration easier. Of the options presented, the owner excluded redesigning the core ("E исключаем") and supported a facade ("Фасад хорошая идеа") with several preconfigured modes, each open to overrides, while the raw API remains the Pro level.
- After the use-case analysis, for which the owner allowed consulting GPT-6.3 Astra, the owner approved preparing the design of the first two core fixes, memory admission and containment of a failed source ("Хорошо, подготовь дизайн"). This does not yet approve the change of documented behaviour that the designs describe, a push to `main` or a release.
- The owner approved both designs, [ADR 004](../adr/004-optional-source-containment.md) and [ADR 005](../adr/005-memory-charge-by-declared-size.md), and their implementation on `codex/failure-containment` ("Утверждаю обе"). This covers the `failureScope` setting, the outcome `skipped / circuit_open` for a closed source and the new memory charge. It does not cover a push to `main` or a release.
- After CI passed, the owner approved merging `codex/failure-containment` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of the next step, a limit of active requests per tenant ("Подготовь дизайн"). The result is [ADR 006](../adr/006-active-request-limit-per-tenant.md). This does not yet approve its implementation.
- The owner approved [ADR 006](../adr/006-active-request-limit-per-tenant.md) and its implementation on `codex/tenant-limit` ("Утверждаю"). This covers the limits `tenantRequests` and `principalRequests`, the source share `tenantCapacity`, the answer 429 `RATE_LIMITED` and the telemetry reason `rate_limited`. It does not cover a push to `main` or a release.
- After CI passed, the owner approved merging `codex/tenant-limit` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of the next step, the start order of groups ("Подготовь дизайн"). The result is [ADR 007](../adr/007-server-chosen-group-order.md). This does not yet approve its implementation.
- The owner approved [ADR 007](../adr/007-server-chosen-group-order.md) and its implementation on `codex/group-order` ("Утверждаю"). This covers the new default, the shortest timeout first, and the optional list `groupOrder`. It does not cover a push to `main` or a release.
- After CI passed, the owner approved merging `codex/group-order` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of the next step, sending only the latest input from the browser store ("Подготовь дизайн"). The result is [ADR 008](../adr/008-latest-input-in-the-browser-store.md). This does not yet approve its implementation.
- The owner approved [ADR 008](../adr/008-latest-input-in-the-browser-store.md) and its implementation on `codex/latest-input` ("Утверждаю"). This covers the waiting input instead of `STORE_RUN_LIMIT`, the option `delayMs` of `run`, and the changed assertions in two existing tests. It does not cover a push to `main` or a release.
- The owner approved merging `codex/latest-input` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of `createPqe()`, the mountable handler and the first modes ("Подготовь дизайн для createPqe()"). The result is [ADR 009](../adr/009-create-pqe-and-modes.md). This does not yet approve its implementation.
- The owner approved [ADR 009](../adr/009-create-pqe-and-modes.md) and its implementation on `codex/create-pqe` ("Все реализуем ну"), after a list of what its first version leaves out. This covers the modes, the defaults of `defineQuery`, queries without a root, `createPqe()`, its handler and the optional `RuntimeQuery.root`. The words also ask for the items left out; each of them still needs its own design, because the ADR does not describe them. It does not cover a push to `main`, a release or new dependencies.
- The owner approved merging `codex/create-pqe` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of reporting errors of host code, roadmap item 32 ("Подготовь дизайн"). The result is [ADR 010](../adr/010-errors-of-host-code.md). This does not yet approve its implementation.
- The owner approved [ADR 010](../adr/010-errors-of-host-code.md) and its implementation on `codex/host-errors` ("Утверждаю"). This covers `onError`, the closed list of expected failures, the default log of `createPqe()` with its limit, and the reasons that adapters attach. It does not cover a push to `main` or a release.
- The owner approved merging `codex/host-errors` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of simpler sources, roadmap item 33 ("Подготовь дизайн"). The result is [ADR 011](../adr/011-simpler-sources.md). This does not yet approve its implementation.
- The owner approved [ADR 011](../adr/011-simpler-sources.md) and its implementation on `codex/simpler-sources` ("Утверждаю"). This covers the defaults and the numbers of `scarce`, `RestSource` with 404 as `null`, the two changed security rules (a request value fills only a registered place in a route; public certificate authorities for `RestSource`), and the breaker that counts timeouts. It does not cover a push to `main` or a release.
- The owner approved merging `codex/simpler-sources` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of a handler for Web `Request` and `Response`, roadmap item 34 ("Подготовь дизайн"). The result is [ADR 012](../adr/012-web-request-handler.md). This does not yet approve its implementation.
- The owner approved [ADR 012](../adr/012-web-request-handler.md) and its implementation on `codex/web-handler` ("Утверждаю"). This covers `pqe.fetch`, `sharedPqe`, `serverPackages`, the weaker proof of delivery over a Web stream, limits that count per process, the replaced instance in development, and support for Next.js on Node only. It does not cover a push to `main` or a release.
- The owner approved merging `codex/web-handler` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner asked for the design of the modes `search` and `patient`, roadmap item 35, and for the work to be done ("Да, все подготовь, все делай."). The result is [ADR 013](../adr/013-search-and-patient-modes.md) and the implementation of `search` on `codex/search-patient`. The higher limits of `patient` are proposed there and not yet approved. This does not cover a push to `main` or a release.
- The owner approved merging `codex/search-patient` into `main` and pushing it ("Влить в main"). This does not cover the higher limits of `patient` or a release.
- The owner approved the mode `patient` with the limits proposed in [ADR 013](../adr/013-search-and-patient-modes.md#what-patient-would-change) and its implementation ("давай patient"): 20 s for the whole answer of the mode and for calls to HTTP, REST and gRPC services, a silent connection of the own server for the time of its query plus 1 s, and 30 s for `clientBudgetMs`. Databases, Redis and the shutdown times stay. This does not cover a push to `main` or a release.
- The owner approved merging `codex/patient` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner approved Express and Fastify as development dependencies and the tests of the handler in both on a separate branch ("Да, давай продолжай, делай все."). This does not cover a push to `main` or a release.
- The owner approved merging `codex/host-frameworks` into `main` and pushing it, and deleting the branch `codex/express-fastify`, which it replaces ("да, все сделай."). This does not cover a release.
- The owner approved running the eight resilience scenarios in CI, roadmap item 1, on a separate branch ("Ладно, продолжай работу. Что дальше?" after the proposal of that step). This replaces the postponement of 23 December for this item. It does not cover items 2 to 4, a push to `main` or a release.
- The owner approved merging `codex/resilience-ci` into `main` and pushing it ("Влить в main"). This does not cover items 2 to 4 or a release.
- The owner approved running the fleet suite in CI, roadmap item 2, on a separate branch ("Начать Fleet"). This does not cover items 3 and 4, a push to `main` or a release.
- The owner approved merging `codex/fleet-ci` into `main` and pushing it ("делай"). This does not cover items 3 and 4 or a release.
- The owner approved running the coordinator recovery suite in CI, roadmap item 3, on a separate branch ("Начать восстановление координатора"). This does not cover item 4, a push to `main` or a release.
- The owner approved merging `codex/coordinator-recovery-ci` into `main` and pushing it ("Влить в main"). This does not cover items 4 and 37 or a release.
- The owner had all finished and throwaway branches deleted and put the remaining tests off ("Удали все лишние ветки, эти тесты и т.д оставим на потом"). Fifty branches were deleted here and on GitHub; `docs/pg17-cpu-integration-analysis` was kept for its unique document. This does not cover a release.
- The owner approved preparing 0.8.0 on `codex/release-0.8.0` with the missing parts of the site ("Подготовить 0.8.0"). This does not cover a push to `main`, the publication or the tag.
- The owner approved merging `codex/release-0.8.0` into `main` and releasing 0.8.0 in full ("Выпустить 0.8.0"): all 15 packages on npm with `latest`, the tag `v0.8.0` and the GitHub Release. This does not cover later versions.
- The owner approved merging the record of the publication and the corrected transport cutoff test into `main` ("Влить в main"), and then starting roadmap item 37 on a new branch ("Начать"). This does not cover a merge of that branch, item 4 or a release.
- The owner approved merging `codex/fast-shutdown` into `main` ("влить в main"). This does not cover item 4 or a release.
- The owner asked for the design of how an application ends up with one copy of `zod`, without changes to the code ("Подготовь дизайн"). The result is [ADR 014](../adr/014-one-copy-of-zod.md). This does not yet approve its implementation.
- The owner approved [ADR 014](../adr/014-one-copy-of-zod.md) and its implementation on `codex/one-zod` ("Утверждаю"). This covers packages without `npm-shrinkwrap.json`, `zod` from 4.4.0 up to the next major version, `pg-pool` and `pg-protocol` as exact dependencies, the import form and the CI checks with a weekly run. It does not cover a merge into `main` or a release. Asked during the work whether `zod` should be replaced altogether, the owner decided to keep it ("Хорошо, тогда zod не выпиливаем").
- The owner approved merging `codex/one-zod` into `main` and pushing it ("Влить в main"). This does not cover item 4, items 39 and 40 or a release.
- The owner approved preparing 0.8.1 on `codex/release-0.8.1` with roadmap items 37 and 38, without waiting for item 4 ("Подготовить 0.8.1"). This does not cover a push to `main`, the publication, the tag or the GitHub Release.
- The owner approved merging `codex/release-0.8.1` into `main` and releasing 0.8.1 in full ("Выпустить 0.8.1"): all 15 packages on npm with `latest`, the tag `v0.8.1` and the GitHub Release, as for 0.8.0. This does not cover later versions.
- The owner approved merging the record of the publication of 0.8.1 into `main` ("Влить в main"). This does not cover items 39 and 40.
- The owner approved items 39 (short README) and 40 (CommonJS) on a new branch ("Начать оба"), without a change to the packages. This does not cover a merge into `main` or a release.
- The owner approved merging `codex/readme-commonjs` into `main` ("Влить в main"). This does not cover a release.
- The owner approved item 4, the soak smoke in routine CI, on a new branch ("Начать soak-тест"). This does not cover the full soak (6), the benchmark (7), a change of limits, a merge into `main` or a release.
- The owner approved merging `codex/soak-smoke` into `main` and, on a new branch, repairing the breaker (roadmap item 41) and the PostgreSQL race test that checks the closed socket too early ("do it"). This does not cover merging the repair into `main` or a release.
- The owner approved merging `codex/breaker-timeouts` into `main` and pushing it ("Влить в main"). This does not cover a release.
- The owner approved preparing 0.8.2 on `codex/release-0.8.2` with the repair of the breaker and the CommonJS section of the package guide ("Подготовить 0.8.2"). This does not cover a push to `main`, the publication, the tag or the GitHub Release.
- The owner approved merging `codex/release-0.8.2` into `main` and releasing 0.8.2 in full ("Выпустить 0.8.2"): all 15 packages on npm with `latest`, the tag `v0.8.2` and the GitHub Release, as for 0.8.1. This does not cover later versions.
- The owner approved merging the record of the publication of 0.8.2 into `main` ("Влить в main"). This does not cover items 6 and 7 or a release.
- The owner approved items 6 and 7, the full delivery soak and the browser benchmark ("Начать полный soak-тест и benchmark"). Both run on request in a workflow of their own, without a schedule. The benchmark uses stock Playwright Chromium on GitHub-hosted runners, because the reference browser and its stand are parked. This does not cover a change of limits, a merge into `main` or a release.
- The owner approved merging `codex/soak-benchmark` into `main` and pushing it once the soak has passed ("Влить в main, когда soak пройдёт"). It passed. This does not cover a release.
- The owner approved items 14 and 15, the memory measurement and the workload profiles, on a new branch ("Начать измерение памяти и профили нагрузки"). This does not cover a change of the memory limit, the copy factor or the bounds of source answers, a merge into `main` or a release.
- The owner approved merging `codex/memory-profiles` into `main` and continuing with the proposed items 42 (half the memory charge) and 43 (larger source answers) on a new branch ("Давай, продолжай, делай.", in answer to the report that proposed both and asked about the merge). This does not cover merging the new branch into `main` or releasing 0.9.0.
- The owner approved merging `codex/memory-charge` into `main` and pushing it ("Влить в main"). This does not cover preparing or releasing 0.9.0.
- The owner postponed the release of 0.9.0 to add more first ("пока не релизимся, сделаем еще что то,что дальше?"). Items 42 and 43 wait in `main`.
- The owner asked for the design of a source for GraphQL, roadmap item 18 ("Подготовь дизайн"). The result is [ADR 015](../adr/015-graphql-source.md), proposed on `codex/graphql-source`. This does not cover its implementation, the development dependencies it names, a merge into `main` or a release.
- The owner approved [ADR 015](../adr/015-graphql-source.md) with all four points and its implementation on `codex/graphql-source` ("Утверждаю"): an error fails the call unless it asks for `partial`; queries only; `graphql` 17.1.0 and `graphql-http` 1.23.3 as development dependencies; one check by hand with Apollo Server 6 and GraphQL Yoga 6 outside the repository. This does not cover a merge into `main` or the release of 0.9.0.
- The owner approved merging `codex/graphql-source` into `main` and pushing it ("Влить в main"). This does not cover preparing or releasing 0.9.0.
- The owner put MongoDB, roadmap item 17, before the release of 0.9.0 ("Сначала MongoDB", in answer to the proposal to prepare 0.9.0). The result is the design [ADR 016](../adr/016-mongodb-source.md), proposed on `codex/mongodb-source`. This does not cover its implementation, the dependency or the new package it names, a merge into `main` or a release.
- The owner approved [ADR 016](../adr/016-mongodb-source.md) with all four points and its implementation on `codex/mongodb-source` ("Да, утверждаю, а эта зависимость не утяжелит там ничего? [...] Пока новую версию не релизим."): an own client with `bson` 7.4.0 as the only new runtime dependency, the new package `@pqe-pro/source-mongodb`, MongoDB 7.0, 8.0, 8.3 and 9.0, and a CI job with their official images. The question about the weight is answered with measurements in the ADR. This does not cover a merge into `main`, a registration in npm or a release; the owner said that no new version is released for now.
- The owner approved merging `codex/mongodb-source` into `main` and pushing it ("Влить в main"). This does not cover a release, or the entry and Trusted Publisher of `@pqe-pro/source-mongodb` in npm.
- The owner approved the architecture work, roadmap items 8 to 13, on a new branch ("Начать пункты 8–13"). This does not cover touching a qualification stand or its scripts, a change of a public export, a merge into `main` or a release.
- The owner approved merging `codex/architecture-layers` into `main` and pushing it ("Влить в main"). This does not cover a release, or the entry and Trusted Publisher of `@pqe-pro/source-mongodb` in npm.
- The owner approved the performance analysis, roadmap item 16, on a separate branch ("Начать пункт 16"). This covers measuring and proposing. It does not cover a change of a limit, a default or a behaviour, items 44 to 46 that it proposes, a merge into `main` or a release.
- The owner approved merging `codex/performance-analysis` into `main` and pushing it ("Влить в main"). This does not cover items 44 to 46, a release, or the entry and Trusted Publisher of `@pqe-pro/source-mongodb` in npm.
- The owner approved roadmap item 44 on a separate branch ("Начать пункт 44"): a load test with one busy source and, only if it passes, four groups at once by default in `page`, `enrich` and `search`. The test did not pass, so the default stays. This does not cover the variant that [ADR 017](../adr/017-more-groups-while-the-source-is-free.md) proposes, a merge into `main` or a release.
- The owner approved [ADR 017](../adr/017-more-groups-while-the-source-is-free.md) and its implementation on `codex/groups-at-once` ("Утверждаю"): a third and fourth group while their source is free, as the default of `page`, `enrich` and `search`, and the optional policy value `extraGroups`. This does not cover a merge into `main`, a release, or items 45 and 46.
- The owner approved merging `codex/groups-at-once` into `main` and pushing it ("Влить в main"). This does not cover items 45 and 46, a release, or the entry and Trusted Publisher of `@pqe-pro/source-mongodb` in npm.
- The owner approved roadmap item 45 on a separate branch ("Начать пункт 45"): remove the repeated checks of the same value, with the same accepted values and error codes. This does not cover a merge into `main`, a release, or item 46.
- The owner approved merging `codex/check-once` into `main` and pushing it ("Влить в main"). This does not cover item 46, a release, or the entry and Trusted Publisher of `@pqe-pro/source-mongodb` in npm.
- The owner approved preparing and releasing 0.9.0 in full ("Хорошо, давай все подготовим к релизу и сделаем полноценный релиз"), after the answer that a release first needs the entry and Trusted Publisher of `@pqe-pro/source-mongodb` in npm: the branch `codex/release-0.9.0`, its merge into `main`, that entry with the same publisher as the other packages, all 16 packages on npm with `latest`, the tag `v0.9.0` and the GitHub Release, as for 0.8.2. This does not cover item 46 or later versions.
- The owner approved merging the record of the publication of 0.9.0 into `main` ("Все, что нужно, влей в main, чтобы все было, будет релизнута последняя версия"). This does not cover item 46 or a later release.
- The owner approved repairing the start of the test databases in CI on a separate branch ("Исправить"): reserve their ports on hosted runners, and show the reason of a failed Docker command, which changes `tests/pro/profiles.mjs`. This does not cover a merge into `main`.
- The owner approved merging `codex/ci-ports` into `main` and pushing it ("Влить в main"). This does not cover deleting `codex/ci-ports-probe` or a release.
- The owner approved deleting the 19 branches merged into `main` and the throwaways `codex/ci-ports-probe` and `codex/mongodb-prototype` on GitHub and on the Mac ("Удалить ветки"). `docs/pg17-cpu-integration-analysis` stays.
- The owner approved merging `codex/record-branches` into `main`, pushing it and deleting that branch ("Влить в main"). This does not cover item 46 or a release.
- The owner approved rewriting the author, committer and tagger address of all commits and tags to the GitHub noreply address, force-pushing `main`, `docs/pg17-cpu-integration-analysis` and the 19 release tags, and deleting the old GitHub Actions runs ("Да, чистим всё"). Trees, dates and messages stay the same. The commit hashes on the current pages are updated; the pages under `docs/archive/` and the npm provenance of released versions keep the old ones. This replaces the decision of 6 December 2026 to keep the release tags where they were.
- The owner approved repairing what the rewrite and the deleted workflow runs broke, including the pages under `docs/archive/`, deleting every branch except `main`, and pushing the result to `main` ("Давай, что сломалось, это все обновим. Удалим все лишние ветки, оставим только main ветку. И последняя версия будет залита в main."). The archive is changed only in commit hashes, links to deleted runs and the sentences that describe this. The analysis that only `docs/pg17-cpu-integration-analysis` held is added to `main` before that branch is deleted. This does not cover a release.
