# Isolated Chromium GOAWAY candidate verification

The exact local Chromium 156.0.8078.4 candidate at revision `f842f52ef39fd97b449eb27cff414bf05a98ddce` passes its reviewed native regression and the single approved real-browser HTTP/2 connection-replacement experiment. This establishes the scoped prerequisite for explicitly selecting this artifact in PQE qualification. It does not establish full PRO acceptance or repair the installed upstream browser.

## Construction and identity

The original six-hour construction allowance expired and its failed outcome remains preserved. The human separately approved one additional four-hour window, activated once at 2026-11-13T11:08:45.748922Z. The same four-job build completed at 12:17:25.687898Z, with all 9,733 remaining actions successful and positive compiler-group and storage-observer cleanup. Original limits, source patch, GN arguments, project-local Metal tools and ancestor Node dependency isolation were retained.

- [Exact build inputs](chromium-build-inputs-v7.json): `a80ecb3d106c5a0103dd5191593868f309c3409e1de2a07a24242d28e61a05d0`.
- [Successful terminal outcome](chromium-browser-compile-time-extension-outcome.json): `96cbbee55c697d981c00a9d604d4196f9a3922b89591245b5c753f964c752bc0`.
- [Complete bundle seal](chromium-browser-bundle-seal.json): `6fd2483fdcfb34dc7345827ced1212ab81de9c0f18a693ccf5c14b660c9b7bd7`.

The sealed bundle contains 683 entries and 731,255,764 regular-file bytes. Its complete inventory digest is `501d3834b821e9ec73b0ff56fa1e820645541b7d61622ae570b0990dd426216f`; the inventory covers Framework libraries, resources, modes and contained relative links, not only the launcher executable.

The prior 78/78 native result remains valid for the exact reviewed four-file candidate. Its binary was rehashed before launch preparation and remains `b8992818892d2e1188ca0f9a46e8352a2cbdff8777817541411b8e3c80355ab1`. No unchanged native rerun was performed. The build inputs retain the precise native result, review, execution manifest and unchanged command-graph proof.

## Real-browser causal result

The [immutable launch anchor](chromium-causal-launch-inputs-v1.json) and [independent launch review](chromium-causal-launch-independent-review-v1.json) precede the single offered run. The [read-only preflight](chromium-causal-preflight.json) verifies the existing rc12 physical profiles, daemon and repaired clock policy, host resources and database quiescence. No new database, witness, clock adjustment or runtime restart was introduced.

The [exclusive offered marker](chromium-causal-offered-once.json) records run `8eeb82ff-ca40-4130-9175-68fe0cd05746`, started at 2026-11-13T12:27:25.036Z. The [terminal causal result](chromium-causal-churn-result.json), SHA-256 `b1d331f9725c281f6859ace1b255ed61dcafb7931ed57bcc0636c343d7ec11b2`, passes:

- 10,000 offered and completed POSTs in 12,360 ms, with 16 concurrent requests and no failed request.
- Exactly one upstream arrival, browser request, response and completion per index. Every counter-vector digest equals the digest of 10,000 one-byte values of one.
- Eleven HTTP/2 connections: one with 998 responses, nine with 1,000 and the final one with two. Default connection replacement occurred without increasing keepalive limits.
- Zero browser console/page errors, unknown failures or observer overflow; maximum observed active requests 16 and final active requests zero.
- Standard TLS hostname/validity checks remained enabled through an isolated exact-leaf certificate database; system trust was unchanged.
- Browser, proxy and upstream closure, experiment joining and guard release are all confirmed. Complete bundle inventories before and after the run match the anchored seal exactly.

The original bounds remain 10,000 POSTs, 16 concurrent requests, 3 seconds per request and 120 seconds for workload/observer completion. Nginx retains 1,000 keepalive requests and 128 concurrent HTTP/2 streams. The single causal allowance is consumed; this passing result authorizes no duplicate experiment.

The [independent result review](chromium-causal-result-independent-review-v1.json), SHA-256 `5d5fda3018c0fd55039c9fee94dfb0cbd86eed111b373fe9887d875721377cc5`, confirms the retained evidence supports this exact artifact’s finite causal gate, with no concrete blocker. It introduces no broader release claim.

## Maintained integration and affected regression

The [integration source inventory](reference-browser-integration-source.json), semantic SHA-256 `c993c97702f6c5633e9580567a1b2529f423a9c91d8e7d73a4c1e46c6b27a18e`, contains 863 maintained inputs. Exactly 24 paths differ from the 857-file pre-integration inventory; no application implementation, compiled package, production image, database target or numeric acceptance bound changed. Five focused qualification modules and one contract-test file were added. The causal result above retains its earlier source binding.

Every maintained Chromium launch now selects the fixed sealed executable. Native and pipeline owners verify all 683 bundle entries plus 30 pinned construction/native/causal proof files before traffic and after joined browser work. Packed React consumers and standalone Playwright hold the same protection; scans never run inside measured traffic. The performance journal requires exactly one strict browser identity before any attempt or active window. Frozen inputs, native outcomes and the final collector require matching artifact identities and chronological, same-run verification receipts. WebKit and the existing separate private-CA versus standard-verification scopes are preserved. The isolated CI configuration selects the authorized rc12 set.

Independent review [v1](reference-browser-integration-independent-review-v1.json) and [v2](reference-browser-integration-independent-review-v2.json) identified uncertain-close custody and stale/missing-parent guard borrowing. Both are corrected in [v3](reference-browser-integration-independent-review-v3.json), SHA-256 `b8366e93363dfb1b61b56df90e5dcfa8ed2c06fafacd3c1bc51f4bb6f9b65556`, which reports no remaining static blocker for the exact 24 paths. Browser ownership clears only after awaited close confirms disconnection. Failed/unknown native or pipeline browser children retain their parent guard; standalone E2E releases only after a passed terminal framework result. Borrowing requires the exact fresh parent token plus real ancestry and never creates a replacement for a missing parent lock. A retained guard requires positive cleanup investigation under the existing recovery policy; PID absence alone does not authorize deleting it.

Formatting, scoped zero-warning lint, the four canonical strict TypeScript programs and changed-hunk review pass. The final [affected contract regression](reference-browser-contract-tests-v2.log) passes 41/41 with no failures, skips or cancellations. The earlier 39-case result is retained separately.

| Executed affected stage                                                             | Result and evidence                                                                                  |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Standard browser TLS, h2 multiplexing and failure diagnostics                       | [3/3 passed](../2026-11-13T13-08-24.020Z-browser-trust/outcome.json)                                 |
| Compiled HTTPS UI B/C/D, cancellation and tenant isolation                          | [1/1 passed, Chromium and WebKit](../2026-11-13T13-09-12.028Z-browser/outcome.json)                  |
| Existing production images on PG17/PG18, browser conformance and role-bound fencing | [3/3 passed](../2026-11-13T13-10-09.247Z-image-conformance/outcome.json)                             |
| Direct native SSR and packed React18/19 hydration through HTTPS                     | [2/2 passed](../2026-11-13T13-11-31.030Z-ssr/outcome.json), including 12/12 packed consumer outcomes |
| Existing local interface regression                                                 | [16/16 Chromium/WebKit E2E passed](reference-browser-legacy-e2e-v1.log)                              |

Packed consumer output is `artifacts/consumers/2026-11-13T13-11-56.037Z/results.json`. Standalone E2E output is `artifacts/e2e/2026-11-13T13-13-03.403Z-c6b95c4a-b9e8-41c7-9b52-baa6241e9f9a/results.json`, alongside `reference-browser.json`; its reporter completed actual before/after artifact verification. All native runners report no source drift. Every before/after bundle identity matches and both shared guards are absent after successful completion. No duplicate private package/image build or causal/witness run was added.

## Remaining qualification

The browser integration module is verified within the scope above. Closure documentation creates a documentation-only successor of the tested source; exact current source/artifact review remains required before original failed/affected PG18 stress, both skew campaigns and affected comparisons continue. Prior successes and failures retain their actual bindings.

Final acceptance still requires the stabilized complete frozen 69-stage pipeline, its sequential uninterrupted two-hour PG17/TLS and PG18/TLS soaks, terminal fault campaign, independent security review and complete evidence collection. Neither soak has started. No performance or soak gate is passed by the public-stub experiment or these functional browser checks. No full PRO certification, publication or deployment is claimed.
