# Explicit rc2 qualification namespace handoff

Date: 2026-10-27. Scope: exactly one user-authorized namespace integration, without infrastructure execution.

## Fixed target

The active set is `candidate-20261027-rc2`, rooted at `.runtime/candidate-20261027-rc2/profiles`. Fixed PG17/PG18/control ports are 56832/57832/58832. Database names, pinned images, resource limits and physical budget calculations are unchanged. The authorization is the exact scope proposed in `docs/evidence/pro/2026-10-27-rc1-profile-debt/rc2-proposal.json`; that historical proposal file was not modified.

All four older namespaces remain explicit allowlist entries with their original directories, ports and manifest identities. Current full verification, gate coverage, final receipt collection, terminal fault watchdog and CI now require rc2. No arbitrary namespace, path namespace, prototype-property name, rc3 or ambient Docker override is accepted. This does not make old evidence eligible for current-candidate acceptance.

Rc1 retains three orphan generations, 14 unsettled operations including five unidentified acquisitions, and 39 source/18 provider units. Earlier retained ledgers remain separate. No ledger, owner record, reservation, volume or old evidence was changed, released, reset or reused.

## Changed paths

- `tests/pro/profiles.mjs`: explicit rc2 root/400-port-offset entry and strict manifest enum.
- `tests/pro/profiles.d.mts`: matching explicit qualification-set type.
- `tests/qualification/profile-sets.test.mjs`: rc3/path rejection, retained/active set enumeration, exact unique roots/ports across all five sets, all four ambient Docker override rejections and active CI contract/workflow agreement.
- `scripts/verify-pro.mjs`: current execution guard requires rc2.
- `scripts/qualification/gate-coverage.mjs` and `scripts/qualification/final-receipts.mjs`: current native evidence must identify rc2; historical review artifact paths remain historical.
- `tests/pro/postgres-restore-watchdog.mjs` and `tests/pro/postgres-interruption.test.ts`: current environment/manifest/container-label fault guards require rc2. Existing ownership, immutable container, volume, server and restoration checks are unchanged.
- `.github/workflows/pqe-qualification.yml` and `ops/ci/runner-contract.json`: explicit active rc2 namespace and fixed ports.
- `AGENTS.md`, `docs/Progressive-Query-Engine-Production-Design.md`, `docs/implementation-status.md` and `docs/PRO-Acceptance-Matrix.md`: English scope clarification, retained-debt boundary, no rc3 authorization and no inferred bootstrap/qualification success.
- This handoff, `docs/operations/rc2-profile-scope-handoff.md`.

## Executed checks

- `node --test --test-concurrency=1 tests/qualification/profile-sets.test.mjs`: 5/5 passed. Child processes import namespace metadata only; they perform no Docker or database operation.
- `npm run check:spec`: passed; 20/20 appendix tests, strict appendix compilation, 34 code fences, 37 anchors and valid JSON/English prose.
- Pinned Prettier ran successfully only on the changed paths, followed by this handoff.

No heavy/full tests, native suite, build, source-hash sweep, Docker command or database/network operation was run. `src/` and `application-fixture.ts` were not edited. Spec checking writes only its existing generated `.runtime/spec-check` files. This contributor did not create/start/stop/bootstrap rc2 or any other infrastructure.

## Next owner

The parent owns infrastructure provisioning, reviewed source/artifact freeze, prepared-query/controller bridge integration, full quality/native qualification, independent security binding and all measurements. Existing thresholds and acceptance requirements are unchanged. Namespace integration is not a passed production gate and does not prove the root cause or resolution of any failed campaign. No further profile creation is authorized.

All listed files return to parent ownership at handoff.
