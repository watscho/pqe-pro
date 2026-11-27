# Independent frozen-candidate security review

Date: 27 October 2026 (Asia/Tbilisi). Scan `c7d1c3ba-16a5-4416-b444-8999b33cbb79`.

## Candidate and methodology

Maintained source manifest: **567ff39f50a3bd359f143e796320a2773dce7dd4251305b77905c72d8bb8eb94**,589 regular inputs. The exact manifest was obtained by the frozen sourceManifest() implementation, copied regular-only to `.runtime/security-final-candidate/source`, and checked again after copying and audit. Plugin snapshot: `codex-security-snapshot/v1:sha256:16433a7c7bd8601f0b1126318f1993afebb2cc32ed3ba47e33dec1b27a49fcca`. No live repository-root scan, socket, generated .runtime tree or node_modules was included.

This assessment uses current source-backed boundary review plus explicitly verified exact-byte continuity from the earlier independent production, integrated, attribution/operations and terminal/TF-01-correction assessments.523 inputs match one of those retained snapshots;66 are new or changed. **Byte equality alone is not a claim that every old snapshot file was previously security-audited.** The complete production97-module graph had already received the integrated source audit; those97 modules and all194 compiled files remain unchanged. New/changed security-owning scripts, evidence parsers/collectors/reporters, test guards and composition paths were traced separately. Nonproduction test/assertion data are assessed for their reachable operator/I/O authority and packaging exclusion; this is not an independent proof that every functional assertion is sufficient for a production gate.

Security coverage is complete for the declared frozen candidate's material executable/trust surfaces: production public/server/browser/coordination/source paths, private distribution/container graphs, manual isolated CI, evidence/obligation collector and owned qualification/fault control entrypoints. It is a static/code-and-artifact security assessment, not complete native, performance, soak, legal or deployment acceptance. Prior partial whole-directory reports are not reclassified; their reviewed surfaces are inherited only where exact bytes and current consumers agree. No independent baseline subworker was started because additional agents were forbidden; sequential audit fallback is disclosed.

## Decision

No reportable security vulnerability or unresolved security blocker was established for this exact candidate. Historical SEC-INTEGRATION-01/02 and TF-01 corrections remain intact; old failures and sealed reports stay unchanged. The independent security receipt binds only this source/package/image set. A changed source tree/package/image must not reuse it. This decision does **not** mark the RC ready.

## Production and artifact bindings

Private package: `artifacts/distribution/2026-10-26T20-23-45.830Z/progressive-query-engine-0.1.0.tgz`,SHA-256 `1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b`.

Exact selected image bundle: `artifacts/images/3fb53e18-6ee1-4587-8c15-a7e59a5748df/manifest.json`.

| Role     | Immutable image ID                                                      |
| -------- | ----------------------------------------------------------------------- |
| worker   | sha256:d7dedaff848854b5d9f2c9e6eff08134b9e0e2676fdf7cb422a5a7a8247f4362 |
| control  | sha256:9f95172ed25bf87d38fa1a21838e4cab5a7e318eb6113af8edc135339d722800 |
| provider | sha256:dfc24d5a886cd0481a64556b734ec9fd0ede5a1b1bab32713fd692ea7627badc |

Fresh offline independent audit rechecked all4,077 recorded checksum paths, exact role contexts(worker1377/control1343/provider1345files), recipe recomputation, paired build config receipts, image/rebuild equality, pinned16runtime package graph and package/compiled/source continuity. Each role carries253notice files/1,414,257bytes, exactly matching strict attribution filesystem admission. SBOMs bind image/notice/inventory and146installed instances,88OS records,10bundles and installed dependency references. This rechecks retained artifacts/receipts, not new container execution.

Attribution manifest `145e8b7ec621b2959634be3758435587a6d5e57532381815724e0f2b30a9c565`; inventory `4623eceec6c4ca6369f7b50b60587eb3f4385bbad8c696c45f41a47787166a90`. Parent engineering's bounded technical acceptance memo is distinct from the immutable manifest's original flags. Legal assurance and human legal approval remain false; licensing remains undecided; no external redistribution/deployment is authorized or performed.

## Security boundary conclusions

- Existing public admission-before-read/auth, bounded identity/domain contexts, OIDC/cursor validation, fixed parameterized SQL/RLS, batch/sequence/public-schema validation and safe text/SSR serialization remain exact-byte reviewed controls. There is no new public arbitrary SQL/loader/recovery/fault route.
- Source physical ownership, verified-TLS cancellation/settlement, authority epochs/transactional budgets/intents, trusted fencing and original-identity retirement remain unchanged production controls. Logical timeout, cancel ACK, current backend absence or heartbeat does not clear unidentified debt.
- Browser generation/subscription/SSR ownership and public-only package facets remain in the reviewed compiled graph. Consumer/hydration fixtures remain local and isolated; test-CA browser exceptions do not change upstream/source verified TLS.
- Manual CI has no token permissions, checkout/untrusted PR trigger, external upload/publication/deployment. Validated profile/base/source digest are quoted arguments; dedicated owner host/environment and local Docker/DSN guards remain assumptions. The release verifier checks freeze before each step, serializes guarded resource ownership and binds private package and image copies.
- EvidenceReader rejects non-owned/traversal/symlink/hardlink/mutation cases, bounds JSON/JSONL/files and keeps actual raw SHA references. Final collector checks exact pipeline order/argv/time/source/package/image binding, actual native manifest command/report destinations, required producer hashes and explicit source-bound review receipts. Typed proofs are a fixed allowlist; no expression/code evaluator or report-text execution is introduced.
- The191-obligation inventory covers all25gates and every scheduled units/packed/native/release Node report. Final image-backed distributed/metrics/containment/backpressure assertions are mandatory (OR-01). Native inner command identity is exact (OR-03). Duplicates anywhere in each report, including nontarget passing records, reject (OR-04). Failed/skipped/todo/missing/foreign reports cannot be promoted by a zero command exit. Provisional coverage remains subordinate to independent final raw-proof validation.
- Performance producer guards are candidate-only, source-frozen and image-backed, with bounded browser/client/journal ownership, no active GC, explicit outcomes, quiescence before inspector action and positive teardown. Collector raw parsing independently rejects malformed/duplicate/truncated journals and candidate mismatches. This is source assurance; unfinished measured performance/soak gates remain actual execution requirements.
- Legacy lab/fleet/recovery/resilience/soak tools remain outside packaged production/import/container graphs. Their reachable fault targets use the owned loopback cluster or exact admitted application children, guarded source/backend tuples and shared ownership locks. They are trusted local operator tooling, not public query controls. Current terminal source interruption is exact owned candidate PG17/18 only, detached restore-first safety policy, no bootstrap/reset/sourceSIGKILL; it is LAST after bothsoaks. TF-01 now requires exact typed complete cleanup attestation and rejects every mixed failure.
- New PostgresSource race tests use explicit test-only prototype hooks guarded by actual BoundedPostgresClient, generation/PID/database/role/application identity and authorized loopback TLS socket. Hook originals and promises remain observed/restored; real source requests never gain a test latch or fault control.

## Executed and inspected evidence

Executed in a separate disposable frozen workspace:

```sh
node --test --test-concurrency=1 tests/qualification/final-receipts.test.mjs tests/qualification/gate-coverage.test.mjs tests/qualification/assertion-reporter.test.mjs
```

23pure tests passed (including18collector cases),zero failures/cancellations/skips;1562.828625ms. Independent full retained-image/package/source hash audit passed;589captured inputs unchanged.

Read-only inspection of parent-run `docs/evidence/pro/2026-10-26T22-00-17.798Z-postgres-races/` confirms six named passes and six raw scenario proofs, no source drift/failures, exact original identities and final zero observed backends. Profiles are PG17.11 andPG18.6 with TLS,pg8.23.1,negotiated protocol3.0. Late cancelled acquisition performs only one business statement; cancellation/completion is followed by a different tenant/backend; broken rollback observes the original rejection and exact backend disappearance. This addresses OR-02's distinct PostgresSource qualification boundaries. The reviewer did not execute that native run or treat it as final pipeline evidence; the frozen pipeline must still produce its own bound results.

Fresh4,077-path audit is in independent-audit.json. Parent engineering acceptance memo and its actual audit were read with their disclosed rights/version omissions. Existing promtool14+4rules/27scenarios/89asserts/24expressions remain synthetic; no live scrape/render/delivery is inferred.

## Parent receipt and residual execution boundaries

A security-only receipt may bind this exact reviewed589-input source digest, package1692 and the three image IDs above, referencing actual hashed canonical report/coverage/manifest/audit copies below docs/evidence/pro/. It must state independentReview=true,coverage=complete-frozen-candidate,unresolvedBlockers=0. It is neither a passing placeholder nor final-gates.json. Final pipeline package/image construction must preserve these bindings or final collection must fail.

All actual release prerequisites, native/fault/backpressure/browser/image qualification, stress/skew/B-C-D guardrails and both uninterrupted two-hour soaks remain separate requirements. No future result is presumed. Scope excludes deployment-specific provider/infrastructure canaries, advisory-database/CVE freshness lookup and legal rights clearance; no network access was used. These are explicit limitations of this source/artifact assessment, not claims of successful production certification.

No production/maintained source edits, additional agents, Docker/DB/browser/network/native/build/full-suite commands, business retries, debt resets, publication, deployment or external messages were performed by the reviewer. Only source snapshots, bounded pure verification and owned review/evidence outputs were written. Preserve all earlier sealed evidence.
