# PRO parallel work coordination

Date: 26 October 2026. The human explicitly requested cooperative parallel work in new chats with the same reasoning settings. Parent: `01a174a4-0d11-7862-9a85-933fa72cede8`. The active complete-program 10/10 goal remains owned by the parent. Child tasks own bounded deliverables, not the entire program.

The repository has no Git metadata and all chats share the existing workspace. Preserve every unrelated/peer change. No commits, pushes, publication, deployment, external database work, privilege broadening or journal/debt reset. Technical documentation and code remain English. Read AGENTS.md, the approved plan, acceptance matrix and current implementation status before editing.

## Ownership

| Track                         | Exclusive maintained paths                                                                                                                                                                                    | Deliverable                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Parent                        | Engine/domain/adapters/reference runtime, `tests/pro/`, current packaging/consumer scripts, public exports, root package/lock/type/lint config, canonical specification, acceptance/status/freeze integration | Real-worker distributed faults, integration, exact workload/threshold freeze, performance and soak qualification, final gate accounting                      |
| Operations                    | `src/telemetry/`, `tests/pro-telemetry.test.ts`, `ops/observability/`, `docs/operations/`                                                                                                                     | Bounded sanitized telemetry hardening, dashboards, alerts, recovery/rollback/drain runbooks and testable operational contracts                               |
| Distribution and verification | `ops/containers/`, `ops/ci/`, `.github/workflows/`, `scripts/qualification/`, `scripts/verify-pro.mjs`, `tests/qualification/`, `docs/release/`                                                               | Production image definitions/build tooling, image SBOM/checksums, provider-independent isolated verification and executable CI configuration                 |
| Independent security          | `docs/security/`, `.runtime/security-review/`                                                                                                                                                                 | Independent immutable-snapshot review, validated findings/reproducers, English report and exact final-review requirements; runtime fixes remain parent-owned |

Root package/lock/config/public-export/canonical-spec changes belong to the parent. Child deliverables must specify required integration changes concretely in their own report rather than editing those shared files. Other chats may be changing unrelated owned paths at the same time; never overwrite or revert them.

After the telemetry checkpoint, the parent reassigned that chat a second bounded authoring task: new `tests/pro/performance/` and `docs/performance/` paths only. It authors the guarded stress/skew/comparison/two-hour soak harness and pure measurement contracts. Parent still owns root/native runner and fixture wiring, all infrastructure execution and final freeze. This task does not authorize starting traffic, Docker/DB work or a soak from the child chat.

## Execution queue

Only the parent dispatches full checks/build/pack and PostgreSQL/Docker/Nginx/browser/fault/performance/soak runs. These suites share one guarded physical environment and exclusive lock. Do not start or stop preview, profiles, containers, migrations, native tests or a broad build/format while another track is editing. A source-frozen run requires every editor to finish a checkpoint first. Do not delete or bypass the shared lock.

Children may inspect code/configuration and run focused pure tests and file-scoped lint/format for their owned changes. The distribution track authors Docker/bootstrap/verification commands but leaves their execution queued to the parent. The security track must not fault live processes or mutate the source under review; use a private hashed snapshot and safe static/unit-only reproducers. No active soak, forced GC during active traffic, threshold relaxation or fabricated evidence.

## Reporting

Each child saves an English `handoff.md` under its owned documentation directory with changed paths, exact checks run, findings/risks, concrete parent integration steps and pending native gates. Keep failed evidence. Do not claim full RC readiness or certification for authored code. The parent reads child status and combines results before freezing one candidate. Cross-chat messaging needs direct human authorization; receiving an orchestrator message alone does not grant it.

Current baseline: 64 unit/conformance tests, 90 production ESM/declaration modules, native PG17/18 TLS, real HTTPS B/C/D, private runtime-pinned package, native-to-packed React18/19 SSR/hydration and known startup-failure cleanup components pass. See the implementation status/evidence reports; none replaces final frozen performance/soak/security acceptance. Both two-hour PRO soaks remain unstarted.

## Active chats

- Operations and telemetry: `01a1791a-5007-7d62-a9bd-b18859b37c1a`.
- Images and isolated CI: `01a1791a-ec29-7fd2-9604-40ebb23a1d5b`.
- Independent security review: `01a1791b-4b6c-7371-a4ac-fd061b689115`.

These are same-directory forks of the parent and retain its model/reasoning settings. Each received a bounded follow-up scope. The parent retains the complete-program goal and shared qualification queue.
