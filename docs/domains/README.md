# Domain map

This page is the entry point to `docs/domains`. It says which directories under `src/` are bounded contexts and which are technical modules, how they depend on each other and which conventions apply. The details are on separate pages; open one only when the change needs it. Read it before changing code in any context, then read the page of that context.

Terms are defined in the [glossary](glossary.md); use them in code, identifiers, tests and documents, and do not coin synonyms. Databases, roles and row-level security are in the [data model](data-model.md).

## Directories and their roles

A bounded context is a part of the code that owns its own model, vocabulary and invariants. Everything else below is a technical module that serves the contexts.

| Directory                                                                                                      | Role                                                                                                                                               | Page                                               |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `src/execution/domain`, `src/execution/application`                                                            | Bounded context **Query Execution**: the engine that runs registered queries and knows no consumer domain                                          | [query-execution.md](query-execution.md)           |
| `src/execution/infrastructure/{postgres,mysql,mongodb,http,grpc,redis,identity}`, `src/execution/presentation` | Adapters of Query Execution: PostgreSQL, MySQL, MongoDB, Redis, HTTP and gRPC sources, OIDC identity, the Node query server and the NDJSON encoder | [execution-adapters.md](execution-adapters.md)     |
| The coordination files of `src/execution` (listed below the table)                                             | Sub-context **Coordination** inside Query Execution: the control plane that records which runtime owns which physical capacity                     | [coordination.md](coordination.md)                 |
| `src/catalog`                                                                                                  | Bounded context **Catalog**: a reference consumer domain, the query `products.list.v1`                                                             | [catalog.md](catalog.md)                           |
| `src/work-items`                                                                                               | Bounded context **Work Items**: a second, independent reference consumer domain, the query `work-items.list.v1`                                    | [work-items.md](work-items.md)                     |
| `src/provider`                                                                                                 | Reusable HTTPS provider, settlement ledger and handler contract                                                                                    |
| `src/reference-provider`                                                                                       | Bounded context **Delivery Provider**: a reference implementation of an external supplier, with its own composition root                           | [delivery-provider.md](delivery-provider.md)       |
| `src/protocol`                                                                                                 | Published language: wire protocol v1, shared by the server and every client                                                                        | [protocol-and-clients.md](protocol-and-clients.md) |
| `src/browser`, `src/react`, `src/vue`, `src/angular`                                                           | Client SDK: the browser store, its transports and the framework bindings                                                                           | [protocol-and-clients.md](protocol-and-clients.md) |
| `src/exports`                                                                                                  | Package entry points that only re-export, one per public package subpath (see [the package surface](package-surface.md))                           | [protocol-and-clients.md](protocol-and-clients.md) |
| `src/shared`                                                                                                   | Shared kernel: bounded JSON, the cursor port and infrastructure helpers used by several contexts                                                   | [shared-and-telemetry.md](shared-and-telemetry.md) |
| `src/telemetry`                                                                                                | Supporting module: the bounded adapter of the `Telemetry` port of Query Execution                                                                  | [shared-and-telemetry.md](shared-and-telemetry.md) |
| `src/reference`                                                                                                | Reference deployment: the worker composition root and the reference browser workspace                                                              | [reference-runtime.md](reference-runtime.md)       |
| `src/reference-control`                                                                                        | Reference deployment: the control-plane composition root                                                                                           | [reference-runtime.md](reference-runtime.md)       |
| `tests/delivery`, `tests/postgres`, `tests/fleet`                                                              | Integration fixtures on the registered engine                                                                                                      | [Delivery comparison](delivery-comparison.md)      |

The coordination files are `application/coordination-service.ts`, `application/distributed-ports.ts`, `application/control-admission.ts`, `application/control-dispatch-budget.ts`, `application/authority-error.ts`, `domain/control-contracts.ts`, `domain/physical-budget.ts`, everything under `infrastructure/coordination/`, `infrastructure/http/control-budget.ts` (the task budget header), and `presentation/node/control-server.ts` with its two diagnostic schemas `control-admission-diagnostic.ts` and `control-response-milestones.ts`.

Inside a context the layers are `domain/` (pure rules and schemas), `application/` (use cases and ports), `infrastructure/` (concrete I/O) and `presentation/` (HTTP and UI). A composition root is a file that only wires adapters together: `src/reference/runtime.ts` (worker), `src/reference-control/runtime.ts` (control) and `src/reference-provider/runtime.ts` (provider). Each has a `main.ts` process entry that calls `runConfiguredRuntime` in `src/shared/infrastructure/runtime-process.ts`.

## Context map

An arrow points from the dependent side to the side it depends on.

```text
 Client SDK                         Published language
 src/browser, src/react  ---------> src/protocol <--------------------+
                                        |                             |
                                        | uses engine types           | produces and
                                        v                             | self-validates
 Consumer domains               +--------------------------------------+---+
 src/catalog     --conforms-->  |  Query Execution  (src/execution)        |
 src/work-items  --conforms-->  |  registry, admission, execution owner,   |
     |                          |  publication, source adapters, servers   |
     | anti-corruption layer    |  +------------------------------------+  |
     | (delivery codec)         |  | Coordination sub-context           |  |
     v                          |  | authority, generations, operation  |  |
 Delivery Provider              |  | intents, fencing, settlement       |  |
 src/reference-provider  <-HTTP-|  +------------------------------------+  |
     |                          +---------------------+--------------------+
     |                                                |
     +------------- one control database -------------+
                    (schema pqe_control)

 Supporting    src/shared (shared kernel), src/telemetry (Telemetry port adapter)
 Composition   src/reference, src/reference-control, src/reference-provider/runtime.ts,
               src/exports
    Test support    tests/delivery, tests/postgres, tests/fleet
```

## Relationships

Each dependency between contexts, its kind and the code that shows it are in [relationships](relationships.md). The engine never imports a consumer domain, and Catalog and Work Items never import each other.

## Layering rules

### Enforced by tooling

`npm run check:architecture` keeps domain code pure, application code on ports and the engine free of consumer domains. The package build refuses undeclared or unrelated imports. Every rule and its exact reach are in [layering checks](layering.md).

### Conventions

No tool checks these. A review does.

- Catalog and Work Items never import each other.
- A consumer domain reaches the engine through its application API. The type-only import of `SqlVariant` from the PostgreSQL adapter is the one accepted exception.
- Domain and application code use only `zod` as a third-party package. The script bans Node builtins and React, not other packages.
- Directories without a `domain/` or `application/` segment get no layer rule from the script: `src/protocol`, `src/browser`, `src/react`, `src/vue`, `src/telemetry`, `src/shared/infrastructure`, the composition roots, and the infrastructure and presentation layers of `src/execution`. Keep protocol and client code free of Node, database and adapter imports; the last two [layering checks](layering.md) catch part of this.
- Framing and HTTP status belong to adapters. Application code throws a `QueryRejection` that carries only a code; `publicProblem` in `src/execution/presentation/node/problem.ts` chooses the status. Domain events and DTOs are not socket writes.
- Introduce an aggregate or value object only where it protects a real invariant.
- A provider's wire names never enter the Catalog model. Translation happens in `catalogDeliveryCodec`.
- A composition root wires and validates configuration. It holds no business rule.
- The project stays a small modular monolith: no command or event buses, event sourcing, generic repositories, microservices or dependency-injection framework without a demonstrated need.

## Delivery comparison

The [loopback test application](delivery-comparison.md) registers a fixed-page catalog query on the main engine. It reuses the v1 HTTP handler, transports, protocol schemas and reducer. Its browser assets, simulator, local PostgreSQL reader, single-host fleet journal and resource probes stay under `tests/`.

## One request, end to end

The twelve steps of a progressive query from the HTTP request to the browser store, with the module that owns each, are in [the request path](request-path.md).

<a id="public-package-surface"></a>

## Public package surface

The entry points, exported names, ownership rules and dependencies of the 16 `@pqe-pro` packages are in [the package surface](package-surface.md). Read it before you change `src/exports` or a package manifest.

## Known tensions

These are facts of the current code, not rules. Do not copy them, and do not remove them as a side effect of other work.

1. `src/execution` and `src/protocol` import each other at directory level. The tooling allows it, because the application rule does not forbid `/protocol/`.
2. `src/shared` is not a leaf: `infrastructure/signed-cursor.ts` imports `src/execution/domain/query-model.ts`, and `infrastructure/component-metrics.ts` imports `src/telemetry/metrics.ts`, which belongs to a module that itself depends on the engine.
3. Infrastructure imports infrastructure across contexts: the `SqlVariant` type in both consumer domains, and `FencedPostgresPool` in the store of the Delivery Provider. The provider's composition root also takes `commandHash` and `PublicRuntimeReceiptVerifier` from the coordination adapters.
4. The reference compositions (`createReferenceRuntime`, `createControlRuntime`, `createProviderRuntime`) and the provider classes import package modules from source, not through the `@pqe-pro` packages, so the build of the reference images does not exercise the package boundaries.
5. The `pqe.tenant_id` setting is a contract between the generic PostgreSQL adapter and consumer schemas that no type expresses.

## Known divergences

Where the specification `docs/Progressive-Query-Engine-Production-Design.md` and the code disagree, this page describes the code.

- Section 28 says Execution and Catalog communicate through application ports. The `SqlVariant` type import in Catalog's and Work Items' SQL modules is an infrastructure-to-infrastructure dependency.
