# Control-store reusable schema handoff

Date: 2026-10-27. Status: schema-lifetime refactor authored; runtime profiling and qualification remain parent-owned.

## Observed code and scope

`PostgresCoordinationStore` constructed stable Zod schemas inside request methods. In particular, every operation command rebuilt its result object schema, UUID parser and, for acquired/settle, nested receipt scope schema. Every settlement rebuilt its report schema, and every credential authentication rebuilt UUID and digest validators. Metrics rebuilt its five schema trees on every sample. These construction sites are a code fact; their contribution to the failed nominal-load campaign's CPU or latency is not yet measured.

The installed manifest pins Zod 4.6.7. The Zod skill's reusable-schema and dynamic-creation guidance was consulted; no scanner, download or network operation was performed.

Ownership covers only `src/execution/infrastructure/coordination/postgres-store.ts` and this handoff. No service, controller, public contract, test or qualification evidence file was changed.

## Change

The store now creates thirteen additional immutable reusable schema definitions at module scope:

- UUID and lowercase hexadecimal digest validators.
- Direct generation scope and nested receipt scope extractors.
- Settlement report and operation-batch result schemas.
- Budget configuration and generation-transition schemas.
- Metrics server registry, budget rows, authority, generation counts and operation counts.

All former method-local schema constructors in this file now reuse those instances. Existing module-scope contract schemas remain in place. Type-only `z.infer` uses are unchanged.

The refactor preserves exact validators, ranges, regexes, nullability, enum values, array bounds, `.parse()` versus `.safeParse()` behavior and unknown-key policies. Scope extraction intentionally remains a stripping `z.object`; its nested receipt remains strict. Converting scope extraction to strict unknown-key rejection would incorrectly reject valid command bodies containing identity/report fields and is not part of this change. Batch results, settlement reports and metric records retain strict unknown-key rejection.

There is no request-controlled cache key or retained parsed-data cache. Schemas capture no tenant, identity, credential, authority token or mutable per-request state. The tradeoff is one module-load construction instead of repeated method-call construction.

## Preserved execution semantics

No SQL text, parameter binding, transaction, row-lock dependency, READ COMMITTED snapshot boundary, epoch check, generation/allocation guard, operation counter, resource identity, committed outcome, replay/conflict behavior, rollback/uncertainty branch or source settlement rule was changed. Control still uses two connections and the same three durable begin/acquired/settle RPCs. Deadlines, budgets, admission, retries and fail-closed debt behavior are unchanged. Static SQL round-trip accounting remains 15 per PostgreSQL business operation; this change targets schema allocation/reuse rather than SQL I/O.

## Adjacent review and remaining work

`CoordinationService` already parses with imported module-scope command schemas and has no equivalent request-local Zod schema constructors in the reviewed dispatch/lookup path. `ControlServer.#handle()` still creates `z.uuid()` for the command-ID header on each request. Hoisting that exact header validator is a possible separate parent-owned change, with `.safeParse()` and its current error behavior preserved; this contributor did not edit it.

No claim is made that schema construction/JIT uniquely explains control CPU near one core, the observed 40–280 ms acknowledgements, or the nominal-load failure. The immutable failed campaign remains evidence. Parent profiling should compare allocation/CPU and command acknowledgement timings against the final source before attributing an improvement.

Contributor verification is limited to pinned file-scoped Prettier and zero-warning ESLint. No tests, typecheck command, build, native suite, Docker/DB/browser operation, source-hash sweep or network request was run. Parent execution must cover existing unit/contract/native atomicity and replay negatives, quality/build gates and the frozen workload, retaining the original thresholds and failed evidence. No production-ready or soak result is claimed.

Ownership returns to the parent at handoff.
