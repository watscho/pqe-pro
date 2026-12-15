# Roadmap

Everything known that is still to do on the `@pqe-pro/*` packages, in the order we intend to take it. It is a work list, not a promise: an item leaves this page when it is done or dropped, and the change is recorded in `CHANGELOG.md` and [the current state](qualification/state.md). Owner answers go to [decisions.md](qualification/decisions.md).

Items marked **Ask first** need the owner's answer naming the action before work starts, as `AGENTS.md` requires (dependencies, public API breaks, protocol, thresholds and outcome classification, branch deletion, publishing, the parked qualification stands).

Sources of this list: the "Known divergences" sections of the [domain pages](domains/README.md) and the engineering pages, section 4 of [the divergence review](qualification/divergences-v8.md), [the v9 plan](qualification/v9-plan.md), the TODO in `.github/workflows/ci.yml`, and the open risks in the state. When one of those changes, update this page in the same change.

## 1. Open owner decisions

| Item                                                | Question                                                                                                                                                                                                                                      | Where                                                         |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Reference memory budget (divergence review item 14) | Section 24.2 now matches the admission rules. The current 128 MiB budget allows three maximum-size streams or two aggregates. Revisit only with representative workload measurements. **Ask first** before changing a limit.                  | [Memory planning](domains/query-execution.md#memory-planning) |
| One board per principal (item 19)                   | The reference schema lets a principal belong to one board per tenant. Seed a second board so that "member of a board" is tested as the input suggests?                                                                                        | [work-items.md](domains/work-items.md)                        |
| Classification of `GENERATION_TRANSITION_REJECTED`  | It is mapped to `GENERATION_FENCED` in the owner-command map. **Ask first** (outcome classification).                                                                                                                                         | [coordination.md](domains/coordination.md)                    |
| Deleting the legacy lab                             | Decided on 5 December 2026: fence now, delete later. The files still live in `src/execution`, `src/catalog`, `src/protocol`, `src/server` and `src/web`; deleting them removes duplicate vocabulary and the unbounded lab cleanup wait. When? | [legacy-lab.md](domains/legacy-lab.md)                        |

## 2. Package features

[Version 0.6.0](../CHANGELOG.md#060) adds the HTTP Provider SDK, Redis source and Next.js App Router integration.

[Version 0.5.0](../CHANGELOG.md#050) adds optional [execution and source tracing](operations/telemetry.md#execution-traces) through the host OpenTelemetry SDK.

[Version 0.4.0](../CHANGELOG.md#040) ships Vue 3 and Angular 22 bindings, MySQL 8.4 and unary gRPC sources, and scoped client providers for React and Vue. Configuration and verification are described in [execution adapters](domains/execution-adapters.md) and [protocol and clients](domains/protocol-and-clients.md).

| Feature                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Further source adapters      | The library includes PostgreSQL, HTTP, MySQL 8.4, unary gRPC and Redis adapters. Each adapter must declare its cancellation and capacity scope and keep capacity until positive proof of settlement ([resource-ownership.md](engineering/resource-ownership.md)); MySQL uses tenant-specific accounts and schemas for isolation ([execution adapters](domains/execution-adapters.md#mysql-84)). New client libraries are **Ask first** (dependencies). |
| Reference catalog image URLs | Appendix C.2 allows an HTTPS `imageUrl`; `productSchema` allows only `null` ([catalog.md](domains/catalog.md)).                                                                                                                                                                                                                                                                                                                                        |
| Specification alignment      | The `resource_limit` complete reason is allowed by the schema but never emitted; an oversized encoded patch fails the execution instead of closing the group as `RESPONSE_LIMIT` (deliberate, see [query-execution.md](domains/query-execution.md)). Either the specification or the code should say the same thing. **Ask first** if it changes the protocol.                                                                                         |

## 3. Tests and CI

| Gap                              | Notes                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PRO suites without CI            | Fleet takeover, lost acknowledgements and destructive cutoff need a stable control endpoint on hosted Linux. Proxy tests still need Nginx. Keep reference-host checks separate from [component CI](engineering/testing.md#continuous-integration). The lab's `test:e2e`, load and fault suites and soaks remain outside CI. |
| Accessibility audit              | Roles of the reference query panel are tested; labels, focus order and contrast are not, and the delivery lab has no role assertions. An axe audit would be a new dependency: **Ask first**.                                                                                                                                |
| Empty `tenant_id` in the fixture | `tenant_scope` does not forbid an empty `tenant_id` (G2-20). Fixing it changes the stands' fixture schema ([data-model.md](domains/data-model.md)).                                                                                                                                                                         |

## 4. Code structure

- Catalog's and Work Items' SQL modules import the `SqlVariant` type from another infrastructure module, not through a port ([domain map](domains/README.md)).
- Catalog lab layering: `CatalogQueryService` builds wire events and raises HTTP status numbers; `domain/registered-model.ts` holds SQL row shapes and `domain/lab-identities.ts` lab fixtures; `local-postgres-target.ts` hard-codes one qualification set name and cluster identifier ([catalog.md](domains/catalog.md)). Most of it goes away with the lab.
- `metrics-summary.ts`, `startup-diagnostic.ts` and `optional-policy.ts` in the reference runtime sit outside any layer folder ([reference-runtime.md](domains/reference-runtime.md)).
- `src/shared` holds single-user code, and `scripts/check-architecture.mjs` has no rule for `src/shared/infrastructure` ([shared-and-telemetry.md](domains/shared-and-telemetry.md)).
- The delivery lab builds one `querySelector` string from an entity ID ([ui.md](engineering/ui.md)).

## 5. Parked

- **PRO qualification.** Frozen candidates, review receipts, the 69-stage pipeline and the measured soaks resume only on the owner's word ([qualification](qualification/README.md)). The rc12 stand certificates expire around 12 December 2026, after which the stand needs a decision. The qualification scripts still contain hard-coded host paths (`scripts/qualification/m5-profile-seal.mjs`, `scripts/qualification/docker-host.mjs`, `ops/ci/runner-contract.json`, `tests/qualification/m5-reference-host.test.mjs`); touching them is **Ask first**.
