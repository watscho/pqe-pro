# Progressive Query Engine for TypeScript

## Production Design and Technical Specification · v1.8

| Attribute          | Value                                                                        |
| ------------------ | ---------------------------------------------------------------------------- |
| Created            | 25 October 2026                                                              |
| Revised            | 27 October 2026 · v1.8                                                       |
| ID                 | PQE-DESIGN-001                                                               |
| Status             | Production-target design; release gates remain mandatory                     |
| Reference scenario | 18 catalog products, required cards and independent enrichments              |
| Target stack       | TypeScript, Node.js 24.x LTS, PostgreSQL 17/18, HTTP, browser SDK            |
| Main transport     | One HTTP POST with an NDJSON response                                        |
| Execution model    | One required page, then independent batch groups                             |
| Architecture       | Domain-driven modular monolith; explicit ports and adapters                  |
| Language           | English for specifications and technical documentation                       |
| Audience           | Backend/frontend, platform/SRE, QA and security reviewers                    |
| Supersedes         | Design v1.6/v1.5/v1.4/v1.3/v1.2/v1.1/v1.0 and the earlier v0.1 RFC contracts |

**Production meaning:** this specifies required behavior, failures, resource bounds, operations, and release criteria. It does not assert an implemented engine, a passed load matrix, or an achieved SLA. Configuration values are starting test profiles unless explicitly qualified. See implementation-status.md for actual executed scope.

**Normative terms:** MUST/MUST NOT are mandatory project requirements; SHOULD permits a documented ADR deviation; MAY denotes an allowed extension. They are not claims about an external standard.

**Revision history:** v1.1 added typed authorization output, separate preparation admission, explicit HTTP capacity/cancellation scope, and the two-request comparison. v1.2 made the specification English and required DDD boundaries. v1.3 recorded direct local PostgreSQL qualification (§14.9). v1.4 added debt recovery and local fault evidence (§14.10, §25.7). v1.5 defines the isolated mixed-load local soak and predeclared memory/cleanup gates (§25.8). Wire protocolVersion=1 and the reference event schemas remain unchanged. Server authorize/TaskContext generic contracts require adaptation from v1.0. Local implementation evidence does not close production gates.

### Contents

- [1. Decision summary](#section-1)
- [2. Problem, goals, and applicability](#section-2)
- [3. Assumptions and supported environment](#section-3)
- [4. Domain data and mandatory invariants](#section-4)
- [5. Architecture and domain boundaries](#section-5)
- [6. Public HTTP API](#section-6)
- [7. Registry, schemas, and TypeScript API](#section-7)
- [8. Execution lifecycle and state machines](#section-8)
- [9. Time, deadlines, and waiting budgets](#section-9)
- [10. Scheduling, admission, and load control](#section-10)
- [11. Wire protocol v1](#section-11)
- [12. Resource limits, memory, and backpressure](#section-12)
- [13. Errors, HTTP mapping, and degradation](#section-13)
- [14. PostgreSQL adapter](#section-14)
- [15. HTTP batch adapter](#section-15)
- [16. Cancellation, cleanup, and graceful shutdown](#section-16)
- [17. Browser SDK, reducer, and React integration](#section-17)
- [18. Pagination and consistency](#section-18)
- [19. Caching, freshness, and invalidation](#section-19)
- [20. Security and multi-tenancy](#section-20)
- [21. Deployment and network path](#section-21)
- [22. Observability](#section-22)
- [23. SLIs, provisional SLOs, and benefit criteria](#section-23)
- [24. Capacity model and performance experiment](#section-24)
- [25. Test strategy](#section-25)
- [26. Operational runbooks](#section-26)
- [27. Versioning, rollout, and rollback](#section-27)
- [28. Repository and build requirements](#section-28)
- [29. Implementation plan and acceptance](#section-29)
- [30. ADRs and alternatives](#section-30)
- [31. Risks and deployment decisions](#section-31)
- [32. Production release checklist](#section-32)
- [Appendix A. Reference TypeScript contracts, wire v1](#appendix-a)
- [Appendix B. Bounded NDJSON framing parser](#appendix-b)
- [Appendix C. Input schema and domain bounds](#appendix-c)
- [Appendix D. Reproducible checks of code appendices](#appendix-d)
- [Appendix E. Primary technical sources](#appendix-e)

---

<a id="section-1"></a>

## 1. Decision summary

PQE executes registered read-only queries. It publishes a complete useful root page, then independent batch enrichments within the same HTTP response.

```text
Browser ── POST query ──► HTTP boundary ──► PQE
                                             │
                                             ├─ root: 18 product cards
Browser ◄──── initial ────────────────────────┤
                                             ├─ reviews: batch by ID ───┐
                                             └─ delivery: batch by ID ──┤
Browser ◄──── patch: reviews ───────────────────────────────────────────┤
Browser ◄──── patch: delivery ──────────────────────────────────────────┤
Browser ◄──── complete ─────────────────────────────────────────────────┘
```

Group boundaries follow independence, measured cost, and UI importance. Do not split a cheap SELECT into one query per field. Name, price, and currency belong together when they are cheap and required.

| Concern            | v1 decision                                                                           |
| ------------------ | ------------------------------------------------------------------------------------- |
| Query language     | Trusted server TypeScript registry; no client DSL                                     |
| Authorization      | Validated immutable server-only context passed to loaders                             |
| Preparation        | Separate bounded admission before parsing/external auth I/O, then execution admission |
| Initial            | Entire validated required page; never a time-based subset                             |
| Optional data      | One atomic patch per group                                                            |
| Execution plan     | Root followed by independent groups; no arbitrary DAG                                 |
| Sorting/pagination | Determined entirely by root before publication                                        |
| Transport          | One POST and NDJSON response; no replay/resume                                        |
| Deadlines          | Absolute monotonic execution and task deadlines                                       |
| Business calls     | One per root/group; separately declared preparation calls                             |
| Failure            | Root fails the operation; optional failure preserves the page                         |
| Cancellation       | Logical completion is distinct from physical resource settlement                      |
| HTTP capacity      | Explicit local_io or local_and_remote scope; fetch abort is not remote settlement     |
| Memory             | Bounded inputs, rows, DTOs, encoded events, queues, and concurrent executions         |
| Caching            | Request-local memoization only; shared caching disabled                               |
| Retries            | Disabled in engine, SDK, and this endpoint's proxy                                    |
| Release            | Functional, resource, isolation, browser/proxy, load, and cost gates                  |

The expected benefit is earlier useful data. Faster SQL, shorter full completion, and lower cost are hypotheses requiring measurement.

<a id="section-2"></a>

## 2. Problem, goals, and applicability

A monolithic endpoint withholds an already usable page while waiting for the slowest optional source. Without queue/network overhead, the structural latency model is:

```text
Aggregated full response:   Troot + max(Tgroup1, ..., TgroupN)
PQE initial:               Troot
PQE full response:          Troot + max(Tgroup1, ..., TgroupN)
```

This is an explanation, not a millisecond prediction. Scheduling, contention, serialization, network, and rendering add costs.

| Goal | Requirement                                                                  |
| ---- | ---------------------------------------------------------------------------- |
| G-01 | Show useful cards without waiting for independent optional sources           |
| G-02 | Preserve membership, ordering, identity, and authorization                   |
| G-03 | Bound resource use under slow sources, slow clients, and cancellation bursts |
| G-04 | Expose partial failures; never turn unknown data into a business fact        |
| G-05 | Supply validated protocol and typed server/client contracts                  |
| G-06 | Support safe disablement and rollback without domain data migration          |
| G-07 | Measure first useful page separately from completion and source cost         |

PQE is not an ORM, SQL optimizer, transaction coordinator, background queue, subscription, ETL system, or exactly-once delivery mechanism. No work continues as a new business job after HTTP completion.

v1 excludes row-level SQL streaming, inter-group dependencies, arbitrary client projections, cross-request batching, shared/distributed caches, live updates, business retries, hedging, SSE/WebSocket transports, and resumable streams. The sole opt-in control metadata exception is defined in section 10.5; it never repeats business work.

Use it only when root is already efficient, optional work is independently slow, the base page is useful, the UI supports partial states, and comparative cost/load gates pass. If root dominates, investigate SQL, indexes, projection size, statistics, and contention. If images dominate, optimize images/CDN. Fields requiring one consistent snapshot stay in root.

<a id="section-3"></a>

## 3. Assumptions and supported environment

This document specifies a library. It does not certify an implemented runtime. The reference deployment is a long-lived Node service behind a reverse proxy. Serverless/edge environments require their own duration, streaming, cancellation, memory, and cleanup qualification.

| Component  | Policy                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------- |
| Node.js    | 24.x LTS; pin an exact patch and image digest for release                                         |
| TypeScript | Pinned compiler; strict ESM and additional strict flags                                           |
| PostgreSQL | Production target matrix: 17 and 18; direct local 17.6 slice qualified in §14.9, full matrix open |
| Driver     | Local pg 8.23.1 pinned; upgrades require cancellation/pool requalification                        |
| Browser    | Fetch body streams, AbortController, TextDecoder, iterable adapter                                |
| React      | Optional separate adapter, never a core dependency                                                |
| Validation | One runtime-schema implementation behind Schema<T>                                                |
| Telemetry  | OpenTelemetry-compatible tracing and Prometheus-compatible metrics                                |

Node 24 is an LTS family. [S01] This is a compatibility choice, not a claim to use the newest major. Lockfiles are mandatory. Runtime, driver, schema library, or framework major upgrades require regression checks. Revalidate exact versions before release.

The one-CPU PRO reference containers of all three roles (worker, control and provider) use the pinned Node image with `--single-threaded` to keep V8 background scheduling within their CPU profiles. Each role's image entrypoint and qualification composition share one fixed launch policy (`scripts/qualification/runtime-node-policy.mjs`). CPU, memory, heap, queue and deadline bounds remain unchanged. This reference policy requires qualification with the exact Node binary; it does not change the host application's V8 settings through the engine API. See the [controller CPU repair evidence](evidence/pro/2026-11-01T01-53-04.055Z-performance-pg17-comparison/intent-diagnostics/control-cpu-module-closure.md) for the executed scope and remaining release gates.

The [local delivery comparison](domains/delivery-comparison.md) runs registered queries through the v1 handler with a fixed identity and an HTTP simulator. The PostgreSQL suites use a separate project-owned cluster with synthetic catalog data and explicit local debt recovery. The [native evidence](evidence/postgres/qualification.md) and [load and fault report](evidence/resilience/report.md) describe earlier runs.

<a id="section-4"></a>

## 4. Domain data and mandatory invariants

### 4.1. Root and optional groups

The reference operation is products.list.v1.

| Node     | Data                                            | Inputs                                   | Output            |
| -------- | ----------------------------------------------- | ---------------------------------------- | ----------------- |
| Root     | ID, name, price, currency, main image, pageInfo | Input and trusted scope                  | One page          |
| reviews  | Rating and review count                         | Page IDs                                 | One result per ID |
| delivery | Estimated fee and days                          | Page IDs and authorized delivery context | One result per ID |

Price/currency are one required unit; delivery carries its own currency. No reviews means rating=null and reviewCount=0 only where the domain guarantees that meaning. Cheap co-located review data belongs in root. Sort/filter dependencies MUST be computed before LIMIT, not hidden in enrichment.

### 4.2. Correctness invariants

| ID     | Invariant                                                                                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| INV-01 | No successful response body before full root validation                                                                                                               |
| INV-02 | Exactly one initial, always first                                                                                                                                     |
| INV-03 | Page membership/order are immutable after initial                                                                                                                     |
| INV-04 | A patch cannot add products, modify root, or perform arbitrary merging                                                                                                |
| INV-05 | Unique IDs within a page; string IDs on wire                                                                                                                          |
| INV-06 | At most one patch per requested group                                                                                                                                 |
| INV-07 | Patch IDs equal initial IDs exactly, without duplicates/omissions                                                                                                     |
| INV-08 | Validate the entire loader result before publication                                                                                                                  |
| INV-09 | Every requested (entityId, group) cell reaches one terminal state                                                                                                     |
| INV-10 | Reject task results after the logical deadline, including successful promises                                                                                         |
| INV-11 | Never mix tenant/auth/price scopes; pass only this execution's validated authorized context                                                                           |
| INV-12 | Hold capacity until settlement in the declared capacityScope; local_and_remote uncertainty retains debt, while local_io explicitly excludes remote guarantees (§15.1) |
| INV-13 | Produce one complete when the channel permits; network delivery is not guaranteed                                                                                     |
| INV-14 | EOF without valid complete is interruption                                                                                                                            |
| INV-15 | Optional failure never becomes zero, false, free delivery, or fictitious absence                                                                                      |
| INV-16 | No silent repair after validation failure beyond documented input normalization                                                                                       |

### 4.3. Values

Money is an exact nonnegative decimal integer string in minor units plus currency. Never use floating-point number arithmetic for money. Wire values cannot contain bigint, undefined, non-finite numbers, classes, functions, cycles, Map, or Set.

Business observation time uses a validated RFC 3339/ISO 8601 timestamp with timezone. It is not a monotonic deadline. observedAt is the actual source observation time; never replace stale-source time with the current clock.

<a id="section-5"></a>

## 5. Architecture and domain boundaries

```text
                         ┌─────────────────────────────┐
HTTP request ───────────► │ Boundary                    │
                         │ body cap / auth / input     │
                         └──────────────┬──────────────┘
                                        │
                         ┌──────────────▼──────────────┐
                         │ Registry + deterministic    │
                         │ planner + frozen policy     │
                         └──────────────┬──────────────┘
                                        │
                         ┌──────────────▼──────────────┐
                         │ Admission + scheduler       │
                         │ deadlines / leases / state  │
                         └──────┬───────────────┬──────┘
                                │               │
                         ┌──────▼─────┐  ┌──────▼──────┐
                         │ PostgreSQL │  │ HTTP batch  │
                         │ adapter    │  │ adapter     │
                         └──────┬─────┘  └──────┬──────┘
                                └───────┬───────┘
                         ┌──────────────▼──────────────┐
                         │ Result validation + bounded │
                         │ event channel               │
                         └──────────────┬──────────────┘
                                        │
HTTP response ◄───────── │ NDJSON writer / backpressure│
                                        │
Browser: byte parser → protocol validator → reducer → UI store
```

### 5.1. Bounded contexts and dependency direction

Use a small modular monolith with explicit ports and adapters. Catalog owns product visibility, price/currency rules, delivery context authorization, and business availability. Work Items owns board membership, work-item pages and their four optional groups. The reference Delivery Provider (`src/reference-provider`) owns durable delivery operations and their receipts; the reference roots (`src/reference` for the worker, `src/reference-control` for control) compose the contexts with their adapters. Query Execution owns preparation/execution admission, lifecycle, deadlines, publication invariants, source leases, and cleanup. The protocol maps validated application results into public DTOs; Node and browser adapters own HTTP/framing/rendering.

Domain rules live in domain/, orchestration and ports in application/, concrete I/O in infrastructure/, and HTTP/UI integration in presentation adapters. Dependencies point inward. Domain code does not import Node, HTTP, Nginx, React, a database pool, or browser APIs. Pure model validation is allowed. Composition roots wire concrete adapters. Do not add generic repositories, CQRS/event buses, event sourcing, microservices, or a DI framework without a demonstrated need.

### 5.2. Ownership

| Component       | Responsibility                                                   |
| --------------- | ---------------------------------------------------------------- |
| Boundary        | HTTP, identity, input limits, negotiation, preparation gate      |
| Registry        | Allowlisted operations/schemas/versions; immutable after startup |
| Planner         | Eligibility, fixed plan, source/policy/resource binding          |
| Scheduler       | Bounded queues, priorities, absolute deadlines, capacity         |
| Loader          | Domain mapping and batch semantics; no hidden fan-out            |
| Source adapter  | Actual I/O, timeout, cancellation, cleanup                       |
| Event builder   | Validated wire DTOs, contiguous seq, encoded byte limits         |
| Transport       | Single socket writer, backpressure, disconnect handling          |
| Client protocol | Version/order/ID/summary validation before mutation              |
| UI              | Explicit partial states and generation-safe updates              |

Core imports no React, Express, Next.js, ORM, or global pool. Loaders are trusted server code, not sandboxed plugins. Enforce adapter boundaries and call budgets with review, imports, and tests. An application/domain event is not a socket write.

<a id="section-6"></a>

## 6. Public HTTP API

### 6.1. Request

```http
POST /v1/query/ndjson
Content-Type: application/json
Accept: application/x-ndjson
```

The shipped `QueryServer` serves three POST routes: `/v1/query/ndjson` (progressive stream), `/v1/query/json` (aggregated, §6.4) and `/v1/enrichment` (the independently authorized second request of control D, §24.3). The local comparison uses the same handler for all three routes. `createPqe` serves the same routes inside a Node server that the host already has; it leaves every other request to that host and MUST receive the body unread. `Pqe.fetch` serves them for a Web `Request` with the same limits. There a chunk counts as delivered when the host asks for the next one, and a response that the host does not read within the write limit MUST be interrupted.

```json
{
  "protocolVersion": 1,
  "query": "products.list.v1",
  "input": {
    "categoryId": "chairs",
    "pageSize": 18,
    "sort": "newest",
    "deliveryContextId": "address-context-7"
  },
  "defer": ["reviews", "delivery"]
}
```

defer selects optional groups. Omission normalizes to []; [] runs root only. Duplicate groups are 400 INVALID_REQUEST, never silently deduplicated. Array order does not determine completion order. The server also chooses the start order (§9.3); array order only decides between groups that the server ranks equal.

Clients cannot supply source URLs, SQL/projection columns, timeouts, priorities, tenant/principal IDs, cache scope, or retry counts. Server registry and trusted middleware own these decisions.

Resolve deliveryContextId before root and check user/tenant ownership and permission. Reject delivery without required context before streaming. This I/O passes preparation admission, source limits, and ingress budget.

Authorizer returns a server-only ProductsAuthorization snapshot with deliveryContext, or null when delivery is not requested. Engine validates authorizationOutput, cross-field/scope bindings, and size, then freezes a private snapshot. Root/groups receive context.authorized. Do not resolve the raw ID again instead of using that snapshot. Never put the snapshot/provider token into initial, patches, cursor, or debug/log output.

### 6.2. Input limits

Decoded body ≤16 KiB; JSON depth ≤8; pageSize 1..50, default 18; ≤4 groups; cursor ≤2 KiB ASCII; query ID ≤64 ASCII characters; group name ≤32. Request compression is unsupported (415). Reject unknown input keys, duplicate JSON keys, invalid control characters, and invalid domain IDs. JSON.parse alone cannot detect duplicate keys. Exact-match query/group names; no case folding. Measure string limits in UTF-8 bytes.

### 6.3. Successful headers

```http
HTTP/1.1 200 OK
Content-Type: application/x-ndjson; charset=utf-8
Cache-Control: private, no-store, no-transform
X-Content-Type-Options: nosniff
X-Accel-Buffering: no
X-PQE-Protocol-Version: 1
x-pqe-request-id: server-generated-id
```

The aggregated JSON route (§6.4) and the enrichment route send `Content-Type: application/json; charset=utf-8` with the same Cache-Control, X-PQE-Protocol-Version and x-pqe-request-id headers. Every response, problems and health included, carries x-pqe-request-id and the Cache-Control above; X-PQE-Protocol-Version marks only successful query responses. The request identifier header is `x-pqe-request-id`, not `X-Request-Id`, because the shipped SDK and reference UI read that name.

X-Accel-Buffering is an Nginx hint, not universal proof. Do not set Transfer-Encoding, Connection, or Content-Length manually for streams. Send headers with the first validated event. Node defines header/write behavior. [S02]

Unsupported Accept →406; media type/encoding →415; protocol version →400 UNSUPPORTED_PROTOCOL. Do not use 206 for application-level progressive results.

### 6.4. Aggregated rollout control

POST /v1/query/json MAY execute the same plan/loaders/deadlines and return {initial, patches, complete} after logical completion. It is the same reading algorithm. Never start fallback after an accepted initial: transport selection occurs before fetch or on a new explicit reload. The two-request benchmark is a separate control (§24.3), not stream resume.

<a id="section-7"></a>

## 7. Registry, schemas, and TypeScript API

### 7.1. Definitions and authorization output

The implemented PRO API separates a public contract from a server-only registered query. `defineContract` owns `id`, input/base/group schemas and limits. `defineQuery` owns that contract, validated identity/authorization context schemas, authorization sources/call budget, loaders and policy. A contract MAY name a mode (`page`, `card`, `enrich`, `search`, `patient`): the mode sets rows, value sizes and policy, and the byte budgets are calculated so that the largest answer fits. The mode `search` also makes the browser store send an input only after it has rested; a run MAY replace that time. The mode `patient` keeps the root deadline and raises maxDurationMs to 20000 ms for a group that waits for a slow service. Sources for databases MUST NOT accept a call longer than 1500 ms; an own listener MUST keep a silent connection open for as long as its running query may take. Single limits and policy fields replace those of the mode and pass the same validation. Both sides read the mode from the shared contract, so the client never applies other limits than the server. Fields that follow from the contract and the policy MAY be left out of `defineQuery`; authorization never has a default. Validate the registry at startup, then freeze it. No reload mutates running executions. The private compiled package and its declarations are locally qualified artifacts; no external publication is implied.

```ts
const productsContract = defineContract({
  id: "products.list.v1",
  input: productsInputSchema,
  base: productBaseSchema,
  groups: {
    reviews: reviewValueSchema,
    delivery: deliveryValueSchema,
  },
  limits: catalogLimits,
});

const productsQuery = defineQuery({
  contract: productsContract,
  identityContext: catalogIdentityContextSchema,
  authorize: authorizeProductsRequest,
  authorizationOutput: productsAuthorizationSchema,
  authorizationSources: ["catalog-db"],
  authorizationMaxBusinessCalls: 1,
  pageSize: (input) => input.pageSize,
  root: {
    source: "catalog-db",
    timeoutMs: 700,
    maxBusinessCalls: 1,
    load: loadProductsPage,
  },
  groups: {
    reviews: {
      source: "catalog-db",
      timeoutMs: 250,
      maxBusinessCalls: 1,
      maxBatchSize: 50,
      load: loadReviewsBatch,
    },
    delivery: {
      source: "delivery-api",
      timeoutMs: 900,
      maxBusinessCalls: 1,
      maxBatchSize: 50,
      load: loadDeliveryBatch,
    },
  },
  policy: catalogPolicy,
});
```

authorize(...): Promise<A> returns a bounded plain-data server DTO. It contains no connections, functions, raw credentials, or mutable handles. Validate scope/input binding; snapshot/freeze at runtime, since TypeScript readonly is insufficient. For Catalog, context ID matches the request and delivery context exists iff delivery is requested. Loaders use the checked destination token/version. The snapshot lives only for this execution and its revocation model (§20).

All authorizer I/O uses registered adapters and the same supervised ownership/cleanup rules. Reference authorizationMaxBusinessCalls is 0 for local-only checks, otherwise 1 batch lookup; sources must be empty when the budget is 0. Count transaction control separately. Preparation calls do not spend root's budget but do count toward total cost.

### 7.2. Runtime validation

Schema<T>.parse(unknown): T is mandatory for input, authorized context, root DTO, every ready value, error/envelope, and client events. Validate duplicate source IDs before constructing Map. One schema source generates server/client types and documentation/JSON Schema. Contract/type-equality tests prevent drift with Appendix A declarations.

Only explicit defaults/normalization are allowed: pageSize=18, defer=[], and agreed domain normalization before cursor hashing. Never coerce string 18 into number 18, strip unknown fields silently, or convert null to empty text.

### 7.3. Registration checks

Reject duplicate query IDs, unknown sources, nonpositive/nonfinite durations, target>required>total deadline, source timeout ceiling violations, insufficient batch size, >4 groups, dangerous prototype path segments, missing schemas, mutable roots, a missing root unless the query is registered for enrichment only, root/group call budgets other than 1, and limits that cannot reserve a terminal event. With a mode, also reject a query whose groups of the largest page cannot run together as its policy says.

Validate rootReserve≤sourceCapacity, optional≤capacity-rootReserve, 1≤preparationCapacity≤sourceCapacity, 1≤tenantCapacity≤sourceCapacity, concurrency≤dedicated pool size, and total memory reservations≤safety budget. Preparation active cap is a positive integer; queue size is a finite nonnegative integer, with 0 meaning fail-fast. A nonzero queue requires a positive finite preparationAdmissionTimeoutMs. Validate authorization sources, 0/1 budget, output schema, and maxAuthorizedContextBytes. Strict HTTP remote scope requires verified settlement and positive finite maxDurationMs/guardMs (§15.1). Invalid configuration fails readiness/startup; never guess repairs.

### 7.4. Planner scope

The planner normalizes an allowed request, checks groups, binds sources, calculates budgets, and freezes a fixed plan. It does not infer optimal SQL, indexes, or field grouping. Group boundaries are developer decisions based on measurement.

### 7.5. Packages and implementation contract

The library builds ESM packages under the `@pqe-pro` scope, all built from one source tree at one version. Each package lists its entries in `exports`; there is no supported deep import. The `./internal/*` subpath that some packages declare exists only so that sibling packages can share modules and is not a supported interface. Declarations are generated from maintained sources; packed consumer positives/negatives and browser bundle isolation are release gates. The reference runtimes, the reference domains and test support are in no package.

| Package entry                                                   | Supported composition boundary                                                                                                                                                                                                                            |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pqe-pro/core`                                                 | `defineContract`, `defineQuery`, `QueryRegistry`, `GenericQueryEngine`, direct `executeSsr`, validated policies/limits and typed execution/source ports                                                                                                   |
| `@pqe-pro/core/protocol`                                        | `defineContract`, generic reducer and `summarize`, public snapshot/enrichment validation, serialization, bounded NDJSON parser and the public JSON structure bounds (`publicValueStructure`, `publicEnvelopeStructure`); no loaders or source credentials |
| `@pqe-pro/core/telemetry`                                       | Bounded terminal/source/phase records, strict phase schema, finite aggregate collector and host-owned resource renderer                                                                                                                                   |
| `@pqe-pro/node`                                                 | `createPqe` with a handler for an existing server and for Web requests, HTTPS `QueryServer`, bounded body/writer adapters, NDJSON encoder and monotonic clock                                                                                             |
| `@pqe-pro/oidc`                                                 | OIDC identity adapter behind the engine's identity port                                                                                                                                                                                                   |
| `@pqe-pro/source-postgres`                                      | Scoped, bounded `PostgresSource` and its fixed SQL variant/configuration contracts                                                                                                                                                                        |
| `@pqe-pro/source-http`                                          | Bounded HTTP source and its configuration contract                                                                                                                                                                                                        |
| `@pqe-pro/source-redis`                                         | Registered GET and HMGET lookups with tenant-specific access and local I/O settlement                                                                                                                                                                     |
| `@pqe-pro/coordination`                                         | Authority/store/client contracts, the control ledger DDL and the ordered owner installation steps, trusted runtime fencing/receipt verification, positive settlement probes and the physical budget compiler                                              |
| `@pqe-pro/provider-http`                                        | Runtime-owned handler, cooperative HTTPS lifecycle and provider ledger installation SQL                                                                                                                                                                   |
| `@pqe-pro/browser`                                              | `createQueryStore`, stable `QueryStore`, `defineContract`, `fetchTransport`, the transport interruption and rejection types, and client ownership contracts                                                                                               |
| `@pqe-pro/react`                                                | Subscription-only `useQueryStore` and owning `useOwnedQuery`, using `useSyncExternalStore`                                                                                                                                                                |
| `@pqe-pro/next`, `@pqe-pro/next/client`, `@pqe-pro/next/config` | Request-scoped Next.js server rendering and client hydration with explicit refresh, one shared instance per process, and the list of packages that stay outside of the bundle                                                                             |
| `@pqe-pro/vue`                                                  | Subscription-only `useQueryStore` and owning `useOwnedQuery`, with a read-only shallow ref and component lifecycles                                                                                                                                       |

`defineQuery` infers input, base entity, group-schema map, authorization output and host-context types. `authorize({input, groups, ids?}, context)` receives a `TaskContext<null, HostContext>`; its returned plain value becomes a separately validated immutable `TaskContext<Authorized, HostContext>.authorized`. The context contains stable trusted identity keys and separately validated host context. It never exposes a source client. `context.call(source, input, outputSchema)` checks the declared source, business-call token, monotonic deadline, bounded result and physical ownership. Batch validation checks arrays and duplicate IDs before any ID map.

Root loaders return a page of base entities. Group loaders return an array of `{id, result}` matching the root IDs exactly. `GroupArguments` is discriminated by `mode`: query mode also contains validated root `items`; independent enrichment mode contains only validated input and authorized IDs. A query must explicitly register `enrichment: true` to support D. Such a query MAY have no root; its stream and JSON routes then answer 404 `QUERY_NOT_FOUND`, like an unknown query. The second boundary executes identity and domain authorization again, including authorization of every supplied ID. Public group values and string IDs remain domain-defined; UUIDs, Catalog money and delivery fields are not engine requirements.

`GenericQueryEngine.execute({requestId, readRequest, readIdentity?, signal?, deliveryMode?})` acquires bounded preparation before invoking either owned reader or configured identity/authorization I/O. `readRequest(context)` returns the raw envelope. `readIdentity(context)` supplies host authentication evidence to the configured identity port, never a trusted client identity object. The default delivery mode is `stream`; aggregate B and direct SSR use `aggregate`. `enrich` is the explicit independently authorized D use case.

Every execution handle exposes encoded `events`, logical `finished`, physical `cleanupDone`, `cancel(reason)` and idempotent `transportClosed()`. An enrichment handle replaces `events` with `result` and retains the same ownership/deadline contract. A transport acknowledges closure only after its original writes/readers are closed. Iterator exhaustion, a logical timeout, a cancel acknowledgement and a closed cancellation socket are not substitutes for physical settlement. A missing closure acknowledgement retains bounded ownership/quarantine; late positive cleanup may release it. `executeSsr` consumes core directly, acknowledges its own in-memory transport and returns only a validated completed public snapshot after released cleanup.

The browser store owns explicit `run`, run cancellation and store `dispose`. Starting a new run replaces the generation and rejects stale callbacks. At most two transports are open; the latest input waits for a free one or for its own `delayMs` (section 17.4). `useQueryStore` only subscribes. `useOwnedQuery` retains ownership in its effect, tolerates StrictMode release/reacquisition and disposes on actual unmount. Create a new request-scoped store with the validated SSR snapshot for hydration; a completed snapshot performs no automatic fetch. Explicit refresh calls `run` and starts a new execution. No continuation/replay or shared request store is implied.

Reference worker configuration includes bounded engine/source settings and an optional-group startup policy. Trusted SIGUSR2 can disable future optional grants one way; required preparation/root and cleanup remain eligible. A signal is not a drain or settlement acknowledgement. Worker diagnostics use protected JSON/text metrics; control/provider metrics use separate protected HTTPS listeners and the existing bounded store pools. Event-loop p99 is a cumulative actual Node histogram since runtime startup, null until sampled, disabled on close; scrapes do not reset it. Protected PostgreSQL preparation diagnostics may include bounded process CPU microsecond checkpoints alongside wall observations. Their scope is all process threads, never per-query CPU; unavailable observations are explicit, snapshots are immutable, and diagnostics cannot change dispatch, deadlines, ownership or public responses. The acceptance matrix distinguishes implemented composition from executed native, fault, image, performance and soak proof. Protected worker diagnostics may also expose a strict immutable snapshot of at most 32 completed authority-intent timings, bounded to 32 KiB, covering local queue, RPC, committed-outcome lookup and total monotonic duration. Records contain only bounded request/operation correlation, command kind, outcome and explicit unavailable timing; omission accounting is bounded. They retain no authorized context, source credential, body, SQL, promise or ownership grant. In-flight intents need not appear in a completed-record snapshot. Diagnostics do not alter original outcomes, deadlines, admission, cancellation or resource ownership; private identifiers never become metric labels or public query payloads.

<a id="section-8"></a>

## 8. Execution lifecycle and state machines

### 8.1. Execution

```text
PREPARATION_ADMISSION
   ├─ saturated ────────────────────► PREINITIAL_FAILED
   └─ accepted
           │
           ▼
PREPARING
   ├─ invalid/auth denied ───────────► PREINITIAL_FAILED
   └─ validated/authorized ──────────► ADMISSION_QUEUED
                                         ├─ overload ─► PREINITIAL_FAILED
                                         └────────────► ROOT_QUEUED
                                                            │
                                                         ROOT_RUNNING
                                                            ├─ failure ─► PREINITIAL_FAILED
                                                            └───────────► INITIAL_READY
                                                                               │
                                                                         STREAMING
                                                                               │
                                                                  TERMINALIZING
                                                                    ├─ full
                                                                    ├─ partial
                                                                    ├─ failed
                                                                    └─ cancelled
                                                                               │
                                                                  LOGICALLY_FINISHED
                                                                               │
                                                                 CLEANUP / QUARANTINE
                                                                               │
                                                                         DISPOSED
```

PREINITIAL_FAILED also requires cleanup if preparation/root I/O started. LOGICALLY_FINISHED is not source shutdown. DISPOSED confirms local ownership release; remote uncertainty is debt for local_and_remote or an explicitly unknown HTTP local_io outcome (§15.1).

### 8.2. Task

```text
PLANNED → QUEUED → RUNNING → VALIDATING → SUCCEEDED
             │        │          └─────► FAILED
             │        ├────────────────► TIMED_OUT
             │        └────────────────► CANCELLED
             └─────────────────────────► SKIPPED / TIMED_OUT
```

Logical state does not release a physical lease. The state names in §8.1 and §8.2, and the resource states not_acquired, acquiring, owned, draining, released and quarantined, are descriptive; the code need not name them. The required property is that one synchronous, first-wins transition owns each terminal outcome (in the reference, the abort of the execution controller). Resolve/reject/timer/disconnect/shutdown callbacks all go through it, with no await between testing and setting terminal state.

Durable intent admission (`begin`) uses the original task deadline. Registering the identity of an already acquired resource (`acquired`) is ownership bookkeeping; it grants no new connection, business-call token or capacity. The reference authority client gives that one registration a separate bounded 500 ms acknowledgement interval, matching its existing settlement acknowledgement bound. Logical timeout and cancellation remain effective while bookkeeping continues. Recheck the original task deadline and signal after acknowledgement and before any business SQL. Keep the original mutation and any bounded committed-outcome lookup observed; an unconfirmed acknowledgement retains ownership and closes readiness. This rule alone does not permit mutation replay. Only the definite non-dispatch exception in section 10.5 can dispatch the same metadata command once more; no new business attempt, extended result acceptance or release of historical unidentified debt is permitted. Physical cleanup cutoffs and bounded quarantine remain in force.

After an adapter's original result and physical cleanup settle, remove its cancellation callback without disposing the logical task boundary while durable settlement acknowledgement remains pending. The existing deadline and parent abort must still terminate the logical wait; retain its reservation, admission lease and physical observation until acknowledged settlement or debt. Dispose the boundary on both physical-completion outcomes. A delayed timer cannot extend the effective monotonic source deadline. Successful source calls continue to require validated cleanup and durable acknowledgement; this rule introduces no early-success contract.

The reference delivery HTTP source is optional-only: both registered required roots and authorization use PostgreSQL. Its six-unit physical capacity therefore uses root reserve 0; PostgreSQL retains root reserve 2. This changes usable optional allocation within the same source cap, not physical capacity, remote settlement bounds or fleet budgets. A future reference root/authorization consumer of delivery must reconsider the reservation policy before qualification.

Private authenticated control RPCs carry the canonical nonnegative integer `x-pqe-task-budget-ms` remaining budget at actual client dispatch. This is a relative urgency hint, not a wall-clock deadline, allocation grant or authorization. The receiver retains its existing queue/server ceilings and the client retains its original monotonic deadline. Private control client and operation queues prioritize acknowledgements of existing physical ownership and committed-outcome lookup over new source intents, retaining the existing bookkeeping reservation. Within each priority class, choose eligible tenants round robin and order each tenant by its hard admission expiry. The server uses the earlier of its unchanged queue/server ceilings and the received task budget; a looser remote budget cannot rank a locally earlier expiry as later. The client retains its original task or bounded bookkeeping deadline. An earlier new-intent deadline does not bypass eligible ownership bookkeeping, and expiry still forbids a grant. Default query root-priority scheduling is unchanged. Reject noncanonical, duplicate or unsafe-integer metadata after complete bounded body consumption, before any control mutation. Recheck monotonic expiry after dequeue and immediately before dispatch even when timer callbacks are delayed. Expired tasks receive no new grant or mutation. Legacy no-header clients retain the same bounded server behavior.

The Node adapter generates new request and private control command identifiers as [RFC 9562 UUIDv7](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7) values to keep new durable index writes time-local. The 48-bit millisecond timestamp and 74 CSPRNG-derived random bits are opaque identifier data, never authentication, business ordering, event sequence or deadline input. Strict global monotonicity is not promised across clock changes or hosts. Existing UUIDv4 values, wire field shapes, business-domain IDs, generation identities and stored ledger rows remain valid and unchanged. Generate each command ID once and retain that exact key for committed-outcome lookup and any explicitly enabled definite non-dispatch metadata redispatch under section 10.5. Business replay remains prohibited.

For a qualified `local_and_remote` HTTP source, `begin` may already have durably stored its complete provider/generation/deterministic-operation identity. The reference authority client validates that immutable locator against the admitted generation, a private snapshot of its allocated provider identities, and the current operation ID. A matching `acquired` callback then confirms the existing binding locally; it does not issue a second mutation. Validate the complete begin receipt before recording ownership. Any identity or receipt mismatch retains ownership and fails readiness closed. The conservatively `acquiring` operation remains charged until the existing positively acknowledged settlement; neither a known locator nor the local confirmation proves remote settlement. `local_io`, identity-free and registered PostgreSQL borrowing paths preserve their existing contracts. Pending plus acknowledged client operations share the fixed 32-slot bound, duplicate IDs cannot overwrite ownership, and close refuses either pending or uncertain work.

Capture a validated immutable resource identity before awaiting its acquisition acknowledgement. A refused or lost acknowledgement does not erase an identity already known locally. A successfully parsed settlement report may carry that known identity through the existing `settle` call, including when its state remains `debt`; knowledge of identity does not prove physical settlement. PostgreSQL reports retain the same server/database/role/PID/backend-start/generation tuple supplied at acquisition. Strict HTTP reports retain the complete original operation identity. Startup, cancellation and probe ownership follow the same retention rule. Invalid reports and genuinely unidentified acquisitions remain fail-closed. The reserved physical-source keys `serverId` and `providerId` are mutually exclusive in one resource identity. Generic identities may omit both. Reject an ambiguous identity before intent/acquisition/settlement storage, and reject an ambiguous settlement-probe batch before contacting any source; never select one source key by precedence.

### 8.3. Normal sequence

1. Cheap ingress checks, then preparation slot/memory before expensive parsing and external identity/context I/O. Validate request, trusted identity, operation/groups and authorized DTO; all preparation work has deadlines/owners.
2. After successful preparation/source cleanup, capture immutable context, t0, policy, deadlines. Apply execution admission before root/group I/O. Keep preparation ownership until atomic context/memory transfer or failure cleanup.
3. Root acquires bounded source/connection capacity and executes one business query.
4. Release root resources, validate DTO/IDs/cardinality/bytes, and fix the page.
5. Serialize/enqueue initial first, then create optional tasks. Producer and transport run independently.
6. Each group performs one batch, releases source resources, validates the entire result and deadline, and publishes one atomic patch.
7. One event builder assigns contiguous seq in accepted publication order.
8. All groups terminal or deadline: publish complete, close channel, and finish writing within bounded grace.
9. Resource supervisor releases or isolates remaining owned operations.

Empty pages have pendingGroups=[], zero optional calls, initial and complete full. Root-only requests also have two events.

### 8.4. Channel ownership

ExecutionHandle.events is a bounded single-consumer AsyncIterable, not a generator that suspends the whole scheduler at yield. Early return/throw cancels execution. Deadlines run independently of reads. finished reports logical outcome; cleanupDone reports physical cleanup/quarantine. Observe both promises and every original I/O promise; no unhandled rejection.

<a id="section-9"></a>

## 9. Time, deadlines, and waiting budgets

### 9.1. Clock

tingress is arrival at the application; tprepare is preparation admission; t0 is successful preparation before execution admission; trootQueue/tgroupQueue are enqueue points. Use one injected monotonic clock/timer domain per process. Node performance.now is suitable. [S03] Wall-clock changes must not shift deadlines. Never interpret one process's monotonic value as another's; propagate a bounded remaining budget through a trusted internal API.

Clock scheduling accepts a finite delay and delivers asynchronously at most once, never before the fixed monotonic scheduling time plus the nonnegative delay. Native fractional-delay truncation or early wakeup requires rechecking that original target and rearming only the remainder; native maximum intervals require bounded chunking. Idempotent cancellation clears the latest owned timer. Callback delivery may be late, so task/source acceptance must still check the original absolute deadline after asynchronous work. A timer callback never proves physical settlement.

### 9.2. Reference policy

| Field                |   ms | Meaning                                                                             |
| -------------------- | ---: | ----------------------------------------------------------------------------------- |
| preparationTimeoutMs |  200 | tprepare through authorized DTO validation/source cleanup; separate concurrency cap |
| initialTargetMs      |  200 | Soft t0→initial goal, never an intentional delay                                    |
| admissionTimeoutMs   |   25 | Maximum execution-admission wait                                                    |
| requiredDeadlineMs   |  800 | Root acceptance from t0                                                             |
| maxDurationMs        | 1500 | Final task acceptance from t0                                                       |
| root.timeoutMs       |  700 | Queue/acquisition/execution/validation/cleanup                                      |
| reviews.timeoutMs    |  250 | Entire group budget after enqueue                                                   |
| delivery.timeoutMs   |  900 | Entire group budget after enqueue                                                   |
| writeIdleTimeoutMs   |  250 | Bounded writer drain wait                                                           |
| terminalWriteGraceMs |  100 | Bounded writing after logical finish                                                |
| cleanupGraceMs       | 1000 | Local cleanup before quarantine/escalation                                          |

The mode `patient` replaces only maxDurationMs, with 20000. These are test-profile hypotheses, not universal safe settings or measured latency. In particular, 250 ms write idle may be too strict for real networks.

### 9.3. Formulas

```text
Dprepare = tprepare + preparationTimeoutMs
Dtotal = t0 + maxDurationMs
Droot  = min(t0 + requiredDeadlineMs,
             trootQueue + root.timeoutMs,
             Dtotal)
Dgroup = min(tgroupQueue + group.timeoutMs, Dtotal)
remaining(task) = max(0, Dtask - now())
```

Queue/pool waits, cache lookup, reconnection, and any future retry are included; no clock restart. Expired means now>=deadline.

All requested groups are enqueued together when the root is accepted, so a group that waits for its turn spends its own budget. Start them by timeoutMs, the shortest first; equal timeouts keep the request's order. A registered groupOrder names groups that start before all others, in its own order. The rule changes no deadline, no concurrency limit and nothing in the protocol: pendingGroups and enrichment results keep the request's order.

maxConcurrentGroups groups may always run. The optional extraGroups allows more, together at most four, but only while the next group in the start order finds room at that moment: a free optional place at its source with no eligible waiter before it, a tenant below its share, a closed breaker and, in a stream, buffer space for its whole patch. Places that running groups have not requested yet count as taken. Without room the group waits; it is not refused, and no group starts later than it would without extraGroups. The modes page, enrich and search set 2.

Preparation queue is absent by default; a deployment queue has a separate bounded admission timeout inside ingress budget. At Dprepare, reject the authorized result, start no root, supervise cleanup, and return pre-initial 504 PREPARATION_TIMEOUT when transport permits.

### 9.4. Boundary races

Accept results only after full schema validation, source cleanup, and a final now<deadline check. A promise resolved early but processed late is rejected. Check before start, after I/O, after validation, and before publication; timers alone are not real-time guarantees.

An already accepted patch remains valid during later delivery. Total deadline prevents new acceptance, while queued accepted events may be written in terminal grace. If task/total deadlines coincide, DEADLINE_EXCEEDED has priority; otherwise GROUP_TIMEOUT/ROOT_TIMEOUT. No terminal write is required after disconnect.

### 9.5. Physical capacity

Promise.race can end logical waiting, never physical ownership. Keep observing the original promise/lease through settlement or controlled isolation. AbortSignal communicates cancellation only when the specific adapter implements it. [S04]

For a dispatched acquisition-intent control RPC, logical expiry must not discard its only remaining outcome observation. Retain the bounded original response alongside at most one committed-outcome lookup. The reference client shares the pre-existing absolute task deadline + 250 ms recovery envelope between those observations; it does not restart that window after a late callback. Admission, dispatch and task-budget headers retain their original deadlines. A confirmed late receipt may enter only the existing pre-dispatch compensating cleanup path: an expired or cancelled context starts no business or physical work. Close both owned request/response promises before releasing control admission. A missing lookup does not disprove a still-pending original command, and no unconfirmed source capacity is released at the observation cutoff. This private control response ownership does not extend ordinary HTTP-source deadlines or remote-settlement guarantees.

Accept either control recovery candidate only after validating its reply and rechecking the absolute monotonic observation cutoff. A due but undelivered timer callback never extends that cutoff; an out-of-window reply follows the existing uncertain ownership path.

Before HTTP emission, wait for verified TLS and recheck the monotonic dispatch cutoff after producing any late headers. Encode relative control task budgets at that actual emission boundary, so local agent/TLS waiting does not become extra server time. Reject headers that would flush during request construction. A private exchange-local proof may establish non-dispatch only when HTTP emission was never attempted and owned request closure is observed, or when request creation never occurred. A timeout code, transport closure alone or remote payload is insufficient. Completed local non-dispatch proof grants no work and is distinct from accepting a late remote recovery reply. Once HTTP emission is attempted, retain the existing uncertain-outcome rules. When the original result wins, abort and await unused lookup local I/O; the controller continues owning any remote SQL until physical settlement. Keep all resource limits and deadlines unchanged.

Cancel transport and independent settlement-probe intents use existing ownership admission alongside acquisition registration and settlement. Identify these internal purposes using their own generation, matching nonempty source purpose and canonical positive safe runtime sequence; business intent, startup and a source-name suffix alone remain ordinary admission. This priority changes neither queue/resource limits nor task deadlines, and admission does not prove physical settlement.

<a id="section-10"></a>

## 10. Scheduling, admission, and load control

### 10.1. Limits

Apply HTTP connection/body/rate/auth limits; preparation concurrency/queue/context limits; trusted tenant/principal quotas; process execution/memory limits; per-request groups/concurrency/response limits; physical source acquisition/running/draining limits; driver pool/watchdogs; and fleet limits including surge/draining workers.

Reference: 32 active preparations, queue 0; 128 active execution slots, admission queue 64; 2 concurrent groups/execution; ≤4 groups; source task queue≤128; authorized DTO≤4 KiB inside its owner's memory reservation. Tenant/principal policies are mandatory where applicable; unknown identity uses the ingress cap, never raw tenant headers. Single-tenant deployments use an explicitly shared cap.

The engine limits `tenantRequests` and `principalRequests` count the active requests of one verified tenant, and of one verified principal inside its tenant. Both are optional and have no default: the useful number depends on the memory budget and on how many tenants are busy at once. A request without a principal counts only towards its tenant. Streams, aggregate answers and enrichment count alike. The limits apply per process.

catalog-db: pool/capacity 20, root reserve 6, optional≤14; preparation uses the same cap under its own preparation bound (§10.3). delivery-api: `local_and_remote` capacity 6 with root reserve 0 in the PRO reference profile (§8.2, §15.1); the local comparison uses `local_io` capacity 16. These numbers are not a QPS estimate.

### 10.2. Two admission gates

Preparation admission occurs before expensive parsing or external auth/context work. Reserve slot/input/context memory atomically. Default fail-fast rejection returns 503 OVERLOADED without starting those calls. Apply verified identity quotas afterward; a rate quota or an active-request limit (§10.1) returns 429. Middleware I/O must use the same gate or a proven equivalent shared bounded gate.

A request takes its place under the active-request limits right after its identity is verified, before authorization. Above a limit it is refused at once with 429 RATE_LIMITED: it does not wait, and no authorization, root or group call starts. It keeps the place until its execution is released, so cancelled requests still in cleanup and quarantined ones count.

Execution admission occurs after valid authorization and before root. Full queue or >25 ms wait returns 503 without root/group calls; already completed authorization still counts in cost. Neither queue grows with offered load.

Preparation timeout/disconnect/authorize completion does not release a slot until I/O/local cleanup settles or ownership moves into bounded quarantine. Observe/discard late results. Hold successful context ownership during execution-admission wait, then transfer DTO/memory atomically before releasing preparation. Admission failure also disposes retained context. No unaccounted interval is allowed.

Authorizer uses registered adapters, source leases, acquisition limits, and cleanup/debt semantics; no raw pool/fetch bypass. If source cleanup misses Dprepare, do not admit execution. Accepted executions MAY skip optional groups as overloaded/feature_disabled; requested groups remain explicit partial outcomes. Root is never skipped.

### 10.3. Scheduling

Round-robin by tenant within a task class; earliest absolute deadline within tenant. Root has priority/reserved capacity. Preparation is a separately bounded required class below root, inside the same source cap; it may use required capacity. Never preempt running I/O. Optional work cannot use root reserve, and may starve/expire under root saturation.

At a source gate, identity and authorization calls form the preparation class. A waiting root is always granted before a waiting preparation call, whatever their deadlines, and a waiting preparation call before optional work. Preparation leases are not counted against the optional limit, and never exceed the source's `preparationCapacity` (1..capacity). The default bound is `max(1, capacity − rootReserve)`, so preparation alone never occupies the root reserve. A class held back only by its own bound does not block a lower class. The registration may lower the bound; it never raises the source capacity, pool size or queue limit.

Start only when task/request concurrency, source capacity, and memory reservation are all available. Remove expired queued work before granting a lease. Avoid holding one resource while waiting indefinitely for another.

The trusted source registration may select `optionalAdmission: "reject_if_busy"`; the default is `"queue"`. Immediate optional work receives the existing OVERLOADED refusal when capacity is occupied or a fair waiter already exists, before queue ownership, authority intent, adapter reservation or dispatch. It cannot bypass root reserve or an existing queue. Required work retains bounded queueing, and cancellation/deadline/draining checks remain authoritative. The PRO reference delivery adapter selects immediate admission for its six physical slots; reference PostgreSQL retains queueing. No numeric source/queue limit or deadline changes, and no started or expired operation is relabelled as an overload skip. Every packaged source accepts this setting and a breaker; the profile `scarce` selects both together with scope `"source"`, two slots and no queue, and every single value can be replaced.

The registration may limit the share of one tenant with `tenantCapacity` (1..capacity); the default is the capacity, which limits nobody. The share is a smaller copy of the source: a tenant holds at most `tenantCapacity` leases of all classes, and its optional, preparation and queue bounds are those of the source multiplied by `tenantCapacity / capacity`, rounded down but at least one. A call waiting only for its own tenant's share does not obstruct other tenants, including calls under immediate admission. Identity calls stay outside every share, because their tenant is not verified yet; the source and preparation bounds still apply to them. Refusals keep the existing OVERLOADED outcome.

The registration may also select `failureScope: "source"`; the default is `"engine"`, where any debt or unhealthy adapter closes readiness for the whole engine. A source with scope `"source"` closes alone. Engine construction MUST reject it for a root, identity or authorization call. Containment applies only when ownership is certain: a valid report, not naming another resource, that the authority acknowledged, or an adapter that reports itself unhealthy. A missing, invalid or conflicting report, an unacknowledged `begin` or `settle`, an unhealthy authority and a reservation that could not be released close the engine in either scope. A contained debt closes its source for the life of the process: it keeps its lease, drains the source queue and starts no intent or I/O afterwards. An adapter that reports itself unhealthy closes the source while it says so. Group calls refused by a closed source are `skipped / circuit_open`.

### 10.4. Batches and call budgets

One root business SELECT, at most one reviews SELECT, and one delivery HTTP call. BEGIN/SET/COMMIT/ROLLBACK count separately in time and physical cost. Authorizer has an explicit independent 0/1 business-call budget. Reference context lookup is one batch when needed, zero otherwise. Include calls even if execution admission later rejects.

Each selected source's maxBatchSize must cover the operation's allowed max page. Never secretly split a page into multiple calls. A provider limit of 20 requires a page limit≤20 or rejected registration. Memoization/deduplication is execution-local and scope-compatible. DataLoader is an optional request-local technique; cross-user singleton caching is prohibited. [S05]

### 10.5. Breakers/retries

Business retries and hedging are off, including HTTP SDK and proxy retry. A delivery breaker MAY use the last 20 completed samples, minimum 20, ≥50% transport/408/429/5xx failures or timeouts, 5 s cooldown, one half-open probe. A call whose group or root deadline passes before an answer arrives counts as a failure. Business unavailable, a request rejected as wrong and cancellation by the client are not provider failures. Optional open breaker→skipped:circuit_open; required source→503. Probes obey normal caps/deadlines. These are unqualified starting parameters.

The server-only authority client defaults to `metadataRedispatch: "disabled"`. The approved reference composition explicitly selects `"once_after_not_started"`: at most one additional serial dispatch of `begin`, `begin_registered`, `acquired` or `settle` after an authenticated, schema-valid reply for that exact command states `not_started/OVERLOADED`. Preserve one immutable command UUID/body/hash, the original absolute task or bookkeeping deadline, the existing admission lease and the two-socket bound. Close the first response before the additional attempt and recheck expiry/drain; an aborted or expired begin receives no new grant. The second rejection ends the operation. No new delay, backoff or deadline is created; each attempt owns one expiry timer for the original absolute deadline.

This exception excludes administrative boot, local admission failure, transport errors/timeouts, invalid or foreign replies, uncertain outcomes and lookup misses. Committed-outcome lookup and charged debt retain their original uncertainty semantics. Bookkeeping may finish after request cancellation only within its original independent acknowledgement interval. No authorizer, loader, source business request or business SQL is repeated. Bounded private counters expose all control/lookup attempts and redispatch attempts; qualification must include their cost. Passing component cases does not establish nominal-load or soak acceptance.

### 10.6. Ownership

| Resource            | Owner                  | Release condition                                                                             |
| ------------------- | ---------------------- | --------------------------------------------------------------------------------------------- |
| Preparation/context | Boundary supervisor    | Failure cleanup or atomic transfer to execution; bounded quarantine only                      |
| Execution slot      | Execution supervisor   | Transport closed and cleanup complete, or bounded ownership transfer                          |
| Group slot          | Task supervisor        | Physical settlement or accounted quarantine/debt transfer                                     |
| Source lease        | Adapter                | Acquisition/I/O/cleanup settled within declared scope; strict remote uncertainty retains debt |
| Serialized bytes    | Builder→channel→writer | No longer retained by the current owner; transfer is not disappearance                        |
| Materialized DTO    | Task/validator/builder | Objects and temporary representations are no longer retained                                  |

complete does not automatically release an execution slot. Without free quarantine capacity, stop admission instead of creating a hidden unbounded channel. Release is idempotent with one owner. running→debt transfer is atomic and never briefly frees capacity. A contained debt (§10.3) belongs to its closed source alone, so an execution whose remaining unsettled items are all contained debts is released; the source lease is not. Track logical executions separately from occupied slots.

PostgreSQL uses local_and_remote; HTTP default is local_io (§15.1). Counters, dashboards, and release evidence name the tested scope. Count queue bytes and retained writer/socket copies. write(false) does not free its buffer. Runtime/kernel overhead needs measured headroom.

### 10.7. Fleet coordination owner path

A coordinated fleet keeps durable reservations in a control ledger (`@pqe-pro/coordination`, `PostgresCoordinationStore`). Workers only `boot`, `begin`, `acquired` and `settle` through the authenticated authority client. Every other step belongs to a trusted infrastructure owner, which calls the exported store methods directly; there is no public wire command for them, and the package ships no owner composition.

1. **Budgets.** `configureBudget` writes one immutable profile per physical server (`max_units`, `operations_reserve`, `controller_units`, `generation_units`). Reserved units are always the sum of allocations of non-retired generations.
2. **Admission.** `admit` admits a whole generation or nothing, under the exclusive authority lock: at most four non-retired and three active generations, and every requested server within its profile.
3. **Transitions.** `transition` moves a generation to `draining` or `orphan`; nothing returns it to `active`. An operator may also mark a generation `fenced`; no worker command is accepted for it.
4. **Fencing.** The owner stops the generation's runtime and obtains a signed runtime receipt from a trusted fencer, journaling each phase so that a repeated call resumes instead of restarting.
5. **Retirement.** `retire` is the only step that releases a reservation. It requires a trusted receipt for the generation's own runtime, an identity for every unsettled operation, positive settlement proof for every recorded resource and unsettled identity, and an unchanged ledger between proof and commit. It accepts a generation that is `active`, `draining`, `orphan` or `fenced`.

Elapsed time, heartbeat loss, process death and a new authority token release nothing. A worker's late `settle` may move an operation from `debt` to `settled`: it releases no capacity, because the generation's reservation stays charged until `retire`, which probes every resource regardless of the recorded phase.

<a id="section-11"></a>

## 11. Wire protocol v1

### 11.1. Framing

One compact JSON object per UTF-8 line; the server terminates every event with LF, including the last. Client MAY accept CRLF, but no blank lines, BOM, or invalid UTF-8. Escape newlines inside strings. Network chunks can contain partial characters, partial events, or many events; Fetch/Encoding define the byte/decoder primitives, while PQE defines message framing. [S06][S07]

Measure decoded entity-body bytes, including LF/CR; compression ratio does not change limits. Reference compression is off. Every event contains protocolVersion=1, one nonempty server requestId, and seq starting at 0 and incrementing exactly 1. Changed IDs, duplicates/gaps, negative seq, and incompatible versions are errors. No replay means no ignored duplicates.

### 11.2. Initial

```json
{
  "protocolVersion": 1,
  "requestId": "r-example-001",
  "seq": 0,
  "type": "initial",
  "query": "products.list.v1",
  "page": {
    "items": [
      {
        "id": "00000000-0000-4000-8000-000000000001",
        "name": "Стул",
        "priceMinor": "12000",
        "currency": "GEL",
        "imageUrl": null
      }
    ],
    "pageInfo": { "endCursor": null, "hasNextPage": false }
  },
  "pendingGroups": ["reviews", "delivery"]
}
```

Examples are pretty-printed only for reading. Real encoding is compact JSON+LF. The Unicode product name is intentional test data. Initial fixes root order/baseById and creates pending cells for requested groups; unrequested groups are absent. Empty root has no pending groups. hasNextPage=false requires endCursor=null; true requires the last returned item's cursor, not a probe item's cursor.

### 11.3. Patch

```json
{
  "protocolVersion": 1,
  "requestId": "r-example-001",
  "seq": 1,
  "type": "patch",
  "group": "reviews",
  "items": [
    {
      "id": "00000000-0000-4000-8000-000000000001",
      "result": {
        "status": "ready",
        "value": { "rating": 4.7, "reviewCount": 83 }
      }
    }
  ]
}
```

Exactly one group and exactly all initial IDs. Item order SHOULD follow root; client matches by ID. Validate the entire patch before atomic mutation. Per-item ready/unavailable/error/skipped is allowed. No second patch or replacement of ready data in v1.

### 11.4. Cell outcomes

| Status      | Meaning                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ready       | Validated data obtained                                                                                                                                    |
| unavailable | Correct source response says not_found or not_applicable                                                                                                   |
| error       | No trustworthy result: GROUP_TIMEOUT, DEADLINE_EXCEEDED, UPSTREAM_TIMEOUT, UPSTREAM_ERROR, INVALID_RESULT, RESPONSE_LIMIT, SERVER_SHUTDOWN, INTERNAL_ERROR |
| skipped     | Policy: overloaded, circuit_open, feature_disabled                                                                                                         |

Never expose exception text, SQLSTATE, SQL, stack traces, or provider endpoints to a client. Correlate sanitized internal diagnostics by request/trace ID. The optional `onError` observer hands errors of host code and other defects to the host with the request ID, query, stage and group: once per request or failed group, never for a refusal, overload, deadline, cancellation or upstream outage. It cannot change the outcome.

### 11.5. Complete

```json
{
  "protocolVersion": 1,
  "requestId": "r-example-001",
  "seq": 2,
  "type": "complete",
  "status": "partial",
  "reason": "deadline",
  "pendingResolution": [
    {
      "group": "delivery",
      "result": { "status": "error", "code": "DEADLINE_EXCEEDED" }
    }
  ],
  "summary": {
    "entities": 1,
    "requestedCells": 2,
    "ready": 1,
    "unavailable": 0,
    "error": 1,
    "skipped": 0
  },
  "elapsedMs": 1500
}
```

pendingResolution closes entire still-unpatched groups compactly using error/skipped only. Reject duplicate, unrequested, already patched, or unresolved groups. Do not require large error patches at deadline/resource exhaustion. Compute summary from accepted patches plus resolution, not unpublished worker success.

```text
requestedCells = entities × pendingGroups.length
ready + unavailable + error + skipped = requestedCells
```

| `complete.status` | Allowed `complete.reason` in v1                             | Required cell outcomes                                                                |
| ----------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `full`            | `finished`                                                  | Only ready or unavailable cells and no pending resolutions                            |
| `partial`         | `finished`, `deadline`, `resource_limit`, `server_shutdown` | At least one error or skipped cell                                                    |
| `failed`          | `internal_error`                                            | Preserve accepted patches and resolve every still-pending group with `INTERNAL_ERROR` |

Clients MUST accept `resource_limit` on an otherwise valid `partial` completion. The generic engine does not emit this reason. It uses `finished` for an ordinary partial completion, including one with `RESPONSE_LIMIT` cells. The total deadline and server shutdown have their own reasons. A cell code describes one result and does not determine the reason for the entire execution.

`elapsedMs` measures server time from t0 to construction of `complete`. It excludes subsequent delivery and client acknowledgement.

### 11.6. Sequence

```text
initial(seq=0)
[patch for group A]
[patch for group B]
...
complete(seq=last+1)
EOF
```

No heartbeats; at most 2+requestedGroups events (≤6). No patch for a group closed by complete, and no events afterward. Missing complete, truncated line, invalid counts, incompatible version, or malformed sequence are client transport/protocol failures. This is at-most-once application within one validated stream, not exactly-once network delivery. A new request has new identity/page and no shared snapshot guarantee.

<a id="section-12"></a>

## 12. Resource limits, memory, and backpressure

### 12.1. Reference bounds

| Resource                                          |             Bound |
| ------------------------------------------------- | ----------------: |
| Request decoded body                              |            16 KiB |
| Authorized server DTO                             |             4 KiB |
| Public root items / business rows including probe |           50 / 51 |
| Optional groups                                   |                 4 |
| Base item / ready group value                     | 1 KiB / 768 bytes |
| Encoded event including newline                   |            64 KiB |
| Reserved complete bytes                           |             8 KiB |
| Entire response                                   |           512 KiB |
| Pending serialized bytes                          |           128 KiB |
| Materialized logical DTO allowance                |           512 KiB |
| HTTP source decoded body before parsing           |           128 KiB |
| Request / response JSON depth                     |            8 / 12 |

1 KiB=1024 bytes. Reference name≤256 UTF-8 bytes, image URL≤512. Larger domains require justified configuration, not truncation. DTO allowance is logical, not an exact V8 heap bound: objects, strings, buffers, driver rows, and metadata coexist. Measure RSS/heap with headroom.

The generic v1 public-value profile additionally bounds each base item and each ready group value to depth 6 (root depth zero), 64 object keys in total, 200 elements per array and 256 value nodes in total. Count every scalar, object and array as one node. Validate before and after schema parsing so a schema transformation cannot bypass the profile. The same object need not be validated again by the same schema once it is deeply frozen and that schema has returned its JSON text unchanged; its limits are still compared, and a copy or a value read from JSON is always validated in full. These limits apply equally to C, B, D and direct SSR. They reject invalid values atomically before publication, even when encoded bytes fit.

Envelope limits are derived separately from the fixed page/group plan. An event permits depth 10, `256 + pageSize × 68` keys and `512 + pageSize × 264` nodes. A completed snapshot permits depth 12 and multiplies those per-value allowances by `1 + selectedGroups`; enrichment multiplies them by `selectedGroups`. The fixed terms reserve metadata, cells and summaries. Arrays remain limited to 200 elements. The byte parser retains its absolute event depth/key ceilings of 12/4096; registered event validation applies the tighter derived envelope. Aggregate/enrichment JSON decoders use the derived complete-response budget, rather than incorrectly applying a single event's key allowance to several events. No public value gains additional nesting or cardinality because its transport has fewer wrapper levels.

### 12.2. Accounting

Generic admission charges structural cardinality as well as bytes. Its conservative unit is `copies × (2 × encodedBytes + 128 × maxNodes + 64 × maxKeys)`, with the validated configured materialization-copy factor. This covers UTF-16 text and per-node/property allowances; it is an admission model, not a portable exact heap formula. Execution reserves the selected page/group envelope, encoded channel and writer copies, aggregate serialization when selected, and fixed control metadata before root/group work. Smaller requested pages and group sets do not reserve an unrelated maximum four-group page. The charge also follows the declared value sizes. Compact JSON spends at least two bytes per node and five per object key, so a value of at most `b` bytes is charged `min(256, ceil((b + 1) / 2))` nodes and `min(64, ceil(b / 5))` keys instead of the full §12.1 value profile, with `b` being `maxBaseItemBytes` or `maxGroupValueBytes`. This narrows the reservation only; the value and envelope limits that validation applies stay unchanged.

Preparation first reserves an envelope allowance before reading. After validating the bounded envelope, it atomically enlarges that reservation before identity/authorization I/O, covering coexisting request, evidence, private context and preparation-source materialization. Failure to grow rejects before those calls. Preparation values have depth 8, at most 1024 total keys, 200 array elements and 4096 total nodes. Preparation source responses are capped at 16 KiB and the same structure; execution source responses are capped at 64 KiB, depth 12, 4096 total keys, 200 array elements and 16384 total nodes, whatever the selected page size. Source facades validate raw and parsed values so schema transforms cannot hide oversized input. Private context and protocol byte limits remain independently enforced. Uncertain cleanup retains the reservation in bounded quarantine.

Serialize each accepted event once and count its encoded bytes, including the NDJSON line feed. Only accepted events consume a sequence number. Each event must fit `maxEventBytes`. For a nonterminal event, the sum of accepted bytes, other outstanding reservations, the new event and `terminalReserveBytes` must fit `maxResponseBytes`. The same check using bytes still queued in place of accepted bytes must fit `maxBufferedBytes`.

Before `initial`, a root item that violates its DTO size bound fails with HTTP 500 `INVALID_ROOT_RESULT`. If a valid root produces an encoded initial event that exceeds the channel limit, the HTTP adapter reports 500 `INTERNAL_ERROR`. Neither case publishes an event or shrinks the page.

After `initial`, the generic engine distinguishes three cases.

| Where the limit is reached                                                 | Publication                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The channel refuses a patch reservation with `RESPONSE_LIMIT`              | Do not start the group loader. Close the group in `complete.pendingResolution` with `error / RESPONSE_LIMIT`.                                                                                                                                        |
| An optional source reports `RESPONSE_LIMIT` after the reservation succeeds | If still within the deadlines, publish one patch with `error / RESPONSE_LIMIT` for every item in that group.                                                                                                                                         |
| The encoded patch exceeds its granted reservation                          | Treat this as an engine defect. Reject the patch without consuming its sequence number. Preserve earlier patches and attempt `failed / internal_error` at the next contiguous sequence number, resolving all unpatched groups with `INTERNAL_ERROR`. |

The first two cases allow independent groups to finish. In an otherwise uninterrupted execution they produce `partial / finished`. An encoded patch may use its entire reservation. One byte over the reservation triggers the defect path even when the response has unused capacity. If the terminal event cannot be delivered, the stream is interrupted (§12.4).

### 12.3. Backpressure

One Node writer owns response.write. If false, wait for drain, error/close, or write-idle deadline; no additional writes in the meantime. Node high-water marks are thresholds, not hard memory caps. [S08]

Release DB connections before returning DTOs. Never hold a live transaction while a browser reads. Reserve worst-case output and materialization before a group starts. Temporary buffer pressure may queue the reservation within the group deadline. A wait that expires follows the deadline rules. A source admission refusal due to overload produces `skipped / overloaded`. Simultaneous results cannot create an unbounded promise-result queue.

### 12.4. Emergency close

Write-idle timeout cancels execution. Write complete only if budgets and bounded grace permit; otherwise close and let the client mark interruption. Never drop accepted patches and claim them in complete. Preserve ordered accepted events through complete or interrupt the stream. Terminal memory reserve does not guarantee a writable network.

<a id="section-13"></a>

## 13. Errors, HTTP mapping, and degradation

Before initial, return bounded application/problem+json with RFC 9457 fields and code/requestId. [S09]

```json
{
  "type": "about:blank",
  "title": "Service Unavailable",
  "status": 503,
  "code": "OVERLOADED",
  "requestId": "r-example-002"
}
```

| Condition                                    | HTTP | Code                                                                |
| -------------------------------------------- | ---: | ------------------------------------------------------------------- |
| Invalid JSON/schema/cursor/group             |  400 | INVALID_REQUEST / INVALID_CURSOR                                    |
| Unsupported protocol                         |  400 | UNSUPPORTED_PROTOCOL                                                |
| Unknown operation                            |  404 | QUERY_NOT_FOUND                                                     |
| Unknown route                                |  404 | NOT_FOUND                                                           |
| Missing/invalid identity                     |  401 | UNAUTHENTICATED                                                     |
| Unauthorized operation/group/context         |  403 | FORBIDDEN                                                           |
| Unsupported Accept                           |  406 | NOT_ACCEPTABLE                                                      |
| Oversized input                              |  413 | REQUEST_TOO_LARGE                                                   |
| Unsupported media/encoding                   |  415 | UNSUPPORTED_MEDIA_TYPE                                              |
| Tenant rate quota or active-request limit    |  429 | RATE_LIMITED                                                        |
| Preparation/execution/source overload        |  503 | OVERLOADED                                                          |
| Preparation/root deadline                    |  504 | PREPARATION_TIMEOUT / ROOT_TIMEOUT                                  |
| Root source failure                          |  502 | UPSTREAM_ERROR                                                      |
| Invalid authorized/root DTO or engine defect |  500 | INVALID_AUTHORIZATION_RESULT / INVALID_ROOT_RESULT / INTERNAL_ERROR |

Preparation admission rejection starts no auth/context/root/group I/O. Later execution rejection may follow a completed, counted authorizer call but starts no root/group calls after rejection. Failed/started work still requires cleanup. Retry-After MAY reflect a real policy but never triggers automatic SDK retry. Context ownership failures must not reveal foreign resource existence; a consistent application 404 policy is allowed.

After initial, HTTP status cannot change. Group failure becomes error patch/resolution and partial complete; engine defect becomes failed complete if possible, otherwise interruption. Disconnect triggers cancellation/cleanup without requiring a terminal write. Preserve valid base data; never replace unknown values with zero/free.

Auth/root/isolation/schema failures are fail-closed. Optional data degrades only through explicit terminal outcomes. If a screen requires delivery, make it required/root rather than promising an optional result will usually arrive.

<a id="section-14"></a>

## 14. PostgreSQL adapter

### 14.1. Ownership

The adapter owns its dedicated pool, source acquisition, timeout/scope settings, one business SELECT, mapping, transaction, and cleanup. Definitions never receive a raw pool. Count control statements separately. Pool wait is inside the application deadline; statement_timeout starts when the command reaches PostgreSQL, and zero disables it. [S10]

Host source-policy decorators preserve an adapter's optional local reservation capability and its original method receiver. A containment wrapper must not silently force a registered PostgreSQL adapter onto the separate intent/acquisition path; required work and cleanup remain eligible under the existing policy.

An existing registered session may be reserved locally before its combined durable acknowledgement. If the acknowledged operation expires before the adapter selects a client or attempts acquisition/I/O, its local settlement must explicitly identify that exact reserved session as not started. The facade accepts this exception to acquired binding only for an original PostgreSQL adapter rejection, a matching registered identity, a positively settled outcome with no unknown remote outcome, and no conflicting acquisition/binding facts. It settles the committed receipt before returning local capacity. Missing, malformed or contradictory proof retains debt; logical timeout alone is never such proof.

### 14.2. Sequence

```text
source lease
  → bounded pool acquisition
  → deadline check
  → BEGIN READ ONLY
  → original monotonic deadline / explicit cancellation check
  → transaction-local timeout / scope settings
  → deadline check
  → one parameterized business SELECT
  → bounded row mapping
  → ROLLBACK (or COMMIT)
  → release client and physical source lease
  → return DTO to core validation
```

Use one checked-out pg client throughout BEGIN/settings/SELECT/COMMIT/ROLLBACK, never separate pool.query calls. [S11] Either ROLLBACK or COMMIT ends a successful READ ONLY transaction; the reference adapter uses ROLLBACK, which also discards the transaction-local settings. On failure, bounded ROLLBACK and release only a known healthy client; destroy damaged/uncertain clients. Transaction-local set_config(...,true) must not leak. [S12] Calculate statement timeout from remaining budget minus cleanup reserve immediately before business SQL. If no positive remainder remains, do not execute. Control round-trips also consume time, so server timeout is a backstop, not clock synchronization.

The reference adapter computes `statement_timeout = floor(min(maxDurationMs, remaining)) − cleanupReserveMs` after BEGIN and sets `lock_timeout` to at most that value. `cleanupReserveMs` is a source setting from 1 to 200 ms, default 50; it is not a deadline and leaves every deadline unchanged. When the result is not positive, the adapter sends no settings and no business SQL, rolls back and fails the task with the outcome of its own deadline: `PREPARATION_TIMEOUT` for identity and authorization, `GROUP_TIMEOUT` for a group, `DEADLINE_EXCEEDED` otherwise. It repeats the check after the settings round trip. A business statement ended by SQLSTATE 57014 without a CancelRequest from the adapter is that statement timeout and receives the same deadline outcome. The time-based socket cutoff at deadline plus `cleanupMs` remains a separate last resort.

Use positive dedicated-role statement and idle-in-transaction defaults. Bound BEGIN/SET/ROLLBACK network waiting with watchdog/destroy policy.

### 14.3. Acquisition

Set positive connectionTimeoutMillis. Pool counters do not replace task-specific deadlines. [S13] Retain ownership of pool.connect after logical timeout: release a late client immediately without business SQL and observe rejection. Keep acquiring leases counted until settlement/controlled termination. Hidden pending connects must not grow under abort churn. Install an owner for idle pool error events and readiness/telemetry.

The reference PostgreSQL source qualifies every configured business-pool slot and its one settlement-probe slot before readiness. Persist a separate startup intent before each checkout; validate its actual TLS session, backend identity, role and FORCE RLS policy, and preserve acquired/settlement acknowledgement ownership. Hold distinct checkouts until the complete finite batch is qualified. Rechecking one released client does not prepare the remaining pool. Revalidate the held physical bindings before publication, coalesce concurrent verification calls, and prevent pool closure while original startup work remains owned.

Each connected startup client owns a monotonic transport cutoff covering its metadata and FORCE RLS queries. At the startup deadline, close that original TLS binding; continue observing the original driver and authority promises and dispose the timer before returning the client. A checkout returned after expiry receives no metadata or business SQL. Local transport closure is not physical SQL settlement: preserve known or unidentified debt and the existing generation charge.

Startup failure diagnostics must cover the authority intent boundary before the adapter is invoked. A committed intent whose acknowledgement is lost can leave `acquiring` with NULL physical identity even when checkout never started. Retain a bounded physical witness containing the phase, original monotonic elapsed/remaining time, whether adapter work started, whether identity was known and finite authority disposition/code. The PostgreSQL witness separately identifies checkout, metadata/identity validation, acquired acknowledgement and post-acknowledgement `startup_policy` checks. Neither witness reconstructs an old missing identity or authorizes debt retirement.

Keep the prepared idle slots within the existing whole-generation allocation; they are not extra capacity. A failed startup stops further acquisition and destroys held local clients while retaining every uncertain physical operation and generation reservation. The reference idle floor prevents normal idle eviction of the prepared slots. It does not prequalify replacements after cancellation, restore failed readiness, retry a failed acquisition, or prove source settlement. Replacement sessions retain the existing actual-metadata and deadline checks; unidentified acquisition remains charged.

### 14.4. Actual cancellation

Declare active_cancel or server_timeout_only and integration-test the pinned driver API; AbortSignal in a signature does not prove pg.query signal support. CancelRequest is a separate protocol action and gives no direct success acknowledgement. [S14] Do not reuse a cancelled client before safe settlement. v1 destroys clients after active cancellation via verified driver behavior. TCP close alone does not prove remote SQL stopped; pooler cancellation routing requires its own evidence.

Early cancellation records intent while pool acquisition, backend PID/start discovery, identity registration or transaction setup is pending. It MUST NOT send a CancelRequest into those control statements. Dispatch a TLS CancelRequest only while the original business SQL is active, and recheck that state after the cancel operation's own durable admission. If business SQL has already settled, the admitted cancel intent settles without a network cancel. Observe an already sent cancel transport before starting ROLLBACK; never let a delayed cancel reach a later control statement or a reused tenant connection. These rules preserve collection of the exact backend identity without authorizing business work after cancellation or deadline. Destroy cancelled clients and independently verify source settlement; missing identity or unconfirmed settlement remains charged.

With server_timeout_only, logical waiting ends but the lease remains through settlement/cleanup. Lost local connectivity creates conservative debt based on verified server timeout+guard. Timer expiry alone is not proof; if the assumptions cannot be confirmed, quarantine/fail-closed instead of opening unlimited new connections.

### 14.5. Reference read model

The packaged reference stack uses a narrower model than the DDL below. Its catalog tables (`tests/pro/source-schema.sql`) hold products keyed by tenant and ID with name, price in minor units, currency and a creation timestamp, plus separate memberships, reviews and delivery contexts. The registered statements (`src/catalog/infrastructure/registered-sql.ts`) carry an explicit tenant predicate, page by keyset on (creation time, ID) or (price, ID), and use one statement for every page. Price lists, categories, a `published` flag and separate first-page statements are not required of the packaged stack.

The DDL below is the local comparison model. It is a test catalog model, not an authorized migration of an existing database.

```sql
CREATE TABLE catalog_product_cards (
  tenant_id uuid NOT NULL,
  price_list_id text NOT NULL CHECK (octet_length(price_list_id) BETWEEN 1 AND 64),
  id uuid NOT NULL,
  category_id text NOT NULL CHECK (octet_length(category_id) BETWEEN 1 AND 128),
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 256),
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  image_url text CHECK (image_url IS NULL OR octet_length(image_url) <= 512),
  created_at timestamptz NOT NULL,
  published boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, price_list_id, id)
);

CREATE INDEX catalog_cards_newest_idx
  ON catalog_product_cards
  (tenant_id, price_list_id, category_id, currency, created_at DESC, id DESC)
  WHERE published = true;

CREATE INDEX catalog_cards_price_idx
  ON catalog_product_cards
  (tenant_id, price_list_id, category_id, currency, price_minor ASC, id ASC)
  WHERE published = true;

CREATE TABLE catalog_review_stats (
  tenant_id uuid NOT NULL,
  product_id uuid NOT NULL,
  rating numeric(3,2),
  review_count integer NOT NULL CHECK (review_count >= 0),
  PRIMARY KEY (tenant_id, product_id),
  CHECK (
    (review_count = 0 AND rating IS NULL)
    OR (review_count > 0 AND rating IS NOT NULL AND rating BETWEEN 0 AND 5)
  )
);
```

DB text bounds prevent oversized driver allocations before DTO validation. Existing schemas require controlled validation/migration or another proven bounded projection; never truncate business values silently. JSON escaping may increase encoded bytes.

Subsequent newest page:

```sql
SELECT
  id::text AS id,
  name,
  price_minor::text AS "priceMinor",
  currency,
  image_url AS "imageUrl",
  to_char(created_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorCreatedAt"
FROM catalog_product_cards
WHERE tenant_id = $1::uuid
  AND price_list_id = $2::text
  AND category_id = $3::text
  AND currency = $4::text
  AND published = true
  AND (created_at, id) < ($5::timestamptz, $6::uuid)
ORDER BY created_at DESC, id DESC
LIMIT $7::integer;
```

The first page uses a separate static query without cursor predicate. Limit is pageSize+1 (≤51); return only pageSize and build cursor from the last returned item. cursorCreatedAt is internal and preserves database microseconds; JS Date precision loss must not change keyset boundaries.

priceAsc uses a separate static query with (price_minor,id)>, ascending keys, and an integer-string price cursor. Mixed-currency sorting requires an explicit conversion model and is excluded. pg parameterizes values, not dynamic identifiers. [S15]

### 14.6. Reviews batch

```sql
WITH requested AS (
  SELECT id, ord
  FROM unnest($4::uuid[]) WITH ORDINALITY AS x(id, ord)
)
SELECT
  r.id::text AS id,
  c.id IS NOT NULL AS accessible,
  s.rating,
  s.review_count
FROM requested r
LEFT JOIN catalog_product_cards c
  ON c.tenant_id = $1::uuid
 AND c.price_list_id = $2::text
 AND c.id = r.id
 AND c.currency = $3::text
 AND c.published = true
LEFT JOIN catalog_review_stats s
  ON s.tenant_id = c.tenant_id
 AND s.product_id = c.id
ORDER BY r.ord;
```

accessible=false becomes unavailable:not_found without ACL details. Missing stats means zero reviews only if the domain guarantees it. The reference fixture requires a stats row for every accessible product; absence is INVALID_RESULT. The rule is general: a loader that requires one enrichment row per authorized ID (every Work Items group, Catalog reviews) answers INVALID_RESULT for the whole group when a row is missing. Explicitly map/check numeric/bigint driver values and row cardinality; preserve money strings.

### 14.7. Plans and migrations

Capture EXPLAIN (ANALYZE,BUFFERS) on representative controlled data, including first/deep pages and tenant sizes. Review selectivity, sorting/spills, rows removed, and contention. Index DDL alone proves no performance. Large-table index/migration rollout belongs to the DB owner with locking/resource assessment. App rollback does not automatically remove indexes or weaken RLS.

### 14.8. Poolers

Qualify exact PgBouncer version/mode. Transaction pooling does not preserve arbitrary session semantics across transactions. [S16] Use one client/transaction and transaction-local settings. Named prepared statements and cancellation routing need separate tests.

### 14.9. Executed local PostgreSQL slice

The local adapter uses PostgreSQL 17.6 (Homebrew) and exact pg 8.23.1 on a direct loopback connection to the isolated `pqe_local_test` database, port 55432. Bootstrap is restricted by owned directory, marker and database OID; it never reuses a different local service. The runtime role is a non-owner SELECT-only reader without superuser or RLS bypass. Business tables ENABLE/FORCE RLS. Transaction-local tenant/principal/price-list/currency settings reset after COMMIT/ROLLBACK, and missing scope is default-deny. Scope is supplied by trusted server composition; public tenant headers cannot choose it.

The Catalog infrastructure adapter owns a 20-connection pool and 20-operation source gate, positive server timeout defaults, bounded acquisition and a separate one-connection settlement observer. It uses one parameterized business SELECT per authorizer/root read and separately counts BEGIN/settings/COMMIT/ROLLBACK. The fixed root selects 18 cards without an artificial delay; an unexpected nineteenth card fails instead of silently truncating the page. D reauthorizes its supplied IDs/context and never selects root twice.

Active cancellation isolates and runtime-validates pg 8.23.1's BackendKeyData fields before sending the PostgreSQL 17 CancelRequest. This is a documented pinned internal-driver dependency, not an assumed AbortSignal API. The adapter observes the original query and cancel transport, rolls back where possible, and destroys the cancelled client before release. Driver read-timeout rejection or cancel socket closure alone does not prove SQL settlement. Uncertain transport failures retain a bounded lease/debt until an independent server activity check confirms backend disappearance; unresolved debt fails readiness/admission closed. The server-timeout-only path retains physical capacity after logical completion until real settlement.

Nineteen executed native checks cover acquisition saturation/late clients, expired deadlines, statement/lock timeout, physical cancellation of observed PgSleep, completion races, rollback and transaction-local nonleakage, role/RLS denial, idle/active backend termination, logical/physical separation and two trusted tenant HTTP compositions with identical IDs and different root/delivery values. Sixteen Chromium/WebKit scenarios use this adapter through Nginx. B/C/D was repeated with 30 sequential measured runs per variant; measurements and resource counters are recorded separately.

See [ADR 001](adr/001-local-postgres-adapter.md), [native qualification](evidence/postgres/qualification.md), and [browser comparison](evidence/postgres/benchmark.md). These establish the stated local scope only. PostgreSQL 18, PgBouncer/TLS, cursor microseconds/ties, representative-scale plans, production authentication, arbitrary network partitions, process restart/fleet debt, load/soak and release gates remain open. Delivery's capacity claim remains local_io.

### 14.10. Explicit debt recovery and tested outage boundary

This section describes the process-local recovery of the loopback test reader (`tests/postgres/reader.ts`). The packaged `PostgresSource` and `HttpSource` have no `reconcile()`: their per-process debt keeps readiness closed, or only the source with `failureScope: "source"` (§10.3), until the process is replaced, and durable debt in a coordinated fleet is cleared only by owner retirement with a verified runtime receipt and positive settlement proof (§10.7).

Retained PostgreSQL debt requires an infrastructure owner to reconcile it. Recovery MUST NOT release a lease because a timer elapsed or a socket/pool is locally empty. The local adapter exposes explicit reconcile() to its source/composition owner, with no public HTTP endpoint, background retry or business-SQL retry. It accepts recovery only when no source operations remain active, joins concurrent recovery calls, holds readiness/admission closed, and revalidates the owned database/role/RLS/version before any debt release. A failed verification client is destroyed.

Each retained PID/backend-start identity receives a bounded independent activity check. A confirmed absent backend permits exactly-once release of that lease; unavailable/unconfirmed checks retain it. One local pass has a monotonic two-second probe budget plus at most one in-flight bounded probe and the initial bounded verification. Remaining debt keeps readiness/admission closed and needs another explicit owner decision. This is process-local recovery, not durable fleet/restart ownership.

The third-stage harness executes guarded fast stop/start of only the owned test cluster while four native SQL operations sleep and 16 real HTTP root SELECTs wait on an observer-owned table lock. It proves 20 retained leases/readiness 503, no release on reconciliation while the DB is unavailable, no old application backends after restart, and verified recovery to zero debt/readiness 200 with successful B/C/D reads. A controlled fast shutdown rolls back transactions; it does not qualify packet loss/blackholes, abrupt server crash, broken-rollback transport faults, failover or application process death.

<a id="section-15"></a>

## 15. HTTP batch adapter

One allowlisted endpoint receives page IDs and minimal authorized context; never a client URL. DNS/TLS/connect/headers/body/decode/validation all consume the task deadline.

### 15.1. Capacity scope and cancellation

Declare cancellation=local_abort. Fetch/reader abort ends local waiting and initiates transport cleanup; it is not provider shutdown acknowledgement or proof of zero cost. Fetch defines client-side cancellation; the service's execution guarantee is a separate contract. [S06]

| capacityScope    | Capacity covers                                                       | Release / guarantee                                                                                                              |
| ---------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| local_io         | Local acquiring/running/draining HTTP operations/resources            | Release after proven local settlement/cleanup; remote outcome may remain unknown and provider concurrency/cost is not guaranteed |
| local_and_remote | Local operations plus potentially continuing remote work reservations | Requires verified remoteSettlement:bounded; transfer uncertain operations atomically to debt until confirmed/bounded settlement  |

The PRO reference delivery source uses `local_and_remote` with capacity 6 and root reserve 0 (§8.2, §10.1); `local_io` capacity 16 is the local comparison profile. Record `local_io` unknown outcomes in bounded final telemetry and pqe_http_remote_outcomes_unknown_total, not unbounded per-request records. They do not retain a local lease after proven cleanup. cleanupDone:released refers to local resources; separately report unknownRemoteOutcomes.

Strict registration supplies positive maxDurationMs/guardMs covering first possible dispatch through remote business settlement, including service admission/queues, network uncertainty, and clock skew. Local fetch timeout or an unsupported remaining-budget header is insufficient. Require service-side deadline/admission obligations and real adapter tests. Never transmit raw process monotonic time as a shared clock. Reject strict registration when assumptions are unverified.

Strict uncertainty retains debt; arbitrary timer expiry cannot clear it. Exhausted debt/quarantine stops admission. Restart/rolling deploy does not prove remote stop: preserve fleet ownership through confirmed draining/bounds or an external supervisor. Without that policy strict mode cannot release. Provider-wide concurrency/cost caps require provider-side admission, not just local pools.

Fix scope at registration and publish it in release metadata; never silently downgrade strict to local_io after failure. Deployment owners explicitly accept local_io uncertainty before enabling the source.

### 15.2. I/O and validation

Disable redirects; unexpected 3xx fails. An ordinary REST service is read through routes registered at startup: request values fill named places after encoding, never change host, method or route, and a 404 is the value `null` that the loader must accept explicitly. A GraphQL service is read through queries registered at startup: request values travel only as variables, mutations are refused at startup, and an error in the answer fails the call unless it asks for a partial answer, which then names the place and code of every error. Count decoded body bytes while reading and abort before parse on overflow. Do not retry 429/503; sanitize errors and update tested breaker policy. Invalid 200 schema or missing/extra/duplicate IDs invalidates the entire group. Per-ID business/error outcomes are allowed only inside a valid envelope. Body timeout maps to UPSTREAM_TIMEOUT; disconnect aborts owned fetch/reader. Consume within budget or cancel unread bodies; never leave orphan readers.

Use a supported smaller upstream deadline or cancel local waiting; trusted remaining-budget headers are capped by the receiver. Build destination/version from immutable context.authorized, never by re-resolving the raw ID. Validate current scope binding. Keep addresses/tokens out of logs and provider credentials server-side. A receiving service that returns per-ID protected data must authorize every ID; one whose answers for a destination it has authorized carry no per-ID tenant data needs no per-ID check. Bound in-flight calls and response memory independently of batch count.

### 15.3. Durable reference provider metadata

The PRO cooperative provider serializes durable metadata mutations before acquiring a database connection: one active mutation and at most 64 queued tasks. Terminal settlement/cancellation has priority over new dispatch metadata. Database owner-epoch checks and transactional row fencing remain mandatory; this application queue does not replace distributed authority or increase the two-connection provider pool.

A job's metadata reuses its existing absolute provider deadline plus settlement guard; separate cancellation controls use the configured provider duration bound. Recheck business expiry when queued dispatch metadata is granted: after business expiry a terminal rejection may be recorded within the existing guard, with no new business execution. Expired metadata grants perform no store call. An active mutation remains owned until its original store promise settles through commit/rollback; elapsed time never releases it. No business retry, SQL-timeout expansion or remote-bound expansion is introduced.

Cancellation validates the exact operation ID and client generation before accessing a job. For a matching local job, signal cancellation immediately and share at most one observer per existing bounded job. The observer waits for the original job promise outside metadata admission, under its first cancellation call's configured provider-duration deadline; later joins do not extend that deadline or the original job's settlement guard. A strictly validated terminal receipt with matching provider/operation identity and positive revision permits an acknowledgement without another durable cancellation mutation. A committed ready outcome that wins the race remains immutable. Unknown or definitively not-started completion may use the existing durable cancellation path within the observer's remaining original time; malformed or foreign completion fails closed. Nonlocal and foreign-generation requests retain the existing authenticated store/tombstone path, without signalling an unrelated job. No cancellation acknowledgement, observer expiry or transport closure proves physical settlement or releases debt.

Admission retains a separate provider-owner lock/fence statement, followed by a fresh READ COMMITTED statement that combines idempotency lookup, active-operation and journal-quota checks, insertion and journal-counter accounting. A cancellation tombstone committed while admission waits for the owner lock must be visible to that second statement. Validate the complete at-most-one-row result, owner and client identities, input hash, terminal rejection and exact counter effects before COMMIT. Existing operations remain replayable at journal capacity without granting business work or incrementing the counter. Missing, conflicting or malformed results roll back; no uncertain commit or rollback releases ownership.

Completion locks the provider identity and conditionally updates the owned running operation in one parameterized statement inside the existing transaction. The lock remains held through COMMIT. Verify provider ID, epoch, owner generation/runtime/container and operation ownership; a concurrent takeover cannot publish a stale result after a lock wait. Cancellation already recorded on the operation retains its cancelled outcome and null value. Validate the complete strict result batch, bounded to one row, before committing; missing, duplicate, malformed, foreign or nonterminal results roll back rather than manufacture a receipt. Worker/client generation remains distinct from provider-owner generation. Commit acknowledgement and uncertain rollback/transport outcomes retain the existing physical ownership and fail-closed rules.

Drain observes every original job, including definitive pre-dispatch rejection, before closing queued metadata admission. Unconfirmed store/business work remains charged as debt; service-bound violations also close readiness. Private JSON/Prometheus metrics expose bounded active/queued mutation counts. Quiescent checkpoints require both counts and active jobs to reach zero in addition to durable source settlement.

Private JSON diagnostics additionally expose cached transaction phases: checkout, BEGIN, work/validation, COMMIT, rollback and client release. Retain at most two active records, eight completed records, one maximum and one immutable first-overrun capture keyed by the existing operation hash. The first existing settlement-bound violation captures the transactions occupying metadata capacity, including an unrelated transaction when the affected operation is queued. This observation performs no SQL, timer, promise, admission or physical ownership action. Invalid/unavailable timing is explicitly counted and cannot change a transaction result, suppress a bound violation or release debt. SQL, credentials, request bodies and exception text never enter the cache; operation hashes remain private record fields rather than metric labels. These fields are absent from public query and provider capability/status DTOs.

The immutable first provider settlement violation also captures a fixed-size job timeline relative to request receipt: begin admission/dispatch/settlement, business start/settlement, terminal metadata queue/dispatch and observed logical stop. Nullable milestones and an explicit unavailable flag distinguish missing observation from a zero-duration phase. Validate ordering and reject milestones after the violation observation. The observer owns one removable abort listener, performs no I/O or scheduling, and cannot change cancellation, settlement, readiness or resource release. Historical private records without this optional timeline remain readable; public DTOs expose none of it.

<a id="section-16"></a>

## 16. Cancellation, cleanup, and graceful shutdown

Cancellation sources: disconnect, consumer return, root/total deadlines, write failure, draining, and defects. Group timeout cancels that group, not siblings or valid root. One execution controller owns child task controllers. signal.reason is internal. Clean timers/listeners/readers/leases in finally; observe all promises.

Logical finish starts cleanup immediately without waiting forever to construct partial complete. cleanupDone returns released/quarantined; quarantine is not successful source release and has separate telemetry/alerts. Released with a non-zero cancellationDebt means that closed sources own the remaining debt (§10.3). Never reuse quarantined resources. Strict scope retains remote debt; local_io records unknown outcomes after local cleanup. Unrecoverable local ownership stops admission, destroys owned damaged connections, and drains/restarts under bounded policy. Restart neither disables DB timeout nor clears strict HTTP debt.

Supervisor work belongs to the current process lifecycle; it does not enrich data or publish after complete.

Shutdown:

1. Readiness false; reject new requests before preparation I/O. Cancel preparation/execution queues. Abort active preparation and supervise cleanup.
2. Give admitted executions only their existing remaining budget.
3. At drain cutoff, stop starting roots and resolve optional pending with SERVER_SHUTDOWN.
4. Complete streams within write grace; close unreadable sockets.
5. Await bounded cleanup; close pools/agents after owned operations.
6. At hard deadline exit with unresolved/quarantined ownership recorded.

Deployment termination grace exceeds bounded ingress/execution+terminal write+cleanup+infrastructure margin, verified through shutdown/rolling-deploy E2E.

<a id="section-17"></a>

## 17. Browser SDK, reducer, and React integration

### 17.1. Layers

```text
request/fetch
  → bounded byte reader
  → NDJSON parser (unknown values)
  → operation runtime schema
  → protocol state validator
  → immutable reducer
  → subscribers / React adapter
```

The byte parser emits unknown values; runtime event schemas and cross-event protocol validation precede store mutation. Validate HTTP status/content type/protocol/query/expected groups/request ID/limits; a successful response without `X-PQE-Protocol-Version: 1` is refused before its body is read. Read pre-initial problem bodies with a cap. Never call response.json on NDJSON. Duplicate-key detection must run on raw JSON text before JSON.parse loses duplicates; an iterative bounded structural walk precedes recursive validation.

### 17.2. Client state

The state is split between the store, which owns runs, and the reducer, which owns one execution's events.

```text
StoreSnapshot:
  generation
  status: idle | running | complete | interrupted | cancelled | error | disposed
  execution: PublicSnapshot (reducer state below)
  previousData?: completed PublicSnapshot for display while connecting
  error: null | CANCELLED | CLIENT_DEADLINE | CLIENT_INTERRUPTED | PROTOCOL_ERROR | REJECTED | TRANSPORT_ERROR
  rejection: { status, code } with error REJECTED, otherwise null

Reducer state:
  phase: connecting | streaming | complete | interrupted
  initial, accepted patches, completion
  interruption: pending groups closed with CLIENT_INTERRUPTED (interrupted phase only)
```

An invalid event leaves the reducer state as it was and the store reports `PROTOCOL_ERROR`; a client budget overrun is `CLIENT_DEADLINE`. Cells contain wire terminal states or pending; after an interruption the pending groups are closed with the client-only `CLIENT_INTERRUPTED`. Never attribute a client failure to the upstream.

### 17.3. Reducer

Initial requires connecting phase, seq=0, unique IDs and expected query/groups; create fixed base/order/pending. Patch requires next seq, exact IDs, requested still-pending group; replace the group atomically. Complete must close all pending and match recomputed counts/status. EOF without complete preserves base/ready data and closes pending with client error. Invalid events abort and close pending as protocol error without applying partial invalid data. Reject events after complete.

### 17.4. Generations and cancellation

New filter/cursor/sort increments generation before aborting previous fetch. Check generation at callback application, including queued UI work. Each generation starts a fresh `execution` in the connecting phase. By default the old page clears immediately. Unmount releases fetch, readers, timers and subscriptions. A manual retry starts a new generation and request. There are no automatic retries or snapshot continuation.

A store keeps at most two transports open, counting those of aborted runs until their cleanup settles. If both are taken, the new run waits without a request and starts when one closes. A newer run replaces the waiting one, so at most one input waits and the last one is sent. `run(input, { delayMs })` also waits until the input has rested for that time; the default 0 sends at once. The replaced run is aborted immediately in both cases, and the snapshot says `running` while the new one waits. The client budget starts with `run` and includes the wait. Cancel, disposal, a newer run and the budget end a waiting run without a request. Each input is sent at most once.

With `previousData: true`, a store may expose its last completed `full` or `partial` execution, including a validated SSR seed, as `previousData` while connecting. Repeated replacements before the first accepted `initial` retain at most the same one immutable page. Drop it atomically on acceptance of `initial`, including an empty page. Also drop it on rejection, interruption, error, abort, deadline or disposal, independently of transport settlement. Only the current generation can change the displayed snapshot.

Label previous data as refreshing. Use the current execution alone for decisions, actions and pagination. A change of identity, tenant, authorization scope or endpoint requires a new store. This display option leaves protocol v1, the reducer and the serialized public snapshot unchanged.

### 17.5. React and SSR

The browser SDK provides a stable external store with explicit run, cancel and dispose ownership. React 18/19 use useSyncExternalStore. Owned-query hooks own cancellation and disposal; subscription-only hooks only release their subscription. Generations reject all stale callbacks, including fetch/body/notification callbacks. StrictMode setup/cleanup cycles must not leak requests, timers or subscriptions.

SSR executes the core directly inside bounded preparation and identity ownership. Serialize only a schema-validated public snapshot, with HTML-safe embedding performed by the host. Hydration creates a request-scoped store from that snapshot. A completed snapshot performs no automatic refetch. Explicit refresh creates a new generation and execution. No implicit SSR continuation, replay, resume or cross-request store is provided.

### 17.6. UX/accessibility

Explain optional errors as unavailable trustworthy data; do not rely on color alone. Aggregate screen-reader status rather than announcing every patch. Preserve focus, selection, and ordering. EOF/timeout removes skeletons. Unknown delivery is never free and pending fees cannot produce a checkout total.

<a id="section-18"></a>

## 18. Pagination and consistency

### 18.1. Keyset cursor

Use a versioned signed cursor bound to query/sort/normalized filters/tenant/price scope/currency/auth-scope version. pageSize is bound in v1; changing it restarts pagination.

```json
{
  "version": 1,
  "kid": "cursor-key-2026-10",
  "query": "products.list.v1",
  "scopeHash": "server-generated-scope-digest",
  "filtersHash": "server-generated-input-digest",
  "sort": "newest",
  "position": {
    "createdAt": "2026-10-25T10:20:30.123456Z",
    "id": "00000000-0000-4000-8000-000000000001"
  },
  "expiresAtUnixMs": 1792924530000
}
```

The example is not a valid token. Format: base64url(payloadBytes).base64url(HMAC-SHA-256(payloadBytes)). Use supported crypto, secret-manager keys with a separate purpose, constant-time same-length MAC comparison, and original bytes rather than client-reserialized JSON. Before decode bound length/charset/part count. Verify MAC, then schema/expiry/exact bindings: the MAC is tried against each key of the bounded keyring before any byte of the payload is decoded, and the payload's kid must name the key that verified it. kid selects only a bounded keyring; current/previous keys coexist for the 15-minute reference TTL. Return INVALID_CURSOR without revealing MAC details.

Signing is not encryption. Include no private address/email/access token. Root authorization remains mandatory. LIMIT requires deterministic ordering with a tie-breaker. [S18]

### 18.2. Between pages

A cursor is not a catalog snapshot. Insertions/deletions/sort-key changes can cause repeats/omissions. Exactly-once traversal of an immutable set requires a separate snapshot/materialized-result workflow. Never hold a DB transaction between user page navigations.

### 18.3. Between groups

Root/reviews may see different snapshots; delivery is outside the DB transaction. PostgreSQL Read Committed permits different snapshots across statements. [S19] Root is internally consistent for its read; enrichments are best-effort source observations. Even full complete is not a distributed snapshot or freshness promise.

If a product disappears after initial, keep the root card and allow optional unavailable. Strict screen-wide DB data must be materialized together; external values carry their own consistency scope. Checkout/reservation/stock/price fixation/payment require separately authorized transactional workflows. Ready/full does not authorize a charge or guarantee inventory.

<a id="section-19"></a>

## 19. Caching, freshness, and invalidation

v1 disables shared and whole-stream caching. Bounded execution-local memoization dies at disposal; errors never survive executions. Keys include query/loader/source version, normalized input, entity, tenant, principal/permission scope, price list, currency, locale, and relevant delivery context. Batch keys use canonical ID sets and return root order. Identical IDs across scopes are different keys.

Cached lookup/validation/encoding still consumes bounded CPU/memory/deadlines and cannot bypass budgets. Empty, negative, and error outcomes are distinct.

Materialized review aggregates/provider caches are domain sources with documented freshness. observedAt reflects known source observation, never cache read time substituted as freshness. v1 promises no stale-while-revalidate. Product/domain owner approves acceptable age; unknown age is explicitly no guarantee.

Future shared caching needs a separate ADR: scope-complete keys, bounded TTL/size, ACL/price invalidation, stampede/single-flight cancellation ownership, hit/stale/miss telemetry, and isolation tests. It cannot mutate already published root. This is intentionally excluded v1 scope, not an unfinished mandatory feature.

<a id="section-20"></a>

## 20. Security and multi-tenancy

| Threat                         | Required control and evidence                                    |
| ------------------------------ | ---------------------------------------------------------------- |
| Foreign product/context/cursor | Trusted scope, predicates, signed binding; cross-tenant tests    |
| SQL injection/dynamic ordering | Parameterized values and static variants; fuzz/review            |
| SSRF/redirects                 | Fixed service/image allowlists and scheme policy; redirect tests |
| Resource exhaustion            | Input/page/group/bytes/time/concurrency quotas; abuse/load tests |
| Prototype pollution            | Reject dangerous names, Map/own-property lookup, no deep merge   |
| Cache leaks                    | Request-local complete scopes; isolation suite                   |
| Raw error leaks                | Stable codes, redaction, error snapshots                         |
| XSS                            | Text rendering, no raw HTML, URL validation                      |
| Cursor replay                  | MAC, scope/filter binding, expiry/rotation tests                 |
| Observability leaks            | No secrets/PII in labels or raw logs; access/retention policy    |

Resource limits are security controls; OWASP explicitly identifies unrestricted consumption. [S20]

Tenant/principal come from verified session/token middleware, never public X-Tenant-Id. Authorize operation, group, price scope, and delivery context before root. Preparation has separate admission/source/call/deadline ownership. Pass validated immutable context.authorized; no global mutable context, repeated raw-ID resolution, or borrowed snapshots. Immediate revocation cannot retract published data; workflows requiring it need another model.

Use a read-only least-privilege DB role, tenant predicates in every business query, and SHOULD use RLS in multi-tenant tables. Owners/superusers/BYPASSRLS may bypass policies; check role ownership and FORCE ROW LEVEL SECURITY requirements. [S21] RLS does not replace scope tests.

Production user routes require TLS. Cookie-auth deployments define CSRF/Origin/SameSite policy even for reads because requests consume resources and contain private context. Credentialed CORS uses an explicit allowlist. Shared proxies never cache errors or private streams. Bound body/depth/key count before heavy validation. Explanations/debug tools require a separate operational authorization boundary.

The loopback comparison has a fixed identity and scenario controls. Keep it private.

<a id="section-21"></a>

## 21. Deployment and network path

```text
Browser → TLS ingress / reverse proxy → Node workers
                                      ├→ PostgreSQL / tested pooler
                                      └→ allowlisted delivery service
                    Node workers → telemetry collector
```

Requests are stateless between executions; no sticky session is required for new requests. A current stream belongs to one worker and cannot migrate/replay after failure. v1 has no persistent execution state.

### 21.1. Nginx example

TLS, upstream discovery, auth, and rate limiting belong to deployment.

```nginx
location ~ ^/v1/(?:query/ndjson|query/json|enrichment)$ {
    client_max_body_size 16k;
    proxy_pass http://pqe_backend;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_next_upstream off;
    proxy_connect_timeout 1s;
    proxy_read_timeout 5s;
    proxy_send_timeout 5s;
    send_timeout 5s;
    gzip off;
}
```

Nginx buffering is affected by proxy_buffering/X-Accel-Buffering and configuration. [S22] This does not prove CDN/WAF/frontend behavior. proxy_read_timeout is not the engine deadline. Configure header/body timeouts against slow upload; small upstream request-body buffering is allowed.

### 21.2. Routed proof

Hold delivery on a controllable latch. A real browser must receive/apply initial through the complete production-like path before the latch opens. Compare direct and routed paths, HTTP/1.1 and the deployed browser-facing HTTP/2/3 topology, compression, CDN/WAF, and frontend middleware. If buffering cannot be eliminated, do not enable progressive transport there. res.write alone proves no user-visible improvement.

The PRO reference qualification proxy uses browser-facing HTTP/2 with 128 concurrent streams and unchanged upstream HTTP/1.1, verified TLS and 256 Nginx connections. Performance runs require and record actual h2 negotiation before offering traffic. A real trusted-proxy case proves that a seventh response completes while six responses remain held; native HTTP/1.1 fallback remains verified. Earlier HTTP/1.1 comparison results retain their original topology binding. See the [transport/admission module report](evidence/pro/2026-11-12T21-59-47.197Z-performance-pg17-stress/admission-module-report.md) for failures, functional verification and remaining loaded gates.

Qualification observations retain bounded fixed network-failure categories for the three owned query routes and one first non-abort observation per browser page. They exclude raw browser errors, URLs, headers and bodies. These diagnostics never reclassify attempts or excuse original console/page errors. The [native observation proof](evidence/pro/2026-11-12T22-45-57.800Z-performance-pg18-stress/browser-network-module-report.md) captures a controlled HTTP/2 stream reset; it does not establish the cause of a historical unclassified browser failure.

### 21.3. Health/scaling

Liveness tests process viability, not optional provider health; avoid restart storms. Readiness reflects valid config, draining, and critical local ownership failures. Optional outage must not remove every replica: register an optional source with its own capacity and `failureScope: "source"` (§10.3), and alert on source debt, because readiness stays open. Scale with CPU/event-loop pressure, active streams, rejection/queue delay while respecting source fleet budgets. More replicas without pool-budget review can make saturation worse. Record application/image/config/protocol versions.

<a id="section-22"></a>

## 22. Observability

Use seconds for durations and bytes for sizes. Bounded label values only; no request/user/product/address IDs, cursor, raw URL, SQL, or exception text. Prometheus cardinality guidance applies. [S23]

The engine emits `execution_terminal` for the logical result. For each HTTP query or enrichment handle, `QueryServer` waits for both `finished` and `cleanupDone` before delivering one frozen `TerminalRecord` to the optional `Telemetry.terminal` observer. An explicit `QueryServerOptions.onTerminal` replaces that observer. Failure of the selected observer cannot trigger a second delivery or change cleanup. The record describes the first cleanup disposition, including quarantine. Late release produces no second terminal. Direct execution, SSR and HTTP requests without a handle produce no HTTP terminal record.

A host may mirror the same aggregates into OpenTelemetry: `BoundedTelemetry` accepts an optional exporter, and `openTelemetryMetrics(meter)` records each accepted aggregate on the host's own `Meter` with the same bounded attributes, using OpenTelemetry instrument names (no `_total` suffix; seconds and bytes as units). An exporter failure is counted and never reaches execution. The packages take no OpenTelemetry dependency.

A host may configure `EngineOptions.tracing` with `openTelemetryTracing({ tracer, context, trace })`. The adapter starts `pqe.execution` when the engine starts a request owner, under the host's active span if present. It ends the span at the first cleanup report with the execution mode, registered query name (or `unregistered`), logical outcome and cleanup disposition. Each budgeted source call has a `pqe.source.call` child span with the registered source name, task kind, logical outcome and bounded reason. The task closes any unfinished child span at its existing lifecycle boundary. A span end is an observation of the logical call or cleanup report. Physical settlement still requires the source's independent proof. The host SDK owns sampling, export and trace context propagation outside the engine. PQE adds no headers or runtime dependency and supplies no request, operation, tenant or principal identifiers to the tracer. A tracer failure never reaches execution. [S24]

The reference worker may emit one strict `worker_postgres_startup_failed` record with its bounded physical and/or PostgreSQL startup witness. A begin failure permits a null PostgreSQL witness; never invent an acquisition. Preserve the first failure before cleanup and keep identifiers in bounded internal records, never metric labels. The qualification owner captures only validated worker events and the controller's cached private diagnostics before teardown; raw process output, credentials, SQL and exception text are discarded. Diagnostic failures do not change dispatch, deadlines, settlement or retained reservations. Monotonic record fields use explicit millisecond names; exported duration metrics remain seconds.

The reference telemetry snapshot retains at most one validated first group source admission rejection for the worker lifetime, independently of its bounded recent-record rings. Its `firstGroupAdmissionRejection` contains only existing phase-record fields and distinguishes `source_queue` from `source_intent_ack`. Qualification observations explicitly identify worker scope and same-request or different-request correlation; an earlier worker record must not be presented as the current request's failure. This server-only record adds no metric labels, source calls, timers or resource grants and is never part of the public query envelope.

The private snapshot also retains one validated immutable `firstPreDispatchDebt` record across ring eviction. It identifies the exact operation and distinguishes unconfirmed begin from failed compensating settlement after a late known receipt. Optional authority facts contain only closed RPC/lookup outcome vocabularies and bounded durations. Bodies, SQL, URLs, messages, credentials and authorized context are excluded. Unknown failures retain null authority facts; known-not-started begin and successful late settlement produce no debt record. Qualification capture labels worker scope and same/different-request correlation explicitly. This observation changes no command, timeout, signal, retry, grant, debt-release or metric-label behavior and remains outside the public query envelope.

The reference worker serves an authenticated `GET /metrics/summary` for periodic qualification sampling. Authentication precedes snapshot construction. Its strict server-only projection preserves all retained 128 terminal request/root-duration observations, 32 phases, 32 source spans, first pre-dispatch debt and the process/resource/counter values used by existing gates. Redundant terminal fields and preparation/transport debug rings remain on the existing full `/metrics` route. The summary must fit 65,536 encoded bytes, depth 12, 4,096 keys and arrays of at most 200 items; an invalid or oversized snapshot fails rather than truncating observations or hiding violations. `/metrics` and `/metrics/prometheus` retain their existing contracts. Sampling adds no business calls, source connections, SQL, capacity grants or deadline changes.

The worker exposes the following metric set; label keys are the exact Prometheus label names. The query terminal histograms and counters come from the bounded telemetry collector (`src/telemetry/bounded.ts`); the resource gauges and source counters from the resource renderer (`src/telemetry/resources.ts`).

| Metric                                                                                   | Type      | Labels                        | Meaning                                                                  |
| ---------------------------------------------------------------------------------------- | --------- | ----------------------------- | ------------------------------------------------------------------------ |
| pqe_requests_total                                                                       | Counter   | query, outcome                | Terminal requests by bounded logical outcome                             |
| pqe_transport_terminals_total                                                            | Counter   | operation, transport, cleanup | Transport and cleanup dispositions per route                             |
| pqe_http_terminal_seconds                                                                | Histogram | operation                     | t0→transport terminal per route                                          |
| pqe_execution_initial_seconds                                                            | Histogram | operation                     | t0→validated root (initial ready)                                        |
| pqe_phase_seconds                                                                        | Histogram | stage                         | Duration of each lifecycle phase                                         |
| pqe_phase_observations_total                                                             | Counter   | stage, outcome                | Phase completions by bounded outcome                                     |
| pqe_phase_reasons_total                                                                  | Counter   | reason                        | Bounded failure, rejection and cancellation reasons                      |
| pqe_cell_results_total                                                                   | Counter   | outcome, reason               | Cell outcomes                                                            |
| pqe_source_phase_outcomes_total                                                          | Counter   | task, phase, outcome          | Source phase completions; physical debt is distinct from logical failure |
| pqe_source_dispatch_attempts_total                                                       | Counter   | task                          | Source dispatch attempts by task kind                                    |
| pqe_output_bytes_total                                                                   | Counter   | none                          | Writer-accepted bytes                                                    |
| pqe_publication_bytes_total                                                              | Counter   | none                          | Bytes accepted into the bounded event channel                            |
| pqe_writer_buffer_high_water_bytes                                                       | Gauge     | none                          | Highest observed writer buffer                                           |
| pqe_http_remote_outcomes_unknown_total                                                   | Counter   | none                          | Local-only uncertain HTTP outcomes, not active provider task count       |
| pqe_telemetry_rejected_total                                                             | Counter   | none                          | Telemetry records rejected by validation                                 |
| pqe_ready, pqe_draining                                                                  | Gauge     | none                          | Readiness and drain state                                                |
| pqe_preparations_active                                                                  | Gauge     | none                          | Preparation slots including transfer wait/cleanup                        |
| pqe_executions_active                                                                    | Gauge     | none                          | Logical executions                                                       |
| pqe_ownership_units, pqe_quarantine_units                                                | Gauge     | none                          | Retained ownership and bounded quarantine                                |
| pqe_reserved_memory_bytes                                                                | Gauge     | none                          | Reserved execution and preparation memory                                |
| pqe_source_operations_active                                                             | Gauge     | source, capacity_scope        | Acquiring/running/draining source operations                             |
| pqe_source_operations_queued                                                             | Gauge     | source, capacity_scope        | Queued source tasks                                                      |
| pqe_source_cancellation_debt                                                             | Gauge     | source, capacity_scope        | Charged physical debt                                                    |
| pqe_source_business_calls_total                                                          | Counter   | source, capacity_scope        | Business calls including preparation/root/group kind                     |
| pqe_db_control_statements_total                                                          | Counter   | source, capacity_scope        | BEGIN/SET/COMMIT/ROLLBACK                                                |
| pqe_source_remote_outcomes_unknown_total                                                 | Counter   | source, capacity_scope        | Unknown remote outcomes per source                                       |
| pqe_process_rss_bytes, pqe_process_heap_used_bytes, pqe_process_event_loop_delay_seconds | Gauge     | none                          | Process memory and event-loop p99                                        |

Earlier revisions named separate phase metrics. They map to `pqe_phase_seconds{stage}` and `pqe_phase_observations_total{stage,outcome}` as follows: preparation_seconds → `preparation` (with `preparation_admission`, `preparation_envelope`, `preparation_identity`); admission_wait_seconds → `execution_admission`; source_queue_seconds → `source_queue`; pool_acquire_seconds → `source_reservation`; loader_seconds → `loader`; initial_enqueue_seconds → `initial_enqueue`; initial_write_seconds → `initial_write`; cancellation_cleanup_seconds → `cancellation_cleanup`; late_results_total → `late_cleanup`; protocol_errors_total → `protocol_fault`; client_interruptions_total → `interruption`; group_results_total → `group_outcome`. Protocol faults are server-side observations; the browser SDK emits no metrics. The control and provider processes expose their own `pqe_control_*`, `pqe_provider_*` and `pqe_component_*` series on their protected listeners.

Proposed short-operation buckets: .005,.01,.025,.05,.1,.2,.4,.8,1.5,3,5 seconds. Cleanup/source metrics may need other ranges; fix buckets before experiments.

Browser measures fetchStart→initialParsed/firstCardsCommit/completeParsed. DOM/React commit is not paint; images have separate metrics. Never subtract clocks across server/browser; correlate only by IDs. Missing best-effort client telemetry is not success.

```text
HTTP POST /v1/query/ndjson
  pqe.prepare
  pqe.admission
  pqe.root
    source.acquire
    db.operation
  pqe.group.reviews
  pqe.group.delivery
  pqe.transport
  pqe.cleanup
```

End spans once; preserve cleanup beyond logical response using child/linked spans. [S24] Attributes contain bounded query/source/task/outcome/error, not personal data. One final structured request record includes versions, phases, root count, groups, outcome, preparation/business/control call cost, bytes, cancellation, cleanup, declared scope, and unknown outcomes. Never log authorized DTO/provider token. Sampling must not hide security/protocol faults.

Dashboards show first/full latency, base availability, completeness/skip/interruption, offered/admitted load, queue/acquisition wait, occupied/debt resources, heap/RSS, and cleanup together.

<a id="section-23"></a>

## 23. SLIs, provisional SLOs, and benefit criteria

Base availability: fraction of valid authorized requests with correct initial; own overload/503/root timeout count as failures. Enrichment completeness: full completes among requests selecting groups; unavailable is a handled business outcome measured separately, error/skipped is incomplete. Transport integrity: initial-bearing streams with valid complete/no corruption; HTTP 200 alone is insufficient. Time-to-useful-page is real useful cards, not headers/skeletons.

Separate invalid/auth 4xx. Exclude explicit user-navigation cancellation only under a documented policy, and report rate/time-to-cancel. Never remove all slow aborts to improve latency artificially.

| Pilot target                                                         | Provisional value                               |
| -------------------------------------------------------------------- | ----------------------------------------------- |
| Base availability                                                    | ≥99.9% over 30 days for agreed traffic envelope |
| initial_ready p95                                                    | ≤200 ms nominal reference load                  |
| Root acceptance / total acceptance                                   | 800 / 1500 ms from t0                           |
| Full enrichment with healthy sources                                 | ≥99%                                            |
| Cross-tenant leaks / configured cap violations / release-suite leaks | 0, unconditional blockers                       |

These are hypotheses requiring baseline/approval, not achieved results. Define replicas/workers/CPU/memory/DB/dataset/query mix/cache/offered load before canary.

### 23.1. Comparative go/no-go

Compare the same optimized loaders B versus C. Proposed benefit: improve client first-useful-page p95 by ≥20% or ≥100 ms in a predefined slow-optional-source scenario. Guardrails: root p95 regression≤5%+5 ms, full p95≤5%+10 ms, CPU/request≤10%, failure/skip increase≤0.5 percentage point under equal load. Change thresholds only before results with written rationale.

C versus D is mandatory for architecture sign-off. Predefine acceptable first/full latency differences, CPU/memory/calls, and maintenance cost. C beating B is insufficient by itself. If D satisfies product/resource goals and C has no measured additional advantage under the chosen criterion, a separate runtime/SDK needs written justification; two requests remain a valid final architecture. No benefit overrides isolation/resource/protocol invariants.

<a id="section-24"></a>

## 24. Capacity model and performance experiment

### 24.1. Estimates

Stable average active streams≈arrivalRate×meanLifetime. Example 200 RPS×0.6 s≈120 streams, not a capacity claim. Average DB connections≈requestRate×sum(loader connection hold time), including transaction controls, not only SELECT.

Two loaders each doing BEGIN+SET+SELECT+COMMIT mean 2 business+6 control statements/request. At hypothetical 200 RPS: 400 business+1200 control statements/s. Add authorization business/control/hold cost separately. D includes both HTTP/auth boundaries and repeated context/access validation; simpler transport need not cost less at the sources.

### 24.2. Fleet

```text
DB connections potential = Σ(active + surge + draining instances)
                           × workers per instance
                           × dedicated pool max
                           + other application pools
                           + operational reserve
```

Compare allocated backend budgets, not only max_connections. Example: 13 active/surge/draining instances×2 workers×20 connections=520 before other pools/reserves. Review HPA maximum and rolling surge.

Apply §12.2 per engine. The reference 128 MiB budget and copy factor of two reserve 1,310,720 bytes per envelope and 5,242,880 bytes during authorization. At most 32 envelopes or 25 authorizations fit in isolation. With 50 rows, four selected groups and the reference value sizes the snapshot allows 66,512 nodes and 17,256 keys. The execution charge includes the snapshot allowance, the channel buffer, two event buffers and 32 KiB of control metadata. Aggregate delivery adds two response buffers. The resulting 21,627,904 bytes per stream or 22,676,480 bytes per aggregate allow six streams or five aggregates, even with 128 execution slots.

One request owns a single reservation that changes size. For identical requests entering an otherwise idle engine one at a time, let B be the budget, E the execution charge and P the largest charge across the three phases. Holding n executions requires `(n - 1) × E + P ≤ B` at the last admission and n available execution slots. Overlapping preparations, different plans, quarantine and other resource gates can further reduce concurrency. Measure heap and RSS separately with headroom for drivers, sockets and the runtime before choosing container limits.

The executed local fleet profile (§25.9) reserves at most three whole generations, each with business/source max 6, cancel transports max 6 and settlement probes max 1. One coordinator plus eight operational/observer connections yields 18 business units, 30 authenticated units including reserve, and a conservative 48 including transient cancellation transports against server max_connections 64. Running, draining and orphan generations all count; there is no surge slot. CancelRequest sockets and pg_stat_activity backend counts are different measurements. Standalone pool-20 processes are outside this admitted profile. Production must enforce its own total allocation across all checkouts, pools, services, surge and controllers.

### 24.3. Four controls

| Variant | Purpose                                                            |
| ------- | ------------------------------------------------------------------ |
| A       | Existing endpoint baseline, when one exists                        |
| B       | Same optimized loaders, one final JSON                             |
| C       | Same plan, progressive NDJSON                                      |
| D       | Root JSON, then independent authorized enrichment JSON by page IDs |

Use identical data/scopes/filters/page sizes/source distributions, cold/warm runs, and one routed path. Most tests use controllable latency/error simulation; separately qualify a real provider. A new project without an existing endpoint reports A as unavailable, not measured.

D's first response contains the same root/pageInfo. Its second sends bounded unique IDs from the displayed page and selected groups. Do not repeat root search/pagination or change membership/order. Recheck every ID's access, tenant/price/currency scope, and delivery context. IDs are not permission. A short-lived signed page token MAY bind metadata without persisted execution state but cannot replace current authorization. Lost access returns unavailable/error without disclosure.

D is a new independently authorized operation, not replay/fallback. Give it a new request identity but keep the first page's client generation; cancel both on navigation and reject old callbacks. D endpoints belong to the benchmark/reference example, not mandatory public PQE API.

B/C/D share one client end-to-end budget from the first fetch; D never restarts that budget. Include second boundary/auth/context cost in latency/calls. Compare first useful page, full completion, completeness, CPU, peak memory, source hold time, calls, and abort/slow-reader behavior. Root-only D makes one request. Predefine network-latency profiles and never slow only one variant artificially.

### 24.4. Load design

Test fast sources, 500–1200 ms optional source, slow root, overload, tenant skew, 30% abort, slow readers, malformed/reset/5xx upstream, DB locks/pool saturation, and rolling deploy/SIGTERM. Require bounded queues/resources/debt and explicit local-only unknown outcomes.

Use steps around measured nominal, ≥3 repeat runs per step, and ≥2 h soak. Publish counts and confidence/variability; a percentile from ten samples is not qualification. Use open-loop offered load for overload so arrivals do not drop as the service slows. Measure generator limits and offered/admitted/completed/rejected counts.

At the first unexpected outcome or another irreversible acceptance failure, stop new offers and preserve a failed-window checkpoint with completed-window references, original bindings, offered/attempted/outcome counts and the first failure. Join accepted attempts and required observers under their original deadlines before physical cleanup; checkpointing never proves settlement or releases uncertain capacity. Expected cancellation and declared stress admission outcomes keep their existing classifications. A failed partial window never qualifies a duration or comparison gate.

During stabilization, repair the failed/affected scenarios and continue pending scenarios through the existing scoped runners, retaining earlier evidence with its exact applicability. The complete final qualification starts from the beginning only after stabilization; its passing candidate retains every original workload, threshold and resource requirement. A final soak remains one uninterrupted declared interval; failed intervals cannot be stitched together. The [development workflow](development-workflow.md#failures-diagnostics-and-reruns) owns the checkpoint and rerun cadence.

<a id="section-25"></a>

## 25. Test strategy

### 25.1. Deterministic unit tests

Inject clock and timers together. Use controlled promises/latches for ordering, not sleep-based guesses.

| ID   | Scenario                              | Required outcome                                          |
| ---- | ------------------------------------- | --------------------------------------------------------- |
| U-01 | Root ready at 20 ms                   | Initial does not wait for target                          |
| U-02 | After target, before root deadline    | Initial and target miss                                   |
| U-03 | At/after root deadline                | No initial, root timeout                                  |
| U-04 | Delivery held on latch                | Initial available first                                   |
| U-05 | Reviews finishes after delivery       | Publication in readiness order                            |
| U-06 | Empty root                            | No optional calls, initial+full complete                  |
| U-07 | No defer                              | Root only, zero requested cells                           |
| U-08 | Invalid group IDs/schema              | No partially applied batch                                |
| U-09 | Deadline/resolve race                 | One deterministic terminal outcome                        |
| U-10 | Early iterator return                 | Cancel every owned operation                              |
| U-11 | Missing memory reservation            | No hidden start or cap overflow                           |
| U-12 | Config changes during execution       | Immutable policy snapshot                                 |
| U-13 | Late success                          | No post-terminal patch                                    |
| U-14 | Simultaneous readiness                | Contiguous unique seq                                     |
| U-15 | Valid authorized context              | Same immutable snapshot in loaders; no token in wire/logs |
| U-16 | Invalid/foreign/mismatched context    | Pre-initial failure; no root/group calls or repair lookup |
| U-17 | Preparation saturation                | Reject before body/auth I/O                               |
| U-18 | Timeout/disconnect during preparation | Hold accounted slot/lease; ignore late context            |
| U-19 | Preparation→execution handoff race    | Exactly one retained-memory owner                         |
| U-20 | Tenant skew/untrusted header          | Shared cap and verified-identity quotas                   |
| U-21 | Long groups requested before a short  | Short one starts first and keeps its budget               |

### 25.2. Protocol/property tests

Generate valid and invalid per-cell combinations and complete summaries. Mutate request/query/version, event order, duplicate/gap seq, repeated/unrequested groups, duplicate/missing/extra IDs, root mutation, unresolved pending, counts, full-with-error, oversized events, invalid UTF-8/BOM, truncated/missing LF, and events after complete. Reject duplicate raw JSON keys before parsing.

Split fixtures at every byte boundary, one-byte chunks, and randomized partitions including Unicode/emoji, CRLF, and multiple events/chunk. Invalid patches must not partly mutate the store.

### 25.3. Real PostgreSQL integration

Pinned PostgreSQL/pg matrix: pg_sleep beyond budget, saturated acquisition, late-client release exactly once, lock wait timeout, cancel/completion race without cross-request cancellation, transaction-local scope/timeout nonleakage, broken rollback network, pool/lease/debt settlement, keyset ties/microseconds, RLS/tenant/price/currency isolation. A test-only privileged observer checks remote query/transaction state; pool-idle alone proves too little.

### 25.4. Browser/proxy/UI

Use real deployed routes in Chromium plus at least one other supported engine. Cover latch ordering through proxy, filter generation/unmount, flaky/reset/delayed bodies, slow readers, client timeout, missing complete, navigation/BFCache scope, double-fetch behavior, focus/order, skeleton cleanup, injection, and chosen SSR hydration. Mock fetch alone is insufficient.

The rc12 reference composition explicitly selects the locally patched Chromium 156.0.8078.4 revision `f842f52ef39fd97b449eb27cff414bf05a98ddce`, with complete bundle inventory SHA-256 `501d3834b821e9ec73b0ff56fa1e820645541b7d61622ae570b0990dd426216f`. The [artifact verification report](evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/chromium-candidate-verification-report.md) separates construction/native/causal proof, maintained browser integration and remaining full acceptance. Qualification must verify the entire bundle and its pinned proof before traffic and after joined browser work under exact owner custody; journals and final receipts bind the artifact, not just its version string. A failed or uncertain browser child retains its parent guard; a missing expected parent guard is never replaced by a new standalone lock. Preserve separate TLS trust scopes and WebKit coverage. This composition makes no stock-Chromium support claim and does not substitute for the original performance or soak gates.

### 25.5. Ownership/leak testing

Repeat success/abort/deadline/error/shutdown paths. Compare listeners/timers/clients/tasks/sockets and post-GC heap trend to baseline. Block the event loop and reject late results. Independently count actual source operations/preparation slots within the declared scope rather than trusting implementation counters.

### 25.6. HTTP scopes and D

A simulator independently controls remote work and client disconnect/settlement. local_io abort releases only local capacity and records unknown remote outcome while remote work remains observable. Strict mode retains debt until confirmed/verified bounded settlement, rejects unqualified registration, respects guard, releases once, and preserves fleet ownership across restart/rollout. No automatic scope downgrade.

D tests bounded unique IDs, reauthorization, foreign tenant/price scope, access revocation/deletion between requests, no repeated root selection, generation safety, root-only single request, shared end-to-end budget, and both boundary/auth costs. Authored scenarios are requirements, not executed evidence.

### 25.7. Executed local load/fault envelope

Eight local scenarios are implemented in tests/resilience and reported in [evidence/resilience/report.md](evidence/resilience/report.md), with raw per-request observations. They cover 64 native admissions into a four-connection pool/20-operation source gate; 120 observed-running SQL cancellations; 360 scheduled arrivals at 120/s for each B/C/D variant with a common 1500 ms budget; 360 slow-provider arrivals with explicit optional overload; 128 HTTP stream aborts; eight paused and eight disconnected query readers; actual TCP write-idle/reset cleanup; and the PostgreSQL outage/reconciliation boundary in §14.10.

The harness owns an isolated Nginx/app/source port range, a separate writer-probe port and private run lock, and restores its stopped cluster in teardown. Existing database/browser suites and the preview must be stopped while it runs. Assertions independently inspect server activity and final owned database backends, local leases/debt/waiters, writer listeners, post-teardown TCP resources, unhandled rejections and listener warnings.

Valid small query responses may fit entirely in kernel/proxy buffers even when clients pause. Their routed pause/disconnect proof is separate from a direct writer component probe that pads up to 8 MiB, with one 64 KiB write outstanding, to establish a real TCP drain stall. That synthetic probe does not enlarge any query/response limit or claim the production query DTO hit the same stall. The production writer and its 250 ms idle bound are reused unchanged.

Record offered/admitted/partial/rejected/dropped traffic and scheduling lag; never hide generator queues or reset D's budget. These are short single-host envelopes with a combined in-process load generator/application. Sampled CPU/memory, event-loop and post-GC/quiescent observations do not close sustainable capacity, isolated CPU/request, hard peak-memory, representative fleet load or long-soak leak gates. B/C/D cohort order is fixed for stress checks; the separate rotating sequential browser experiment remains the comparative timing evidence.

### 25.8. Isolated local soak profile and evidence rules

The local soak harness separates the application/simulator Node process from its load generator, privileged test-only observer and artifact writers. Application diagnostics are read-only composition methods over existing status/ownership counters and process metrics, transported on an owned IPC channel; no public metric/GC/fault endpoint is added. Real Nginx, PostgreSQL, protocol parsing and source adapters remain in the measured route.

The full profile offers equal B/C/D at 30 logical queries/s for six five-minute active cycles, after two-minute warmup. Main target is 54,000 attempts. Thirty percent have deterministic cancellation intent at 100 ms, balanced per variant; record actual firing/cancelled outcome or early completion separately. D shares the original 1500 ms budget across both requests. Generator capacity is 64; unexpected errors/rejections, cap drops or scheduling lag over 200 ms fail rather than becoming a hidden queue/catch-up burst. Delivery stays the same 600 ms HTTP simulator with explicit local_io guarantees.

Fix thresholds and source hashes before traffic: application RSS high-water at most 768 MiB, sampled heap used at most 384 MiB, post-warmup retained-heap final drift at most 16 MiB and OLS slope at most 0.5 MiB per main active minute. The child uses a separate 512 MiB V8 old-space guard. Natural GC runs during active traffic; forced GC is permitted only after independently settled checkpoints, outside offered-load time. Every five minutes, original work must settle within ten seconds, followed by twelve seconds quiescence for connection idle/keepalive expiry before retained-heap measurement. Timers never authorize early lease/debt release.

Five-second one-in-flight observations record child RSS/heap/external/ArrayBuffer metrics, process RSS high-water/CPU, event-loop delay, app/source sockets, source counters and independently observed pg_stat_activity. Parent/generator memory is separate. Any unexpected PostgreSQL debt or unhealthy source, persistent idle transaction, unhandled rejection, listener warning, resource/evidence/source drift or failed cleanup fails the run. Reconciliation is not invoked to clear anomalies. Checkpoints require zero requests/active source/gates/quarantine, remote simulator work, pool/waiters, accepted sockets and observed app DB backends; four observed-running native SQL cancellations and next-tenant reads supply periodic physical-cleanup witnesses. Final teardown requires natural process exit, zero owned TCP resources/backends and released run lock.

Each run preserves its manifest, raw request/telemetry JSONL, CSV, phase/checkpoint/result/analysis JSON and English report/charts in its own folder. Smoke is always preflight and never full-soak evidence. See the [predeclared plan](soak-plan.md) and [implementation status](implementation-status.md) for actual completed scope. A finite 30-minute local envelope with explicit pauses is not multi-day leak proof, representative large-data/fleet capacity, durable debt across process death or production SLO/release approval.

The executed 26 October 2026 run passed this declared profile: 54,000 main attempts, 402 observations, seven settled checkpoints, zero PostgreSQL debt and final owned backends, retained heap +0.64 MiB with 0.0179 MiB/min slope. Full/partial/cancelled outcomes and post-run reporting review are recorded separately in the [English soak report](evidence/soak/report.md). This closes only the stated local cyclic envelope.

### 25.9. Local multi-instance admission, restart and debt

The local qualification composition runs two, then three separate application/simulator processes behind real Nginx against the same guarded PostgreSQL database. Use the §24.2 six-unit profile, not three copies of the standalone twenty-connection configuration. Pure Query Execution schemas own generation identity/reservation invariants; Catalog infrastructure owns journal persistence and database observation, while server composition owns process/shutdown orchestration. Domain/application dependencies still point inward.

Before a child can connect, an external coordinator durably reserves the entire generation and binds its UUID namespace once to the waiting OS PID. Use one canonical cluster-bound journal across evidence runs, a single local owner record and PostgreSQL session advisory lock. Validate strict journal identity/state and fsync the private temporary file, atomically rename it, then fsync its directory before acknowledging a revision. An occupied/fourth slot, foreign/corrupt journal, duplicate writer or uncertain ownership fails closed. A new run path must never silently reset debt. Local coordinator crash recovery is specified separately in §25.10; distributed admission remains open.

Keep the whole generation reservation through running, draining and orphan states. A diagnostic localDebt value is not permission to reduce that reserve. Before retirement, independently confirm the recorded OS PID is gone, explicitly mark the generation exited, then require positive PostgreSQL absence of both unique business and settlement application_name namespaces. Unavailable or ambiguous observation retains capacity. Timers, local pool/socket destruction, process death and a fresh in-memory Map do not prove remote settlement. Reload the same journal on coordinator restart; never reuse a generation UUID. An unclaimed reservation can only be explicitly abandoned while still unclaimed and after positive database absence.

Shutdown first closes readiness/admission and new listeners, allows accepted work during the default 1500 ms drain, then aborts owned operations; a 5000 ms timer destroys remaining transports. Wait for request-handler finally blocks and active physical source cleanup before ending pools. Preserve unresolved generation debt outside the dying process. Successful default drain and an explicit test-only 150 ms cancellation branch are separate witnesses; the latter resolves pending cells with partial/server_shutdown before the normal optional deadline. Destructive hard cutoff and arbitrary nonsettling adapters require additional evidence.

The routing owner removes a target before signaling it. One fresh-config Nginx response does not fence every old proxy worker/connection. The local harness independently waits for the previously observed owned workers to exit before application SIGTERM, then tests an accepted latched request through the current direct route while shared survivor traffic continues. Do not convert this local process barrier into a production load-balancer deregistration guarantee.

The executed profile includes five simultaneous waves of 18 independently observed waiting SQL operations (90 cancellations), 120 HTTP cancellations with explicit local_io remote work, default/cutoff graceful stops and a worker SIGKILL while an identity-verified PostgreSQL backend is stopped. A separate watchdog attempts guarded SIGCONT on a 15-second deadline or parent disconnect. The source retains debt=1/readiness=503; the external journal retains six units across a graceful coordinator process restart. Slot reuse remains denied until the old backend disappears and explicit reconciliation releases it. Recovery B/C/D then succeeds under a new generation. No cluster shutdown, data reset or public fault endpoint is part of this profile.

Preserve source/profile manifests, all failed runs, 100 ms one-in-flight observations, before/reloaded/orphan/final journals, child logs and English raw/report/audit artifacts. The [local fleet report](evidence/fleet/report.md) and [ADR 002](adr/002-local-fleet-reservations.md) define completed scope. The fifth-stage run did not exercise coordinator SIGKILL; §25.10 adds that separate local qualification. Split brain across hosts, power loss, cross-host fencing, per-operation durable debt, rolling surge and production fleet capacity remain open. The earlier soak remains bound to its own source manifest; it does not qualify these new lifecycle changes for 30 minutes.

### 25.10. Coordinator SIGKILL recovery and writer fencing

Recover a stale local owner only through an explicit trusted recoverStaleOwner request. Preserve the same cluster/fleet journal and every existing generation reservation. First validate the guarded database/role and acquire its session advisory lock without waiting or retrying. A second healthy candidate fails immediately. Up to two test contenders consume connections from the existing eight-unit operations reserve; the 18 business/48 conservative/64 server envelope is unchanged.

Before any canonical owner/journal mutation, atomically publish a complete private writer intent containing PID, unique token, cluster/fleet identity and creation time. Fsync a temporary file, create its immutable token path with an exclusive hard link, then fsync the directory. Each candidate publishes before scanning other intents. A live or uncertain other process blocks takeover even if its PostgreSQL session has disappeared. No heartbeat/age/timeout proves process death. A candidate that loses its session cannot continue mutation; its live intent also fences pending local filesystem work from a replacement. PID reuse fails closed. This is a single-host process model.

Validate bounded no-follow owner/journal files, exact identities and complete schemas. A missing journal with prior authority must never be initialized as empty, including with initialize=true. Corrupt/foreign/ambiguous authority fails closed. A complete dead legacy directory owner can migrate to an atomic version-2 owner file while retaining its old record; the generation journal stays version 1. Generate a fresh owner token, revalidate the same session lock and file identities around each serialized mutation, and remove only demonstrably dead or self-owned intent records. Close fences new work and drains accepted filesystem operations before releasing authority.

A crash before atomic journal rename leaves the previous revision authoritative. A crash after rename/fsync but before acknowledgement retains the new conservative reservation. Do not replay an unpublished temporary file, infer acknowledgement from a client error, or clear capacity on startup. Any uncertain persistence failure permanently fences that cached writer, since its in-memory revision may now be behind durable state. An explicit recovery reads the committed journal before admitting more work. This error path is tested with a trusted injected checkpoint failure after durable rename; actual disk-full/power-loss behavior is not qualified.

The local suite exercises a healthy live owner, an admitted owner whose PostgreSQL session is terminated, a pre-publication live writer after session loss, two simultaneous recovery contenders, coordinator SIGKILL before/after journal rename and after owner publication/before readiness, missing/corrupt metadata refusal and legacy migration. A real stopped business backend creates source debt=1/readiness=503; all six generation units survive coordinator SIGKILL while the worker is alive and another coordinator SIGKILL after worker death. Retirement stays blocked while the old backend exists; only explicit OS-exit plus positive database absence permits 18→12→18 under a new worker generation. A separate guarded resume watchdog remains mandatory.

Preserve every run, source/criteria manifest, barrier location, owner/token/PID transitions, journal snapshots, child exits, PostgreSQL observations and English result/report/audit. The 100 ms monitor is one-in-flight and explicitly pauses only for the owned missing-journal fixture; assertions independently preserve its exact backup and full budget. No schema migration, cluster shutdown, public recovery endpoint, elapsed-time debt release or automatic business retry is introduced. See [ADR 003](adr/003-coordinator-crash-recovery.md) and the [coordinator recovery report](evidence/coordinator-recovery/report.md).

This closes controlled local coordinator process-crash recovery. Distributed consensus/HA, host reboot and PID namespaces, power loss, database failover, adversarial filesystem tampering, per-operation durable debt and production fleet capacity remain open. Earlier soak and fleet evidence remain bound to their own manifests.

<a id="section-26"></a>

## 26. Operational runbooks

| Symptom                       | Investigation/action                                                                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slow initial                  | Preparation/admission→source queue/pool→root SQL→event-loop delay. Compare equal cohorts/config. Disable optional DB work if it regresses root; never grow pools without DB budget |
| Fast initial, poor full rate  | Separate group/upstream timeout, 5xx, breaker, overload; review budgets/fan-out/provider size limits. Disable one group/rollback adapter, never fabricate ready values             |
| Memory growth                 | Correlate streams/bytes/materialization/slow clients; inspect drain, readers, promises, debt. Reduce admission, drain/rollback, diagnose before restart                            |
| Pool exhausted after abort    | Inspect late acquisition, aborted transactions, cancel/quarantine; stop scaling out; inspect owned activity; never mass-cancel unrelated sessions                                  |
| Preparation-only failures     | Inspect slots, authorizer waits/cleanup, ownership transfer; HTTP unknown remote work is not proof of locally occupied slots                                                       |
| Everything arrives at end     | Compare server enqueue/write versus browser parse; latch-test each hop/compression/buffering; use aggregated transport until proven                                                |
| Protocol errors after release | Compare server/client/query/protocol/config versions, stop canary/rollback compatibility; never loosen validation                                                                  |
| Suspected isolation leak      | Disable affected route/operation, preserve minimal protected evidence, inspect scope/cursor/RLS/memoization; reenable after fix, isolation suite, independent review               |

Alerts: any confirmed isolation issue triggers incident/kill switch; protocol faults pause rollout; growing strict debt drains/investigates the source; availability burn triggers root/admission/regression review; partial/heap growth triggers targeted source/resource diagnosis. Define paging thresholds/burn windows from approved SLO and traffic, avoiding low-volume restart noise. Strict HTTP debt survives restart until settlement policy permits release.

<a id="section-27"></a>

## 27. Versioning, rollout, and rollback

Protocol major is the stream envelope/state machine. Query ID versions domain schemas/meaning. Package semver versions server/client APIs and implementation. Document revision is a separate editorial/design version.

Strict unknown-key schemas mean a new field, event, enum, group, or nullability is not automatically compatible, even if described as optional. Coordinate new protocol/query contracts or receiving-client updates first.

v1.1 changed server authorize to Promise<A>, QueryDefinition's fourth A parameter, TaskContext<A>, preparation configuration, and discriminated source capabilities. v1.2 uses English and makes DDD boundaries explicit. v1.3 records local PostgreSQL evidence; v1.4 adds owner-driven debt recovery/local faults; v1.5 defines isolated local soak gates; v1.6 adds the local three-generation budget, graceful shutdown and durable generation-debt qualification; v1.7 adds explicit local coordinator crash recovery and strict maintained-source quality gates. These revisions do not change wire/library reference contracts, protocolVersion=1 or products.list.v1 event shapes. Existing server implementations must adapt the v1.1 library API.

The earlier v0.1 contracts are incompatible: atomic group patch, duplicate-seq rejection, pendingResolution, checked summaries, logical/physical lifecycle, reservations, fleet quotas, and shutdown apply. Isolate old endpoints/versions; publish fixtures and compatibility matrix together.

Rollout: existing baseline A when available and B/C/D control→offline contracts/adapter/security tests→production-like routed/load/soak/shutdown→internal cohort→1% canary→10%→50%→100%. Each stage holds for representative volume/time and SLO/cost approval. Percentages are proposals, not a schedule. Avoid broad shadow calls to real DB/paid providers; use sanitized fixtures or strictly bounded samples.

Flags: operation/progressive transport/reviews/delivery/query-version cohort. Freeze config per execution; changes affect new requests, while safety kill switch MAY cancel active ones. Client transport selection occurs before fetch. Rollback sends new traffic to the proven path without converting active streams or destructively reverting domain/index schema.

Immediate rollback for any isolation/resource/protocol violation, uncontrolled memory/debt, or approved root-availability regression. A single optional-provider outage may warrant disabling only that group.

<a id="section-28"></a>

## 28. Repository and build requirements

The implementation uses DDD modules in one private package rather than separate publishable packages. Current layout:

```text
src/
  execution/           # Query Execution: generic engine, admission, lifecycle, sources
    domain/            # Query model, JSON structure bounds, physical budgets, input text bounds
    application/       # Engine, owners, ports, source facades, coordination service
    infrastructure/    # PostgreSQL and HTTP sources, coordination store/client, identity
    presentation/      # Node QueryServer, control server, NDJSON encoder, problem documents
  catalog/             # Catalog context: registered query, SQL variants, delivery codec
  work-items/          # Work Items context: registered query and SQL variants
  reference/           # Reference worker composition, metrics summary, reference UI
  reference-control/   # Reference control composition
  reference-provider/  # Reference Delivery Provider: cooperative provider, store, HTTPS server
  protocol/            # Public schemas, problem codes, byte framing, reducers, snapshots
  browser/             # QueryStore, fetch and comparison transports
  react/               # useQueryStore and useOwnedQuery
  telemetry/           # Bounded collector, phase schema, resource renderer
  shared/
    application/       # Bounded JSON decoder and cursor port
    infrastructure/    # Signed cursors, private metrics/configuration, database and startup diagnostics
  exports/             # The package entries (§7.5)
tests/delivery/        # Loopback comparison using the registered query engine
infra/                 # Nginx route template, local test schema and reference UI page
ops/                   # Container, CI and observability definitions
scripts/               # Build, packaging, qualification and benchmarks
tests/                 # Fast, PostgreSQL, browser, qualification and PRO suites
docs/                  # English specification, status and evidence
```

Protocol/browser code must never import Node, DB, or concrete source adapters. Framework-independent execution and Catalog communicate through application ports. Package extraction is a later refactoring, not a prerequisite.

The library build rejects test files and retired module paths through `scripts/library-graph.mjs`. The local PostgreSQL guard in `tests/postgres/target.ts` derives the checkout from its own module location. The reference checkout holds qualification set roots under `.runtime`. Production telemetry must be real and bounded. Test code may use no-op observers.

Reference strict compiler flags:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "useUnknownInCatchVariables": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "verbatimModuleSyntax": true,
    "declaration": true,
    "sourceMap": true,
    "skipLibCheck": false
  }
}
```

Server and browser have separate lib/types checks. E2E harnesses may explicitly need both platforms but must not hide production import mistakes. Strict compiler upgrades can introduce new checks and require regression validation. [S25]

Maintained-source quality uses pinned ESLint 10, strict/stylistic typed TypeScript rules and separate Prettier formatting. npm run check includes lint with zero warnings, formatting, strict platform types and inward import checks. Runtime schemas, meaningful invariant tests and physical resource observations remain separate gates. Generated/historical evidence is excluded from autoformatting. See [development quality](development-quality.md) for exact rules and justified test/validation exceptions.

CI runs formatting/lint, strict platform checks, schema/type equality, unit/property/contracts, real adapter integrations, dependency/license review, exports and browser bundle inspection. Release adds routed E2E, resource soak, A/B/C/D comparison, and reproducible versioned artifacts. Cover lifecycle branches explicitly, not only a global coverage percentage.

The previously authorized, now retained qualification namespace is `candidate-20261029-rc6`, rooted at `.runtime/candidate-20261029-rc6/profiles`, with PG17/PG18/control ports 57232/58232/59232 and fixed server UUIDs `70a8e44a-9458-46c5-8182-f179a3bac654`, `2e8a0f2f-4f7d-4673-996b-5bf59aaa304e` and `338fb0e9-847c-4c9e-8bca-97d55cd102f6`. The [direct rc6 authorization](evidence/pro/2026-10-29T16-13-29.434Z-metrics/rc6-authorization.json) binds proposal SHA-256 `4f08485dde8e387fed4bf6e6912ae6be07e3b0af469e1a0c8b1b3555bbf9479f`; its provider UUID is `fddfa57c-91b3-45ea-beb4-76f46dd13bdc`. Eight older allowlisted namespaces retain separate servers, volumes, journals and charged debt. Rc5 preserves orphan `c433952d-4084-4be1-9888-5ed391bc0609` and its unidentified fifth startup intent, charged 13 source/six provider units, every original row/xmin and all historical unknown counters. Rc4 retains its separate 13/six reservations and historical unknown counter two. Earlier approvals remain historical. At that authorization, no rc7, arbitrary target, old-container parking/deletion, source-incarnation retirement port or old-debt release was authorized. Those rc6 collector/CI/fault bindings are historical; the later authorization below selects rc7. The [target-module report](evidence/pro/2026-10-29T16-13-29.434Z-metrics/rc6-target-report.md) records passed guards/contracts and preservation proof; this does not establish RC acceptance or the historical startup cause. A complete source/artifact freeze, exact independent review and every unchanged gate remain required; a namespace or positive backend absence never releases another server's reservations.

### Owner-installed coordination operation functions

The production coordination adapter executes durable operation commands through fixed parameterized PostgreSQL functions. A successful call must complete its implicit transaction before acknowledgement. It preserves all three durable intent/acquisition/settlement boundaries per source operation; fewer driver exchanges do not reduce declared business calls or prove a performance benefit. Internal SQL, locks, commits and WAL remain part of physical cost.

The reference may coalesce at most two adjacent transport commands for the same authority owner and epoch into one autocommit statement. Members may belong to distinct generations; each retains its own credential, lifecycle, source allocation, command hash and outcome. Its bounded queue owns at most 64 original writes, including active writes. An already-ready compatible adjacent pair dispatches immediately; an incomplete or incompatible batch retains the one-millisecond fallback. Every flush clears the previous timer so a later callback cannot duplicate dispatch. The server-only `ControlDispatchBudget` carries the existing monotonic clock, absolute deadline and owned abort signal through the endpoint/store ports; it is excluded from wire bodies and command hashes. Expired or aborted members receive no new grant, including after pool checkout. Budgetless trusted owner/administrative operations retain their original independent command path.

Each eligible pair authenticates its members separately, acquires distinct command mutexes in signed advisory-hash/UUID order, then materializes authority `FOR KEY SHARE` and the authenticated generation rows `FOR UPDATE` in ascending UUID order before either operation function. Compute generation validity separately for each member; a missing or unauthorized sibling cannot borrow another generation's fence or outcome. Both generation fences precede either function, preventing reversed generation/operation order from creating a lock cycle. Existing VOLATILE functions still perform their fresh authority, credential, lifecycle, phase and cap checks. Every command retains its own hash, outcome and replay decision; a valid sibling may commit beside an independently rejected member. Validate the complete indexed result frame and every member before publishing any result. Malformed frames, lost acknowledgements and uncertain original SQL retain the existing fencing/debt rules. Installed SQL definitions, roles, privileges, conservative pool allocation and all deadlines remain unchanged. Queue savings and native concurrency proof do not establish loaded latency or soak acceptance.

Both durable coordination and provider stores require `fsync=on`, `full_page_writes=on` and `synchronous_commit=on`. Every pool connection forces synchronous commit through startup options. Existing startup identity reads verify the three settings and permanently fence unsafe configuration. Qualified reference manifests also bind physical CPU/memory limits, WAL sync method, WAL zero-initialization/recycling policy, buffer sizes and I/O timing flags; they are infrastructure facts, not public client contracts or proof of a latency guarantee.

A bounded control/provider pool distinguishes a proven local checkout rejection from uncertain physical acquisition. With the pinned driver, queue-timeout text alone is insufficient: an enqueued waiter may already have started a replacement. Local overload requires synchronous queue entry behind two established clients, no intervening physical client construction, the exact native queue-timeout shape and a still-usable established pool. It rejects only that waiter before SQL and preserves the original queue, timeout and four-unit conservative physical allocation. Ambiguous checkouts, transport faults, shutdown and uncertain SQL still fence the pool permanently.

Coordination maps that local outcome to the existing `not_started/OVERLOADED` contract. An undispatched overloaded renewal may retain the next ordinary maintenance tick while the store remains healthy; it introduces no immediate retry, business replay, new epoch or lease extension. Every renewal and mutation still verifies the current owner/epoch and lease expiry transactionally. Readiness or a cached token is not a replacement for that SQL fence, and expired authority cannot be revived.

The retained rc9 control qualification profile uses `fdatasync`, `wal_init_zero=off` and `wal_recycle=off` after a bounded successful writeback mitigation experiment. The explicitly authorized rc10 successor retains those exact control settings. Rc11 initially inherited them; its later reviewed same-data transition pins both global layout values ON while preserving the physical database, original stopped container and every other resource/durability setting. This corrects the background checkpointer policy that database-specific role defaults alone cannot configure. The loaded rc11 nominal diagnostic still fails and does not establish a complete latency repair; see the [global-policy checkpoint](implementation-status.md#latest-global-wal-policy). Business-source servers and other retained profiles preserve their original settings. Quiet-audit eligibility and restoration must retain both layout values. Persisted reference configuration must agree with the unchanged effective connection/buffer limits before strict pending-restart eligibility checks; clearing metadata drift grants no additional resource or deadline. Freeze both effective layout values with physical server identity; partial settings, another server's policy, experimental direct-I/O flags or weakened durability are not substitutes for qualification. These settings establish no loaded latency guarantee. The nominal 600-second witness is a prerequisite; full performance, fault and both 7,200-second soak gates remain mandatory. See the [executed checkpoint](implementation-status.md#latest-sparse-wal).

The rc11 writer policy separately pins database-specific defaults `wal_init_zero=on` and `wal_recycle=on` for exactly `pqe_control_writer_1/2/3` and `pqe_provider_writer_1/2` in `pqe_pro_control`. The guarded reference bootstrap validates the complete role set before installing missing defaults; conflicting configuration fails without repair, and a repeated installation preserves catalog tuples. No role privilege, connection allocation, durability guarantee or deadline changes. Qualification verifies and freezes this writer policy separately from server defaults, then rechecks it after the campaign. Missing, foreign or partial policy evidence fails final collection. Historical profiles and business readers remain unchanged. This follows an allocation comparison and a successful bounded nominal diagnostic, not proof that every host scheduling or storage tail is eliminated. See the [writer-policy checkpoint](implementation-status.md#latest-writer-wal-policy). Both complete frozen qualification and unchanged two-hour soaks remain required.

Independent direct owner commands retain independent lock waits and acknowledgements. Coalesced transport members retain separate logical outcomes and wait for their shared physical commit. The reference validates both ordinary and registered begin receipts against their expected generation, operation ID and source ID before publishing a reply or releasing its physical checkout. A foreign receipt after a possibly committed command remains uncertain and fences ownership.

Versioned installation SQL, immutable function definitions and their digest belong to the server-only `coordination` export. Runtime startup attests the exact function bodies/signatures, owner, language, volatility, invoker/parallel flags, fixed search path and least-privilege ACLs, and fails closed on mismatch. Installation is an explicit infrastructure-owner transaction; runtime startup never executes DDL. A separate immutable installation ledger preserves older migration records and permits compatible application rollback without destructive schema rollback or historical row repair.

Current v8 mutation, committed-outcome lookup v2 and registered-borrow v2 startup attestation cap the expected-definition relation at its fixed expected cardinality plus one overflow row before catalog joins. Exact cardinality and every signature, body, result, owner, execution-property, ACL, installation and index check remain mandatory; an exact-count truncation must never hide extra definitions. Legacy attestation query text, immutable function definitions/digests and installation records remain unchanged. Qualify valid, missing, overflow, deep-overflow and body-mismatch cases on real PG17 and PG18 under the unchanged 250 ms SQL deadline. This bounds catalog lookup planning; it proves neither a loaded settlement guarantee nor permission to expand any deadline or resource budget.

Functions that depend on post-lock visibility must be VOLATILE and execute separate READ COMMITTED statements after authority/generation/budget waits. Preserve sorted lock order, final authority/credential checks, source caps, phase rules and resource identity. Validate all mutation and saved-outcome postconditions inside SQL before implicit commit. Matching authenticated replay rechecks access and performs no mutation; legacy NULL outcome scope may remain compatible only with the same trusted body hash and exact expected outcome. Never accept a non-NULL foreign scope or backfill historical rows implicitly.

The current reference uses additive v8 mutation functions, registered-session borrow v2 and committed-outcome lookup v2. Immutable v6/v7 mutation, registered-borrow v1 and lookup v1 definitions and installation rows remain installed. A canonical transaction-scoped command UUID mutex precedes authority, generation, sorted budget and operation locks, including TypeScript administrative commands. Ordinary authority fences use `FOR KEY SHARE`; lease-only renewal uses `FOR NO KEY UPDATE`. The exact owner-installed unique index `authority_epoch_fence_v1` on `(singleton, owner, epoch)` makes owner/epoch replacement conflict with those fences, while excluding `lease_until` permits a lease-only update to proceed. Startup attests the exact index identity/definition/owner and rejects any live simple unique key containing `lease_until`, including deferred or not-ready/invalid keys. Election, resignation, generation admission and budget configuration retain exclusive authority `FOR UPDATE`.

Authority checks reread the lease in a separate fresh READ COMMITTED statement after acquiring the row lock. Renewal conditionally updates the same current owner/epoch only while its lease is still live and requires exactly one validated committed row. Begin uses generation `FOR NO KEY UPDATE` for atomic caps/counter updates; acquired/settle use generation `FOR KEY SHARE` and exact-operation `FOR UPDATE` before phase/identity reads. Explicit lifecycle changes and retirement retain generation `FOR UPDATE` exclusion. Final authority/credential/lifecycle checks use fresh internal READ COMMITTED statements after all relevant waits. Runtime requires exact v8, registered-borrow v2 and lookup v2 attestation; infrastructure-owner installers append fixed definitions/version rows and the fixed index to existing ledgers. Runtime performs no DDL. Engine deadlines, physical allocations, command hashes, business calls and public contracts are unchanged.

Private control diagnostics retain a bounded maximum-duration transport record and the first uncertain transport record, separate from the existing 32 intent timings and within the unchanged 32 KiB snapshot bound. Fixed client-local monotonic offsets cover request creation, socket assignment/reuse, TLS readiness, emission/finish, headers/decoded-body completion, request closure, original completion, logical timer arming/firing, logical settlement and failure handling. Absent stages remain null; invalid clocks become explicitly unavailable. Server records distinguish send attempted/skipped, intended reply disposition, handler completion and local response finish/close. An opaque HTTP-request owner prevents mutation and lookup responses sharing a command UUID from updating each other's records. Observation creates no retry, capacity grant or extra deadline; local lifecycle events prove neither peer receipt nor remote SQL settlement. See the [transport module evidence](evidence/pro/2026-11-03T11-20-44.238Z-http/module-report.md).

Existing private database timing records may include a validated per-checkout command UUID, control-server UUID and backend PID, wall timestamps for submission/local driver-promise settlement/pre-release handling, and separate monotonic driver/handling durations. The eight slow records and one maximum remain the storage limits. Metadata comes from explicit server context and the checked-out driver's own PID property; SQL, parameters and connection configuration are never inspected. Invalid contexts, PIDs or clocks omit correlation without replacing original query results/errors or changing release. Wall timestamps are logs, not deadlines; handling includes interpretation and existing rollback work before checkout release. These records support a join to independently observed backend activity, never physical settlement proof or a public query/SDK field. [Paired native evidence](evidence/pro/2026-11-03T12-53-18.247Z-control-v6-native/module-report.md) qualifies this observation boundary, not the loaded latency guarantee.

An autocommit driver timeout or transport failure may follow commit and remains uncertain even if a later rollback succeeds. Only a genuine finite server abort, followed by a completed same-client cleanup barrier with healthy transport, may become a known rejection. Other unconfirmed commands, malformed results and failed postconditions fence capacity and retain debt. Lost acknowledgements use committed-outcome lookup without mutation or business replay. Native PG17/PG18 atomicity, post-lock race, authentication, lost-ACK, ACL and settlement proofs are required before qualification. See the [operation-function contract](operations/control-operation-functions.md); authored SQL and driver doubles are not native evidence.

Committed-outcome lookup must synchronize with the in-flight mutation of the same command, including acquired/settle and cross-generation conflicts. The reference issues one parameterized autocommit SELECT to owner-installed `pqe_control.outcome_lookup_v2(uuid,uuid,text,boolean,text)`. Its VOLATILE body takes the canonical command mutex before the generation shared lock, then rereads credential/lifecycle, command hash and scoped outcome through separate internal READ COMMITTED statements. The lock stays inside one server query/implicit transaction. Missing/unsupported installation or isolation fails closed; runtime performs no DDL. Current server-only exports include `controlOperationV8Version`, `controlOperationV8Digest`, `controlOperationV8InstallSql`, `controlOperationV8Definitions`, corresponding `registeredSessionBorrowV2*` contracts and `controlOutcomeLookupV2*` contracts. Legacy v6/v7, registered-borrow v1 and unsuffixed lookup exports retain their immutable values. Lookup grants no source capacity or business replay. Expected decisions require completed physical cleanup; malformed results, network/read-timeout uncertainty or unconfirmed cleanup retain fencing/debt. Found snapshots remain bounded to 16 KiB. The [current lease-lock module report](evidence/pro/2026-11-03T10-20-55.723Z-control-v6-native/module-report.md) records paired PG17/PG18 native concurrency, fencing, committed-outcome and settlement proof. It does not establish the loaded latency bound; successor artifacts, exact independent review, frozen release qualification and both two-hour soaks remain required. These changes cannot identify or release older unidentified acquisitions.

<a id="section-29"></a>

## 29. Implementation plan and acceptance

The approved complete PRO program is recorded in [PQE-PRO-Implementation-Plan.md](PQE-PRO-Implementation-Plan.md), with factual gates in [PRO-Acceptance-Matrix.md](PRO-Acceptance-Matrix.md). It generalizes identity and registered query contracts, preserves the wire envelope, adds multi-host durable ownership and qualifies PG17/18 TLS, both HTTP scopes, browser/React/SSR, packaging and the final two-hour-per-profile release workload. Until those gates pass, the existing local qualification remains separately scoped.

Independent PostgreSQL activity is phase evidence. A backend may remain active briefly after its transaction timestamp clears; active observation may accept this transition only below the existing 1,500 ms bound. It never proves cleanup or releases capacity. Quiescence requires idle backends without transactions, and teardown requires exact absence; the 2,500 ms transaction bound and identity/connection caps remain enforced. Failed activity validation retains only its strictly validated bounded metadata batch, never SQL, credentials or business context.

Qualification preservation fingerprints must cover every protected row, xmin and physical tuple without accumulating the complete relation in application memory. The internal database-local heap_tuple_binary_xmin_v3 format uses a strictly forward physical heap cursor with explicitly validated local scan settings, at most 512 rows per fetch, a 20-million-row bound, complete batch validation, explicit EOF and unchanged before/after cardinality. Its physical ordering intentionally detects rewrites and is not a cross-server portable digest. Helper-owned read-only scopes observe rollback; caller-owned scopes use savepoints that preserve earlier transaction work and locks and restore local settings. Failed cleanup remains explicit. Historical digest versions remain unchanged, and no historical checkpoint or acceptance deadline is removed.

Explicitly quiescent qualification audits may divide an ordinary heap into contiguous read-only CTID windows of at most 32 blocks, clipped to its validated extent. Continuous exclusive file/session ownership, absence of physical clients/prepared transactions and retired/settled execution/provider ownership protect the complete audit. Every window retains the existing transaction timeout, confirms rollback before the next capability check and validates the unchanged heap identity/extent. Complete count/digest/global-order proof remains required; empty windows do not terminate coverage. The pinned PG18 asynchronous I/O helpers may be excluded from mutation-capable maintenance only with the expected version, worker method, configured/observed count and absent database/principal/client/transaction identity. Unknown workers and autovacuum remain blocking. This mode does not replace default snapshot semantics or relax source, row, memory, transaction or acceptance limits. The [bounded audit report](evidence/pro/2026-10-30T07-13-05.034Z-control-outcome-lookup-bootstrap-73ed47f3-8903-4882-a848-6a1a5599bd79/bounded-preservation-audit-report.md) records component verification; frozen release gates remain separate.

A private audit transport may batch parameterized DECLARE, FETCH and ROLLBACK protocol messages only within one already granted window. Validate startup settings before dispatch, keep row buffers at 512 and validate exact terminal EOF, command counts and field metadata. Bound Query result counts and field-parser allocation before they grow, and disable row accumulation even when a positive query timeout wraps the driver callback. An ErrorResponse or read-timeout rejection is not ReadyForQuery or rollback settlement; the caller retains cleanup ownership until an actual rollback or separately proven closure. A successful transport receipt requires the complete original response and positive rollback. Fresh bounded private-file reads may use synchronous local I/O while preserving canonical paths, descriptor/path identity, private permissions, exact contents, size/timestamp consistency and asynchronous rejection semantics. They do not cache ownership proofs or change any acceptance deadline.

Native qualification declares preparation dependencies in the executable plan. The PG17/PG18 authority and source-budget cases finish under their own guarded runner before committed-outcome lookup runs under a separate guarded runner. Each metadata fixture owns its private run-scoped fencing key and journal; a fresh profile must not depend on a production fixture's key or Node test-file ordering. The required assertions, original task/case deadlines and physical admission limits remain unchanged, except for the human-approved overall supervisor of the one native committed-outcome lookup metadata case: it is 180,000 ms to include both complete historical audits. This engineering supervisor does not change any application preparation/execution/root/group, SQL, ACK, provider-settlement or performance deadline. Preserve the original failed 60,000 ms runs. The exact [authorization](evidence/pro/2026-11-02T21-43-08.505Z-control-lookup-settlement/audit-harness-authorization.json) defines this sole exception.

Native metadata producers share one canonical idle-runtime recipe hash. Preserve the already qualified rc5 lookup completion with its former recipe only when the entire completed-receipt file matches its explicitly reviewed SHA-256 and original target. This exact legacy exception never accepts arbitrary former-recipe producers. Active namespace, file ownership/bounds, signature, immutable runtime/image binding, duplicate-generation, ledger/history and resource checks remain mandatory. New lookup completions use the canonical recipe; existing records are never rewritten or deleted to make repeated qualification pass.

| Item                       | Dependencies | Acceptance                                                                         |
| -------------------------- | ------------ | ---------------------------------------------------------------------------------- |
| PQE-001 Protocol/schema    | None         | Wire and server auth DTO fixtures valid; negatives rejected                        |
| PQE-002 Clock/deadlines    | None         | Boundary races, abort cleanup, expired budgets                                     |
| PQE-003 Leases/admission   | 002          | Preparation/execution/source caps, transfer and queues independently observed      |
| PQE-004 Registry/planner   | 001          | Invalid auth/scope config fails startup; immutable plans/context                   |
| PQE-005 Execution          | 001–004      | One initial/complete, terminality, late rejection                                  |
| PQE-006 Channel            | 001,003      | Bytes/reserve/backpressure/consumer-return cancellation                            |
| PQE-007 PostgreSQL         | 002,003      | Real timeout/cancel/pool/RLS matrix                                                |
| PQE-008 HTTP               | 002,003      | Body/redirect/retry/ID validation and local/remote abort/debt                      |
| PQE-009 Node transport     | 005,006      | Pre-initial mapping and write/drain/close races                                    |
| PQE-010 Browser            | 001          | Chunk fuzz, order/ID/complete reducer validation                                   |
| PQE-011 React              | 010          | Generation/unmount/StrictMode/accessibility tests                                  |
| PQE-012 Catalog            | 004,007,008  | Typed authorization, root/reviews/delivery, cursor/SQL fixtures, D reauthorization |
| PQE-013 Telemetry          | 005–009      | Phase/outcome/resource metrics and trace correlation                               |
| PQE-014 Routed E2E         | 009–012      | Browser initial before optional latch opens through proxy                          |
| PQE-015 Load/soak/security | 007–014      | No resource/isolation regression; A/B/C/D cost/evidence report                     |
| PQE-016 Operations         | 013–015      | Draining/rollback/alerts/runbook exercise                                          |
| PQE-017 Canary             | 015,016      | Approved performance/cost/compatibility gates                                      |

Start with a small mock-adapter vertical slice. It does not replace real adapter qualification. Do not call the engine production-ready before release gates. Current executed scope and evidence live in [implementation-status.md](implementation-status.md); this plan is not a completed checklist.

<a id="section-30"></a>

## 30. ADRs and alternatives

| ADR | Decision                      | Tradeoff                                                                   |
| --- | ----------------------------- | -------------------------------------------------------------------------- |
| 001 | Registered operations, no DSL | Predictable rights/cost; less client flexibility                           |
| 002 | Root before groups            | Known page IDs; cannot accelerate expensive root                           |
| 003 | Atomic group patch            | Simple terminality; no early subset of a batch                             |
| 004 | POST NDJSON                   | Simple Fetch framing; custom SDK/protocol                                  |
| 005 | No replay/resume              | Less server state; reconnect starts anew                                   |
| 006 | No shared cache               | Smaller isolation/freshness surface; no cross-request cache gain           |
| 007 | No retry/hedging              | Predictable cost; explicit transient partial failures                      |
| 008 | Logical/physical separation   | Accurate ownership; more adapter complexity                                |
| 009 | Immutable initial             | Stable page/price; updates need new execution                              |
| 010 | Strict output schemas         | Visible faults; disciplined version coordination                           |
| 011 | Fixed plan, no DAG            | Bounded complexity; dependencies stay in root/outside v1                   |
| 012 | Typed immutable auth output   | No repeated raw context lookup; server schema required                     |
| 013 | Separate preparation gate     | Bounded auth I/O before execution; atomic transfer needed                  |
| 014 | Explicit HTTP capacity scope  | No false remote-stop claim; strict service contract required               |
| 015 | Mandatory C/D control         | Justify runtime against two requests including auth cost                   |
| 016 | DDD modular monolith          | Inward dependencies/explicit ownership without distributed-system overhead |

Optimized ordinary REST/JSON is appropriate for cheap compact responses. D enriches known page IDs without another page selection, while adding boundary/auth/round-trip/client coordination. Compare it explicitly. Existing GraphQL applications may prefer incremental delivery; GraphQL.js documents its experimental executor. [S26] Do not recreate that ecosystem without measured benefit.

SSE is not selected for this finite POST contract; this is a choice, not a claim that finite Fetch-based SSE is impossible. WebSocket adds a separate bidirectional lifecycle. SQL cursor/row streaming solves a different layer and does not remove work before the first row.

<a id="section-31"></a>

## 31. Risks and deployment decisions

| Risk                                   | Mitigation                                                       |
| -------------------------------------- | ---------------------------------------------------------------- |
| Root dominates, little benefit         | Baseline and A/B/C/D before rollout                              |
| Streaming buffers in network           | Routed browser latch test                                        |
| Adapter fails to stop work             | Positive server timeout, declared scope, leases/debt, real tests |
| Auth I/O bypasses admission            | Preparation/source caps, late cleanup and transfer tests         |
| Local abort mistaken for provider stop | Explicit scope and unknown outcomes or proven bounded settlement |
| Budgets too aggressive                 | Real latency distributions and approved policy                   |
| Control round-trips dominate           | Separate DB control cost and B/C/D comparison                    |
| Incompatible client schemas            | Versioned contract/compatibility matrix                          |
| Cross-tenant scope bug                 | Fail-closed schema/authorization and independent review          |
| Slow clients retain memory             | Bounded bytes/admission/write deadline                           |
| HPA multiplies connections             | Fleet budget including surge/draining                            |

No invented numerical risk probabilities without evidence.

Before production assign owners and sign off exact runtime/driver versions, real required/optional fields, freshness/consistency, source cancellation capability, HTTP local_io acceptance or strict settlement contract, preparation/identity quotas, page/provider batch bounds, replica/worker/pool envelope, SLO/benefit and C/D criteria, routed proxy behavior, cursor key rotation/TTL, telemetry privacy/retention, and on-call ownership. Defaults are reference profiles, not approvals. Missing sign-off keeps the corresponding deployment gate open; these are environmental decisions, not unspecified core algorithms.

<a id="section-32"></a>

## 32. Production release checklist

### Correctness

- [ ] All INV-01..INV-16 covered by relevant contract/unit/integration tests.
- [ ] Root useful alone; sort/filter dependencies remain required.
- [ ] Empty/root-only/full/partial/failed/interrupted flows qualified.
- [ ] Complete closes pending and its summary is recomputed correctly.
- [ ] Schema/type/protocol/query versions and compatibility matrix agree.
- [ ] Authorized context is validated, scope-bound, immutable, and never public/logged.
- [ ] Cursor tamper/rotation/precision/scope tests passed.

### Resources and resilience

- [ ] Preparation/source/execution caps observed independently within declared scope.
- [ ] Preparation overload rejects before I/O; timeout and transfer never lose ownership.
- [ ] HTTP local abort/remote settlement/debt and restart behavior qualified.
- [ ] No business I/O starts after task deadline.
- [ ] Real pool cancellation/late-acquisition/rollback matrix passed.
- [ ] Input/body/event/queue/response boundary and overflow checks passed.
- [ ] Soak shows no unexplained resource growth.
- [ ] Slow reader/SIGTERM/rolling deployment leaves no orphan work.
- [ ] Fleet budget includes HPA, surge, and draining workers.

### Security and operations

- [ ] Independent tenant/price/ACL review and tests passed.
- [ ] No client-controlled SQL/source URL/scope/unbounded timeout.
- [ ] Telemetry contains no secrets/PII in labels/raw bodies.
- [ ] Production-equivalent routed browser/proxy qualification passed.
- [ ] Approved SLI/SLO/dashboard/alert/runbook/on-call ownership.
- [ ] Kill switch and rollback exercised.
- [ ] Pinned lockfile/dependencies and reproducible artifact metadata.
- [ ] A/B/C/D evidence includes both D boundaries and approved C/D sign-off.

Go requires every unconditional gate, evidence, and environmental/architecture approval. Any isolation/resource/protocol violation, missing real cancellation proof, unproven claimed remote cap, or insufficient measured value is no-go. Local fixture success does not check these production boxes.

<a id="appendix-a"></a>

## Appendix A. Reference TypeScript contracts, wire v1

The approved PRO API separates a public `PublicContract` (`id`, `input`, `base`, `groups`, `limits`) from the server-only `QueryDefinition` (`contract`, `identityContext`, `authorizationOutput`, authorization sources/call budget, `authorize`, `pageSize`, root/groups, policy). Group schemas belong to the public contract. Root and group source calls go through `TaskContext.call(source, input, outputSchema)`; loaders never receive pools or credentials. Runtime registration compiles an immutable internal plan. The legacy declaration shape below is a conceptual Catalog example; the exported implementation contract and packed-consumer type negatives are authoritative for the PRO API.

The server adapter port exposes `SourceOperationSettlement` for the original operation's settlement. Its optional `localDispatch: { state: "not_started", resourceIdentity }` is local-only evidence under section 14.1; the facade removes it before authority settlement. It is absent from control/client DTOs, public query descriptors and wire v1. A validation error created from a fulfilled adapter result cannot substitute for an original rejection.

`GenericQueryEngine.execute` accepts an owned `readRequest(context)` callback, request ID and optional abort signal. Its configured bounded identity port resolves identity after preparation admission. Direct SSR uses the same entry point with an in-memory reader, rather than bypassing preparation. Every handle exposes `events`, `finished`, `cleanupDone`, `cancel` and `transportClosed`. Physical source capacity is released only after original result/settlement and durable authority acknowledgement.

The server-only `OperationAuthority` port separates task-bounded `begin(context, source, intent?)` from ownership bookkeeping in `acquired(receipt, identity)` and `settle(receipt, report)`. A receipt represents an existing durable intent. The reference transport's 500 ms identity/settlement acknowledgement bounds do not restart its task deadline; adapters must still reject expired or cancelled business dispatch after those acknowledgements. The public query schemas, wire envelope and browser SDK expose none of these infrastructure identities or authority credentials.

The concrete server-only `AuthorityClient` constructor accepts the default-disabled `metadataRedispatch` policy described in section 10.5. Its private `metadataDispatches()` snapshot contains only the validated policy and bounded `controlAttempts`, `lookupAttempts` and `redispatchAttempts` counters. This adds no public query, wire, browser or identity field.

`QueryServerOptions.metricsSummary?: (authorization: string | undefined) => unknown` is an optional host-owned callback for the exact `GET /metrics/summary` route. The host owns authentication and snapshot validation; the Node adapter enforces a 65,536-byte JSON response ceiling before publication. Without the callback the route is absent. The reference composition uses the same private bearer authentication as its full metrics route and validates the compact DTO defined in section 22. This callback exposes no public query descriptor, authorization context or source credential.

The server-only coordination adapter may share one autocommit statement between two independently authenticated generation scopes under the same owner/epoch, as specified in section 28. Each command keeps its original immutable body/hash, budget, generation, credential, result and replay identity. A valid sibling may commit beside an independently rejected member. This is internal SQL composition; no public query, control RPC envelope, transport retry or source resource grant is added.

The server-side HTTP export retains `CooperativeProvider.cancel(operationId, generation): Promise<{ readonly accepted: true }>`. Its method boundary validates a 64-character hexadecimal operation ID and UUID client generation. Section 15.3 defines matching-job completion observation and durable fallback; the acknowledgement is not a physical settlement receipt. This changes no public query descriptor, wire envelope, browser contract, source credential or authorization context.

The strict settlement report contains `state`, `unknownRemoteOutcomes` and optional server-only `resourceIdentity`. Omitting identity preserves the previous payload and command hash. A supplied identity is bounded to 4,096 bytes; any supplied generation and physical-server/provider reference must match the receipt and its allocation. Generic and local-I/O identities retain their existing conditional scope rules. A resource identity cannot contain both `serverId` and `providerId`; this validation applies equally to begin intents, acquisition reports, settlement reports and positive-settlement probes. The store rejects conflicts with an already bound identity and atomically persists a newly supplied identity, resource history, settlement state and idempotency outcome under the same fenced transaction. This preserves the existing operation RPC envelope and adds no business retry or capacity grant. The current reference executes each begin/acquired/settle through one parameterized v7 function call with implicit transaction acknowledgement. Debt still requires positive settlement before owner retirement, and the new contract cannot reconstruct or release older unidentified records.

The trusted shared store may implement an authenticated begin/acquired/settle dispatch port. It checks the worker credential before command/authority/generation locking and rechecks credential revocation/lifecycle through fresh READ COMMITTED statements after relevant waits. Internal owner replay remains separate from authenticated worker access. The optional `scopedAuthenticatedOutcome(body, credential)` port owns command synchronization, generation locking and fresh scoped outcome visibility in one bounded physical query. Stores without that port retain explicit authentication; invocation never retries through fallback. The reference preserves three durable RPC boundaries and its existing two physical control connections. Each hot mutation/lookup is one autocommit function call; administrative transactions take the same command mutex before fencing. Credentials/hashes never enter public command bodies, outcomes, snapshots or telemetry. The fixed `source_settle_ack` phase observes the original acknowledgement without changing deadlines or release conditions.

Save this declaration block as contracts.ts to reproduce the historical wire/example checks. Its Catalog-oriented server orchestration interfaces are illustrative and are not the exported PRO registration API. Section 7.5, maintained src/execution/application/generic-contracts.ts and generic-engine.ts, generated package declarations and packed consumer contracts describe the implementation surface. The Catalog example below owns price and currency semantics. A declaration is not implementation or qualification evidence.

```ts
/** PQE design v1.8 / wire v1 reference declarations. */
export type GroupName<G extends object> = Extract<keyof G, string>;
export type SourceId = string;
export type EntityId = string;

/** For validated plain DTOs; runtime snapshot/freeze is still required. */
export type DeepReadonly<T> = T extends readonly (infer V)[]
  ? readonly DeepReadonly<V>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export interface Entity {
  readonly id: EntityId;
}

export interface Schema<T> {
  parse(value: unknown): T;
}

export interface MonotonicClock {
  now(): number;
}

export interface TrustedScope {
  readonly tenantId: string;
  readonly principalId: string | null;
  readonly authScopeVersion: string;
  /** Bounded host-owned identity context, validated separately by each query. */
  readonly context: unknown;
}

export interface RequestContext {
  readonly requestId: string;
  readonly scope: TrustedScope;
  readonly signal: AbortSignal;
  readonly clock: MonotonicClock;
  /** Same monotonic clock as clock.now(); never a Unix timestamp. */
  readonly receivedAtMs: number;
}

export interface AuthorizationContext extends RequestContext {
  readonly deadlineAtMs: number;
  readonly allowedSources: readonly SourceId[];
  readonly maxBusinessCalls: 0 | 1;
  remainingMs(): number;
  throwIfExpired(): void;
}

export interface TaskContext<A extends object> extends RequestContext {
  readonly taskId: string;
  readonly source: SourceId;
  readonly deadlineAtMs: number;
  /** Counts business I/O, not BEGIN/SET/COMMIT/ROLLBACK. */
  readonly maxBusinessCalls: 1;
  /** Validated immutable snapshot from authorize(); never client input. */
  readonly authorized: DeepReadonly<A>;
  remainingMs(): number;
  throwIfExpired(): void;
}

export interface PageInfo {
  readonly endCursor: string | null;
  readonly hasNextPage: boolean;
}

export interface Page<B extends Entity> {
  readonly items: readonly B[];
  readonly pageInfo: PageInfo;
}

export type GroupErrorCode =
  | "GROUP_TIMEOUT"
  | "DEADLINE_EXCEEDED"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_ERROR"
  | "INVALID_RESULT"
  | "RESPONSE_LIMIT"
  | "SERVER_SHUTDOWN"
  | "INTERNAL_ERROR";

export type SkippedReason =
  | "overloaded"
  | "circuit_open"
  | "feature_disabled";

export type ErrorState = {
  readonly status: "error";
  readonly code: GroupErrorCode;
};

export type SkippedState = {
  readonly status: "skipped";
  readonly reason: SkippedReason;
};

export type FailureState = ErrorState | SkippedState;

export type LoaderResult<T> =
  | {
      readonly status: "ready";
      readonly value: T;
      readonly observedAt?: string;
    }
  | {
      readonly status: "unavailable";
      readonly reason: "not_found" | "not_applicable";
    }
  | ErrorState;

export type TerminalGroupState<T> = LoaderResult<T> | SkippedState;
export type GroupState<T> =
  | { readonly status: "pending" }
  | TerminalGroupState<T>;

export type ClientCellState<T> =
  | GroupState<T>
  | {
      readonly status: "client_error";
      readonly code:
        | "CLIENT_INTERRUPTED"
        | "CLIENT_TIMEOUT"
        | "PROTOCOL_ERROR";
    };

export interface RootDefinition<I, B extends Entity, A extends object> {
  readonly source: SourceId;
  readonly timeoutMs: number;
  readonly maxBusinessCalls: 1;
  readonly output: Schema<Page<B>>;
  /** Resolves only after owned source resources are released. */
  load(input: Readonly<I>, context: TaskContext<A>): Promise<Page<B>>;
}

export interface GroupArgs<I, B extends Entity> {
  readonly input: Readonly<I>;
  readonly items: readonly B[];
  readonly ids: readonly EntityId[];
}

export interface GroupDefinition<I, B extends Entity, V, A extends object> {
  readonly source: SourceId;
  readonly timeoutMs: number;
  readonly maxBusinessCalls: 1;
  readonly maxBatchSize: number;
  /** Validates each ready value; core validates the entire result map. */
  readonly output: Schema<V>;
  /** Validate arrays before constructing Maps; duplicate IDs must remain detectable. */
  load(
    args: GroupArgs<I, B>,
    context: TaskContext<A>,
  ): Promise<readonly { readonly id: EntityId; readonly result: LoaderResult<V> }[]>;
}

export interface ExecutionPolicy {
  readonly preparationTimeoutMs: number;
  readonly initialTargetMs: number;
  readonly admissionTimeoutMs: number;
  readonly requiredDeadlineMs: number;
  readonly maxDurationMs: number;
  readonly maxConcurrentGroups: number;
  /** Groups beyond maxConcurrentGroups that may start while their source has a free place. */
  readonly extraGroups?: number;
  readonly writeIdleTimeoutMs: number;
  readonly terminalWriteGraceMs: number;
  readonly cleanupGraceMs: number;
}

export interface QueryLimits {
  readonly maxAuthorizedContextBytes: number;
  readonly maxPageSize: number;
  readonly maxGroups: number;
  readonly maxEventBytes: number;
  readonly maxResponseBytes: number;
  readonly terminalReserveBytes: number;
  readonly maxBufferedBytes: number;
  readonly maxMaterializedBytes: number;
  readonly maxBaseItemBytes: number;
  readonly maxGroupValueBytes: number;
}

export interface PreparationLimits {
  readonly maxActivePreparations: number;
  /** Zero means fail-fast; no preparation queue. */
  readonly maxPreparationQueue: number;
  /** Required and positive only when maxPreparationQueue > 0. */
  readonly preparationAdmissionTimeoutMs?: number;
}

/** Active requests of one verified scope. Above a limit: 429 RATE_LIMITED, without waiting. */
export interface RequestLimits {
  readonly tenantRequests?: number;
  readonly principalRequests?: number;
}

export interface QueryDefinition<
  I, B extends Entity, G extends object, A extends object
> {
  readonly id: string;
  readonly input: Schema<I>;
  authorize(
    request: {
      readonly input: Readonly<I>;
      readonly groups: readonly GroupName<G>[];
    },
    context: AuthorizationContext,
  ): Promise<A>;
  readonly authorizationOutput: Schema<A>;
  readonly authorizationSources: readonly SourceId[];
  readonly authorizationMaxBusinessCalls: 0 | 1;
  pageSize(input: Readonly<I>): number;
  readonly root: RootDefinition<I, B, A>;
  readonly groups: {
    readonly [K in GroupName<G>]: GroupDefinition<I, B, G[K], A>;
  };
  /** Groups that start before all others; the rest start by timeoutMs, the shortest first. */
  readonly groupOrder?: readonly GroupName<G>[];
  readonly policy: ExecutionPolicy;
  readonly limits: QueryLimits;
}

/** Runtime implementation MUST validate and freeze the definition. */
export declare function defineQuery<
  I, B extends Entity, G extends object, A extends object
>(
  definition: QueryDefinition<I, B, G, A>,
): QueryDefinition<I, B, G, A>;

export interface QueryRequest<I, G extends object> {
  readonly protocolVersion: 1;
  readonly query: string;
  readonly input: I;
  readonly defer?: readonly GroupName<G>[];
}

export interface EventMeta {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly seq: number;
}

export type InitialEvent<B extends Entity, G extends object> = EventMeta & {
  readonly type: "initial";
  readonly query: string;
  readonly page: Page<B>;
  readonly pendingGroups: readonly GroupName<G>[];
};

export type PatchEvent<G extends object> = {
  [K in GroupName<G>]: EventMeta & {
    readonly type: "patch";
    readonly group: K;
    readonly items: readonly {
      readonly id: EntityId;
      readonly result: TerminalGroupState<G[K]>;
    }[];
  };
}[GroupName<G>];

export interface CompletionSummary {
  readonly entities: number;
  readonly requestedCells: number;
  readonly ready: number;
  readonly unavailable: number;
  readonly error: number;
  readonly skipped: number;
}

export type PendingResolution<G extends object> = {
  readonly group: GroupName<G>;
  readonly result: FailureState;
};

export type CompleteEvent<G extends object> = EventMeta & {
  readonly type: "complete";
  readonly summary: CompletionSummary;
  readonly elapsedMs: number;
} & (
  | {
      readonly status: "full";
      readonly reason: "finished";
      readonly pendingResolution: readonly [];
    }
  | {
      readonly status: "partial";
      readonly reason:
        | "finished"
        | "deadline"
        | "resource_limit"
        | "server_shutdown";
      readonly pendingResolution: readonly PendingResolution<G>[];
    }
  | {
      readonly status: "failed";
      readonly reason: "internal_error";
      readonly pendingResolution: readonly PendingResolution<G>[];
    }
);

export type QueryEvent<B extends Entity, G extends object> =
  | InitialEvent<B, G>
  | PatchEvent<G>
  | CompleteEvent<G>;

export type CancelReason =
  | "client_disconnected"
  | "consumer_closed"
  | "deadline"
  | "write_failed"
  | "server_shutdown"
  | "internal_error";

export interface LogicalOutcome {
  readonly requestId: string;
  readonly status:
    | "full"
    | "partial"
    | "failed"
    | "cancelled"
    | "preinitial_failed";
  readonly initialAccepted: boolean;
  /** Null if preparation failed before t0 was established. */
  readonly executionElapsedMs: number | null;
  /** Null when no root call completed. */
  readonly rootElapsedMs: number | null;
  readonly requestedGroups: number;
}

export interface CleanupReport {
  readonly requestId: string;
  readonly disposition: "released" | "quarantined";
  readonly cancellationDebt: number;
  /** Local-only HTTP cleanup does not prove remote work stopped. */
  readonly unknownRemoteOutcomes: number;
  readonly transportAcknowledged: boolean;
}

export interface ExecutionHandle<B extends Entity, G extends object> {
  /** Single consumer; early return/throw MUST cancel the execution. */
  readonly events: AsyncIterable<QueryEvent<B, G>>;
  /** Logical result, not proof of network delivery or source shutdown. */
  readonly finished: Promise<LogicalOutcome>;
  /** Always observed by the supervisor; resolves with an explicit report. */
  readonly cleanupDone: Promise<CleanupReport>;
  cancel(reason: CancelReason): void;
  /** Idempotent physical transport ownership acknowledgement, including error paths. */
  transportClosed(): void;
}

/** §7.5: the host supplies owned readers; the envelope stays unknown until validated. */
export interface ExecutionInput {
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly deliveryMode?: "stream" | "aggregate";
  readRequest(context: RequestContext): Promise<unknown>;
  /** Host authentication evidence for the configured identity port, never a trusted identity. */
  readIdentity?(context: RequestContext): Promise<unknown>;
}

export interface QueryEngine {
  /**
   * Acquires a preparation slot before envelope reading, identity or authorization I/O.
   * PreparationLimits are process-wide and fixed at engine construction.
   * The definition is selected from the trusted registry by the validated envelope, never
   * supplied by the client.
   */
  execute<B extends Entity, G extends object>(input: ExecutionInput): ExecutionHandle<B, G>;
}

export type SourceCapabilities = {
  readonly id: SourceId;
  readonly maxBatchSize: number;
  readonly maxDecodedBodyBytes: number;
} & (
  | {
      readonly kind: "postgres";
      readonly cancellation: "active_cancel" | "server_timeout_only";
      readonly capacityScope: "local_and_remote";
    }
  | ({
      readonly kind: "http";
      /** Aborts local transport; never a provider cancellation ack. */
      readonly cancellation: "local_abort";
    } & (
      | {
          readonly capacityScope: "local_io";
          readonly remoteSettlement: { readonly mode: "unconfirmed" };
        }
      | {
          readonly capacityScope: "local_and_remote";
          readonly remoteSettlement: {
            readonly mode: "bounded";
            /** Verified end-to-end remote settlement bound, not fetch timeout. */
            readonly maxDurationMs: number;
            readonly guardMs: number;
          };
        }
    ))
);

export interface SourceLimits {
  readonly capacity: number;
  readonly rootReserve: number;
  /** Concurrent identity/authorization leases, 1..capacity; default max(1, capacity - rootReserve). */
  readonly preparationCapacity?: number;
  /** Largest share of one tenant, 1..capacity; the reserve and queue scale with it. Default capacity. */
  readonly tenantCapacity?: number;
  readonly maxQueuedTasks: number;
  /** What unproven work closes; "source" is for optional sources only. Default "engine". */
  readonly failureScope?: "engine" | "source";
}

export interface ProductsInput {
  readonly categoryId: string;
  readonly pageSize: number;
  readonly sort: "newest" | "priceAsc";
  readonly cursor?: string;
  readonly deliveryContextId?: string;
}

/** Server-only authorization output; excluded from every wire event. */
export interface ProductsAuthorization {
  readonly deliveryContext: {
    readonly contextId: string;
    readonly contextVersion: string;
    readonly providerDestinationToken: string;
  } | null;
}

export interface ProductBase extends Entity {
  readonly name: string;
  readonly priceMinor: string;
  readonly currency: string;
  readonly imageUrl: string | null;
}

export interface ProductGroups {
  readonly reviews: {
    readonly rating: number | null;
    readonly reviewCount: number;
  };
  readonly delivery: {
    readonly estimatedDays: number;
    readonly feeMinor: string;
    readonly currency: string;
  };
}

export const catalogPolicy = {
  preparationTimeoutMs: 200,
  initialTargetMs: 200,
  admissionTimeoutMs: 25,
  requiredDeadlineMs: 800,
  maxDurationMs: 1500,
  maxConcurrentGroups: 2,
  writeIdleTimeoutMs: 250,
  terminalWriteGraceMs: 100,
  cleanupGraceMs: 1000,
} as const satisfies ExecutionPolicy;

export const referencePreparationLimits = {
  maxActivePreparations: 32,
  maxPreparationQueue: 0,
} as const satisfies PreparationLimits;

export const catalogLimits = {
  maxAuthorizedContextBytes: 4_096,
  maxPageSize: 50,
  maxGroups: 4,
  maxEventBytes: 65_536,
  maxResponseBytes: 524_288,
  terminalReserveBytes: 8_192,
  maxBufferedBytes: 131_072,
  maxMaterializedBytes: 524_288,
  maxBaseItemBytes: 1_024,
  maxGroupValueBytes: 768,
} as const satisfies QueryLimits;
```

<a id="appendix-b"></a>

## Appendix B. Bounded NDJSON framing parser

This reference framing layer consumes arbitrary byte chunks, limits bytes/events, validates UTF-8, and emits unknown for subsequent event/protocol validation. It is not a complete SDK. It does not fetch, authorize, validate event shape/sequence/IDs/summary, or require complete. Raw duplicate-key/depth checks must occur before JSON.parse destroys that information; the implemented parser uses the bounded JSON decoder for that purpose.

The HTTP reader owns bounded read waiting, abort/cancel, timers/listeners, and early iterator cleanup. Transport chunk size is outside application control, so avoid accumulating copies. Empty input is valid framing but invalid PQE protocol.

```ts
export interface JsonLimits { readonly maxDepth: number; readonly maxKeys: number; readonly maxArrayItems: number }

/** Scan before JSON.parse so duplicate keys cannot disappear during parsing. */
export function parseBoundedJson(text: string, limits: JsonLimits): unknown {
  let offset = 0;
  let keys = 0;
  const fail = (): never => { throw new Error("INVALID_JSON"); };
  const whitespace = () => { while (/[\t\n\r ]/u.test(text[offset] ?? "x")) offset++; };
  const string = (): string => {
    const start = offset++;
    while (offset < text.length) {
      const character = text[offset++];
      if (character === "\\") { offset++; continue; }
      if (character === '"') {
        const decoded: unknown = JSON.parse(text.slice(start, offset));
        return typeof decoded === "string" ? decoded : fail();
      }
    }
    return fail();
  };
  const value = (depth: number): void => {
    if (depth > limits.maxDepth) fail();
    whitespace();
    const first = text[offset];
    if (first === '"') { string(); return; }
    if (first === "{" || first === "[") {
      offset++;
      whitespace();
      const close = first === "{" ? "}" : "]";
      if (text[offset] === close) { offset++; return; }
      const seen = new Set<string>();
      let count = 0;
      while (offset < text.length) {
        if (first === "{") {
          if (text[offset] !== '"') fail();
          const key = string();
          if (seen.has(key) || ++keys > limits.maxKeys) fail();
          seen.add(key);
          whitespace();
          if (text[offset++] !== ":") fail();
        } else if (++count > limits.maxArrayItems) fail();
        value(depth + 1);
        whitespace();
        const delimiter = text[offset++];
        if (delimiter === close) return;
        if (delimiter !== ",") fail();
        whitespace();
      }
      fail();
    }
    const literal = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/u.exec(text.slice(offset));
    if (!literal) fail();
    offset += literal?.[0].length ?? 0;
  };
  value(0);
  whitespace();
  if (offset !== text.length) fail();
  return JSON.parse(text) as unknown;
}

/** Bounded framing only. Event schemas/protocol state are separate layers. */
export interface FramingLimits {
  readonly maxEventBytes: number;
  readonly maxResponseBytes: number;
  readonly maxEvents: number;
}

export type FramingErrorCode =
  | "INVALID_LIMITS"
  | "RESPONSE_TOO_LARGE"
  | "EVENT_TOO_LARGE"
  | "TOO_MANY_EVENTS"
  | "EMPTY_EVENT"
  | "BOM_NOT_ALLOWED"
  | "INVALID_UTF8"
  | "INVALID_JSON"
  | "TRUNCATED_EVENT";

export class PqeFramingError extends Error {
  override readonly name = "PqeFramingError";

  constructor(readonly code: FramingErrorCode) {
    super(code);
  }
}

export async function* parseNdjson(
  chunks: AsyncIterable<Uint8Array>,
  limits: FramingLimits,
): AsyncGenerator<unknown, void, unknown> {
  const validPositiveInteger = (value: number): boolean =>
    Number.isSafeInteger(value) && value > 0;

  if (
    !validPositiveInteger(limits.maxEventBytes) ||
    !validPositiveInteger(limits.maxResponseBytes) ||
    !validPositiveInteger(limits.maxEvents) ||
    limits.maxEventBytes > 65_536 ||
    limits.maxResponseBytes > 524_288 ||
    limits.maxEvents > 6
  ) {
    throw new PqeFramingError("INVALID_LIMITS");
  }

  // Reserve one byte for LF; CR, if present, counts towards the line limit.
  const lineBuffer = new Uint8Array(limits.maxEventBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let used = 0;
  let responseBytes = 0;
  let eventCount = 0;

  for await (const chunk of chunks) {
    responseBytes += chunk.byteLength;
    if (responseBytes > limits.maxResponseBytes) {
      throw new PqeFramingError("RESPONSE_TOO_LARGE");
    }

    let offset = 0;
    while (offset < chunk.byteLength) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.byteLength : newline;
      const segment = chunk.subarray(offset, end);

      if (used + segment.byteLength + 1 > limits.maxEventBytes) {
        throw new PqeFramingError("EVENT_TOO_LARGE");
      }
      lineBuffer.set(segment, used);
      used += segment.byteLength;

      if (newline === -1) break;

      let payloadLength = used;
      if (payloadLength > 0 && lineBuffer[payloadLength - 1] === 0x0d) {
        payloadLength -= 1;
      }
      if (payloadLength === 0) {
        throw new PqeFramingError("EMPTY_EVENT");
      }
      if (
        payloadLength >= 3 &&
        lineBuffer[0] === 0xef &&
        lineBuffer[1] === 0xbb &&
        lineBuffer[2] === 0xbf
      ) {
        throw new PqeFramingError("BOM_NOT_ALLOWED");
      }

      let text: string;
      try {
        text = decoder.decode(lineBuffer.subarray(0, payloadLength));
      } catch {
        throw new PqeFramingError("INVALID_UTF8");
      }

      let value: unknown;
      try {
        value = parseBoundedJson(text, { maxDepth: 12, maxKeys: 4096, maxArrayItems: 200 });
      } catch {
        throw new PqeFramingError("INVALID_JSON");
      }

      eventCount += 1;
      if (eventCount > limits.maxEvents) {
        throw new PqeFramingError("TOO_MANY_EVENTS");
      }

      used = 0;
      offset = newline + 1;
      yield value;
    }
  }

  if (used !== 0) {
    throw new PqeFramingError("TRUNCATED_EVENT");
  }
}
```

<a id="appendix-c"></a>

## Appendix C. Input schema and domain bounds

### C.1. Full reference request

This schema validates raw input before normalization. After successful validation, set omitted pageSize to 18 and defer to []; mutating validator defaults are not required. It is a generated/reference contract, not permission to maintain independently drifting schema/type sources. The local slice intentionally supports only its documented narrower fixed catalog operation.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "PQE products.list.v1 request",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "protocolVersion",
    "query",
    "input"
  ],
  "properties": {
    "protocolVersion": {
      "const": 1
    },
    "query": {
      "const": "products.list.v1"
    },
    "input": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "categoryId",
        "sort"
      ],
      "properties": {
        "categoryId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 128
        },
        "pageSize": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50
        },
        "sort": {
          "enum": [
            "newest",
            "priceAsc"
          ]
        },
        "cursor": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2048
        },
        "deliveryContextId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 128
        }
      }
    },
    "defer": {
      "type": "array",
      "maxItems": 2,
      "uniqueItems": true,
      "items": {
        "enum": [
          "reviews",
          "delivery"
        ]
      }
    }
  },
  "allOf": [
    {
      "if": {
        "required": [
          "defer"
        ],
        "properties": {
          "defer": {
            "contains": {
              "const": "delivery"
            }
          }
        }
      },
      "then": {
        "properties": {
          "input": {
            "required": [
              "deliveryContextId"
            ]
          }
        }
      }
    }
  ]
}
```

maxLength is not UTF-8 byte accounting. Enforce body/depth/duplicate-key/key-count rules, category/context≤128 UTF-8 bytes, cursor≤2 KiB ASCII, no control characters, cryptographic cursor binding, and actual delivery context ownership.

### C.2. Outputs and cross-field checks

| Value                     | Rule                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| Authorized DTO            | Server-only, ≤4 KiB; null delivery context iff group not requested; checked input/scope ownership |
| Authorized context fields | ID≤128 bytes, version≤64, destination token≤512; nonempty, no controls/unknown keys               |
| Product ID                | Canonical lowercase UUID from read model, same form in every group                                |
| Name                      | Nonempty, ≤256 UTF-8 bytes, no controls; render as text                                           |
| priceMinor/feeMinor       | Canonical nonnegative decimal integer string and exact value≤9223372036854775807                  |
| Currency                  | Supported uppercase code matching trusted scope, not regex alone                                  |
| Image URL                 | Null or HTTPS allowed host, ≤512 bytes, no credentials; validate before rendering                 |
| Rating/count              | Count integer 0..2147483647; rating null iff zero, otherwise finite 0..5                          |
| Estimated days            | Integer 0..365 unless versioned domain contract changes                                           |
| Delivery currency         | Matches base; no implicit conversion                                                              |
| observedAt                | Real source observation in UTC; omission is not fabricated freshness                              |
| Page                      | Unique IDs, 0..requested size; no internal cursor/routing fields                                  |
| pageInfo                  | True requires last-returned-item cursor; false requires null                                      |
| Patch                     | Exact initial ID set, requested unpatched group, terminal values                                  |
| Summary                   | Nonnegative safe integers matching accepted cells/events                                          |

Minor units do not imply two decimal places for every currency; formatting uses currency metadata and avoids unsafe Number conversion. Strict union branches require only their appropriate value/reason/code fields and reject mixed/unknown keys. Non-JSON runtime values are prohibited.

<a id="appendix-d"></a>

## Appendix D. Reproducible checks of code appendices

### D.1. Commands

Extract Appendix A as contracts.ts, B as byte-parser.ts, and D.2 as parser.test.mjs into an ESM directory. Use an already installed pinned compiler; these commands do not download packages.

```bash
tsc --ignoreConfig contracts.ts byte-parser.ts \
  --target ES2023 --module NodeNext --moduleResolution NodeNext \
  --lib ES2023,DOM --strict --noUncheckedIndexedAccess \
  --exactOptionalPropertyTypes --useUnknownInCatchVariables \
  --noImplicitOverride --noFallthroughCasesInSwitch \
  --noUnusedLocals --noUnusedParameters \
  --verbatimModuleSyntax --declaration --outDir compiled

node --test parser.test.mjs
```

### D.2. Framing and example tests

These test the reference framing implementation and one stream fixture, not a complete generic protocol validator. The full runtime qualification matrix is §25.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNdjson, PqeFramingError } from './compiled/byte-parser.js';

const encode = s => new TextEncoder().encode(s);
const limits = { maxEventBytes: 65536, maxResponseBytes: 524288, maxEvents: 6 };
async function* source(chunks) { for (const c of chunks) yield c; }
async function parse(chunks, config = limits) {
  const out = [];
  for await (const event of parseNdjson(source(chunks), config)) out.push(event);
  return out;
}
async function rejects(chunks, code, config = limits) {
  await assert.rejects(parse(chunks, config), e => e instanceof PqeFramingError && e.code === code);
}
const events = [
  {
    "protocolVersion": 1,
    "requestId": "r-example-001",
    "seq": 0,
    "type": "initial",
    "query": "products.list.v1",
    "page": {
      "items": [
        {
          "id": "00000000-0000-4000-8000-000000000001",
          "name": "Стул",
          "priceMinor": "12000",
          "currency": "GEL",
          "imageUrl": null
        }
      ],
      "pageInfo": {
        "endCursor": null,
        "hasNextPage": false
      }
    },
    "pendingGroups": [
      "reviews",
      "delivery"
    ]
  },
  {
    "protocolVersion": 1,
    "requestId": "r-example-001",
    "seq": 1,
    "type": "patch",
    "group": "reviews",
    "items": [
      {
        "id": "00000000-0000-4000-8000-000000000001",
        "result": {
          "status": "ready",
          "value": {
            "rating": 4.7,
            "reviewCount": 83
          }
        }
      }
    ]
  },
  {
    "protocolVersion": 1,
    "requestId": "r-example-001",
    "seq": 2,
    "type": "complete",
    "status": "partial",
    "reason": "deadline",
    "pendingResolution": [
      {
        "group": "delivery",
        "result": {
          "status": "error",
          "code": "DEADLINE_EXCEEDED"
        }
      }
    ],
    "summary": {
      "entities": 1,
      "requestedCells": 2,
      "ready": 1,
      "unavailable": 0,
      "error": 1,
      "skipped": 0
    },
    "elapsedMs": 1500
  }
];
const fixture = encode(events.map(x => JSON.stringify(x)).join('\n') + '\n');

test('the document wire fixture decodes exactly', async () => {
  assert.deepEqual(await parse([fixture]), events);
});

test('every two-way byte boundary preserves complete document events', async () => {
  for (let i = 0; i <= fixture.length; i++) {
    assert.deepEqual(await parse([fixture.slice(0, i), fixture.slice(i)]), events);
  }
});

test('one byte per chunk including Unicode and emoji', async () => {
  const values = [{ text: 'Стул 🪑 ქართული', n: 1 }, { done: true }];
  const bytes = encode(values.map(x => JSON.stringify(x)).join('\n') + '\n');
  assert.deepEqual(await parse(Array.from(bytes, b => new Uint8Array([b]))), values);
});

test('1000 deterministic randomized chunk partitions', async () => {
  let seed = 0x12345678;
  for (let run = 0; run < 1000; run++) {
    const chunks = [];
    for (let offset = 0; offset < fixture.length;) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const size = 1 + seed % 113;
      chunks.push(fixture.slice(offset, offset + size));
      offset += size;
    }
    assert.deepEqual(await parse(chunks), events);
  }
});

test('CRLF framing including split CR/LF', async () => {
  assert.deepEqual(await parse([encode('{}\r'), encode('\n{"a":1}\r\n')]), [{}, { a: 1 }]);
});

test('escaped newline is payload, not framing', async () => {
  assert.deepEqual(await parse([encode('{"x":"a\\nb"}\n')]), [{ x: 'a\nb' }]);
});

test('event size includes LF and CR', async () => {
  assert.deepEqual(await parse([encode('{}\n')], { ...limits, maxEventBytes: 3 }), [{}]);
  await rejects([encode('{}\r\n')], 'EVENT_TOO_LARGE', { ...limits, maxEventBytes: 3 });
});

test('event limit is enforced across fragmented chunks', async () => {
  await rejects([encode('{"long":'), encode('"xxxxxxxx"}\n')], 'EVENT_TOO_LARGE', { ...limits, maxEventBytes: 12 });
});

test('response byte cap is enforced', async () => {
  await rejects([encode('{}\n'), encode('{}\n')], 'RESPONSE_TOO_LARGE', { ...limits, maxResponseBytes: 5 });
});

test('event count cap is enforced', async () => {
  await rejects([encode('{}\n{}\n')], 'TOO_MANY_EVENTS', { ...limits, maxEvents: 1 });
});

test('empty LF and CRLF records fail', async () => {
  await rejects([encode('\n')], 'EMPTY_EVENT');
  await rejects([encode('\r\n')], 'EMPTY_EVENT');
});

test('BOM is rejected on first and subsequent lines', async () => {
  await rejects([encode('\ufeff{}\n')], 'BOM_NOT_ALLOWED');
  await rejects([encode('{}\n\ufeff{}\n')], 'BOM_NOT_ALLOWED');
});

test('invalid UTF-8 is rejected instead of replacement decoding', async () => {
  await rejects([new Uint8Array([0x7b,0x22,0x78,0x22,0x3a,0x22,0xc3,0x28,0x22,0x7d,0x0a])], 'INVALID_UTF8');
});

test('invalid JSON is rejected', async () => {
  await rejects([encode('{"x":}\n')], 'INVALID_JSON');
});

test('missing terminal LF is rejected even for valid JSON', async () => {
  await rejects([encode('{}')], 'TRUNCATED_EVENT');
});

test('empty stream returns zero records: protocol layer decides validity', async () => {
  assert.deepEqual(await parse([]), []);
});

test('invalid configuration is rejected before allocation', async () => {
  for (const bad of [0, -1, NaN, Infinity, 1.5, 65537]) {
    await rejects([], 'INVALID_LIMITS', { ...limits, maxEventBytes: bad });
  }
});

test('early consumer return closes the owned upstream iterable', async () => {
  let closed = false;
  async function* tracked() {
    try { yield encode('{}\n{}\n'); } finally { closed = true; }
  }
  for await (const event of parseNdjson(tracked(), limits)) {
    assert.deepEqual(event, {});
    break;
  }
  assert.equal(closed, true);
});

test('source failure propagates without becoming a successful EOF', async () => {
  async function* broken() {
    yield encode('{}\n');
    throw new Error('source broke');
  }
  await assert.rejects(async () => {
    for await (const _event of parseNdjson(broken(), limits)) { /* consume */ }
  }, /source broke/);
});

test('document stream has correct IDs, ordering, terminal states and summary', () => {
  const [initial, patch, complete] = events;
  assert.equal(initial.seq, 0);
  assert.equal(patch.seq, 1);
  assert.equal(complete.seq, 2);
  assert.ok(events.every(e => e.protocolVersion === 1 && e.requestId === initial.requestId));
  const ids = initial.page.items.map(x => x.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(patch.items.map(x => x.id), ids);
  assert.ok(initial.pendingGroups.includes(patch.group));
  const counts = { entities: ids.length, requestedCells: ids.length * initial.pendingGroups.length, ready: 0, unavailable: 0, error: 0, skipped: 0 };
  const closed = new Set([patch.group]);
  for (const item of patch.items) counts[item.result.status]++;
  for (const resolution of complete.pendingResolution) {
    assert.ok(initial.pendingGroups.includes(resolution.group));
    assert.ok(!closed.has(resolution.group));
    closed.add(resolution.group);
    assert.ok(['error','skipped'].includes(resolution.result.status));
    counts[resolution.result.status] += ids.length;
  }
  assert.equal(closed.size, initial.pendingGroups.length);
  assert.deepEqual(complete.summary, counts);
  assert.equal(complete.status, 'partial');
  assert.ok(counts.error + counts.skipped > 0);
});
```

### D.3. Inherited v1.0 preparation evidence (25 October 2026)

The source document reported TypeScript 5.8.3 compilation, 20 passing parser tests, all two-way/one-byte/1000 deterministic random partitions, negative framing/iterator cases, checked wire summary, 16 request-schema cases, and Markdown references. Its runtime was Node 22.16.0, not target Node 24 qualification. This is historical inherited evidence, not new execution.

### D.4. Executed v1.1 document checks (26 October 2026)

Extracted declarations/parser compiled with strict flags using TypeScript 6.0.3 and Node 24.13.0. All 20 appendix parser/fixture tests passed. Structure checks covered 34 fenced blocks, 8 JSON blocks, 37 unique anchors, all local links, and 26 source definitions. Wire JSON/schema/event/cell/page examples and the reference byte parser were unchanged from v1.0. The request-schema 16-case suite was not rerun; only syntax/unchanged content was confirmed.

### D.5. Language and implementation revision

v1.2 makes normative prose English and records DDD boundaries without converting earlier evidence into engine qualification. v1.3 records direct PostgreSQL qualification (§14.9); v1.4 adds local debt recovery/faults (§14.10, §25.7); v1.5 defines the isolated local soak (§25.8); v1.6 records the local multi-instance budget, shutdown and generation debt (§25.9); v1.7 adds local coordinator SIGKILL recovery (§25.10) and ESLint/Prettier quality gates. Reference snippets remain declarations/examples; current code and executed scope are recorded in [implementation-status.md](implementation-status.md), [native qualification](evidence/postgres/qualification.md), [load/fault evidence](evidence/resilience/report.md), the [soak plan](soak-plan.md), [fleet report](evidence/fleet/report.md) and [evidence/benchmark.md](evidence/benchmark.md).

No appendix compilation/parser result proves real PostgreSQL cancellation, a production network path, capacity, security, soak behavior, or release readiness. Newly authored resource/HTTP/D tests require actual implementation execution. Production checkboxes remain open.

<a id="appendix-e"></a>

## Appendix E. Primary technical sources

Original source review date: 25 October 2026. Sources describe platform behavior, not PQE latency hypotheses or custom policies. Pin exact runtime/driver/infrastructure versions and qualify their matrix at release.

**[S01] Node.js 24 LTS release.**

[Node.js 24 LTS release](https://nodejs.org/en/blog/release/v24.22.1)

**[S02] Node.js HTTP headers, writes and lifecycle.**

[Node.js HTTP headers, writes and lifecycle](https://nodejs.org/download/release/latest-v24.x/docs/api/http.html)

**[S03] Node.js monotonic performance measurements.**

[Node.js monotonic performance measurements](https://nodejs.org/download/release/latest-v24.x/docs/api/perf_hooks.html)

**[S04] Node.js AbortController and AbortSignal.**

[Node.js AbortController and AbortSignal](https://nodejs.org/download/release/latest-v24.x/docs/api/globals.html)

**[S05] DataLoader request-local batching and memoization.**

[DataLoader request-local batching and memoization](https://github.com/graphql/dataloader)

**[S06] WHATWG Fetch: requests, body streams and cancellation.**

[WHATWG Fetch: requests, body streams and cancellation](https://fetch.spec.whatwg.org/)

**[S07] WHATWG Encoding: UTF-8 decoding and errors.**

[WHATWG Encoding: UTF-8 decoding and errors](https://encoding.spec.whatwg.org/)

**[S08] Node.js Streams: backpressure and high-water marks.**

[Node.js Streams: backpressure and high-water marks](https://nodejs.org/download/release/latest-v24.x/docs/api/stream.html)

**[S09] RFC 9457 Problem Details.**

[RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html)

**[S10] PostgreSQL 17 connection defaults and timeouts.**

[PostgreSQL 17 connection defaults and timeouts](https://www.postgresql.org/docs/17/runtime-config-client.html)

**[S11] node-postgres transactions on one checked-out client.**

[node-postgres transactions on one checked-out client](https://node-postgres.com/features/transactions)

**[S12] PostgreSQL transaction-local set_config.**

[PostgreSQL transaction-local set_config](https://www.postgresql.org/docs/17/functions-admin.html)

**[S13] node-postgres pool acquisition, release and events.**

[node-postgres pool acquisition, release and events](https://node-postgres.com/apis/pool)

**[S14] PostgreSQL CancelRequest semantics.**

[PostgreSQL CancelRequest semantics](https://www.postgresql.org/docs/17/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS)

**[S15] node-postgres parameterized values.**

[node-postgres parameterized values](https://node-postgres.com/features/queries)

**[S16] PgBouncer pooling compatibility.**

[PgBouncer pooling compatibility](https://www.pgbouncer.org/features.html)

**[S17] React useSyncExternalStore and stable snapshots.**

[React useSyncExternalStore and stable snapshots](https://react.dev/reference/react/useSyncExternalStore)

**[S18] PostgreSQL LIMIT, OFFSET and ordering.**

[PostgreSQL LIMIT, OFFSET and ordering](https://www.postgresql.org/docs/17/queries-limit.html)

**[S19] PostgreSQL transaction isolation.**

[PostgreSQL transaction isolation](https://www.postgresql.org/docs/17/transaction-iso.html)

**[S20] OWASP unrestricted resource consumption.**

[OWASP unrestricted resource consumption](https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/)

**[S21] PostgreSQL row security policies and bypass roles.**

[PostgreSQL row security policies and bypass roles](https://www.postgresql.org/docs/17/ddl-rowsecurity.html)

**[S22] Nginx proxy module buffering.**

[Nginx proxy module buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

**[S23] Prometheus metric naming, units and labels.**

[Prometheus metric naming, units and labels](https://prometheus.io/docs/practices/naming/)

**[S24] OpenTelemetry tracing API and span lifecycle.**

[OpenTelemetry tracing API and span lifecycle](https://opentelemetry.io/docs/specs/otel/trace/api/)

**[S25] TypeScript strict compiler mode.**

[TypeScript strict compiler mode](https://www.typescriptlang.org/tsconfig/strict.html)

**[S26] GraphQL.js experimental incremental execution.**

[GraphQL.js experimental incremental execution](https://www.graphql-js.org/docs/defer-stream/)

### Historical authorized overnight rc7 continuation

The later direct human overnight permission is concretely recorded by [rc7 authorization](evidence/pro/2026-10-29T19-34-16.585Z-control-v6-native/rc7-authorization.json), bound to [the finite continuation manifest](evidence/pro/2026-10-29T19-34-16.585Z-control-v6-native/continuation-proposal.json) SHA-256 `59be37959c2ec06f2b94938172816fac6fc3e82f73c31c0897fe177ed1c9089d`. At that checkpoint, the active guarded set was `candidate-20261029-rc7`, rooted at `.runtime/candidate-20261029-rc7/profiles`, with PG17/PG18/control ports 57332/58332/59332 and fixed UUIDs `b057b18b-12c4-4628-b5a5-f52eea8019ac`, `f7874d79-8f65-41a8-ba36-ddc0347fb9a8` and `24dc324b-e641-4987-94a5-f220604f3967`. Its provider UUID is `a2e270e9-c264-4a21-b479-be57a32b6ca2`. This records one new physical qualification set and custody of the exact two retained native guards; all nine earlier sets, every old row/xmin/allocation, container state, volume, credential boundary and failed campaign remain preserved. Rc6's unidentified authorization operation remains charged at 13 PostgreSQL/six provider units. The source and control/provider envelopes remain 63/64 and 28/64. No debt release, source-incarnation retirement, old-container parking/deletion, external publication or deployment is implied. The guarded installation of the new lookup passed, but native execution was refused by rc6's historical ownership preflight. Its structural lock-lifetime correction is not a proven historical cause. Complete native conformance, one successor artifact freeze, independent exact review and both unchanged two-hour soaks remain outstanding.

### Authorized rc10 qualification continuation, 4 November 2026

At that checkpoint, the guarded selection was `candidate-20261104-rc10`, explicitly authorized by [the human grant](evidence/pro/2026-11-04T03-21-50.287Z-postgres-races/rc10-authorization.json) and [finite manifest](evidence/pro/2026-11-04T03-21-50.287Z-postgres-races/clean-profile-continuation-proposal.json), SHA-256 `be25db014ca2c0e9cef5459c71150f146f2bd303a08b79d5419cfe372613b09e`. Its root is `.runtime/candidate-20261104-rc10/profiles/`. PG17, PG18 and control ports are 59632, 60632 and 61632; their fixed cluster UUIDs are `727b7c10-9c06-44fe-9dab-e4f1ff675571`, `a552d7b2-6110-4171-8594-354165e012f5` and `2a966180-ae38-430f-9fe5-30bb89bafabc`. The provider UUID is `383425d4-5515-4c8c-abe0-a898df7b9b74`.

This grant covers exactly one new three-database/six-volume profile and reversible parking of exactly three identity-verified quiescent rc9 database containers after complete history and actor/physical absence checks. All old containers, volumes, data, ledgers, allocations, unknown counters and failed campaigns remain retained. The rc9 orphan `3d52ddd5-c19c-43c9-b2fb-7d64173eb07f` and its two unidentified acquisitions remain charged at 13 PostgreSQL/six provider units on their original physical servers. Parking and the new server identities never prove settlement or release that debt.

Preserve the manifest's exact images, resources, durability and deadlines, the 63/64 source envelope and separate 28/64 control/provider envelope. Require at least 20 GiB free before each profile creation and 15 GiB before each campaign. This selection authorizes no rc11, extra parking, old-debt release, external publication or deployment. Scoped installation and component passes are separate from the required successor exact review, original 600-second nominal prerequisite, complete frozen pipeline and unchanged sequential two-hour PG17/TLS and PG18/TLS soaks. See the [current component checkpoint](implementation-status.md#latest-rc10-qualification).

### Authorized rc11 qualification continuation, 4 November 2026

At that historical checkpoint, the guarded selection was `candidate-20261104-rc11`, rooted at `.runtime/candidate-20261104-rc11/profiles/`. The [direct human grant](evidence/pro/2026-11-04T10-37-14.632Z-performance-pg17-control-witness/rc11-authorization.json) binds [finite manifest](evidence/pro/2026-11-04T10-37-14.632Z-performance-pg17-control-witness/rc11-continuation-proposal.json), SHA-256 `2ceda6cdea899cc4ada9c10964987410b25454f2417c2ee1000b2bb35f6cebcd`. Fixed PG17/PG18/control UUIDs are `726983b8-774f-4451-a013-a16f6feff014`, `6d0e5e4c-e2e3-4c62-98aa-d7b63aa1834e` and `113b240a-970f-4fdb-b25f-7930f09d2111`; ports are 59732/60732/61732. Provider UUID is `a019c354-90ba-4950-984d-e8cde1254a64`. Immutable real container identities are pinned in the profile and quiet-audit composition.

This grant covers one new three-database/six-volume set, reversible parking of exactly the three original quiescent rc10 databases and clearing exactly 606 historical unpacked image-context cache roots after complete lossless archival proof and fresh comparisons. These actions are completed. The archive, actual artifacts, old databases/containers/volumes/rows/allocations/unknown counters/journals/fencing records and failed campaigns remain. Rc10 retains 39 PostgreSQL/18 provider units, including its unidentified authorization:2908 acquisition. Separate reviewed current-bootstrap custody recovery releases only its three original guards after complete protected-state/seal equality and positive original-actor absence, with no SQL write or debt release.

Preserve exact manifest images, TLS, resources, durability, Docker RAM8092 MiB, all deadlines/thresholds and the 63/64 source plus separate 28/64 control/provider envelopes. Require at least 20 GiB before each new database creation and 15 GiB before each campaign. No further profile, other parking/deletion, old-debt release, external publication/deployment or licensing choice is authorized. See [the executed component checkpoint](implementation-status.md#latest-rc11-ready-pair). Installation, Fast contracts, packed consumers and actual-image browser conformance are separate from the required successor exact review, original 600-second prerequisite, complete frozen qualification and sequential uninterrupted PG17/TLS and PG18/TLS 7200-second active soaks. Neither soak has started at this checkpoint.

### Authorized M5 rc12 qualification continuation, 12 November 2026

The current explicit selection is `candidate-20261112-m5-rc12`, authorized by [direct approval](evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/rc12-authorization.json) of immutable [plan version 2](evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/readiness-and-target-plan.json). Only the named M5 daemon, local Unix socket, three fresh Docker profiles and separate fresh native 17.6 target are admitted. Copied historical runtimes remain inert; transport defaults cannot select them. Exact physical seals, resource/settings and TLS checks precede dependent work. See the [verified prerequisite module and remaining gates](evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/module-report.md).

Qualification root generation explicitly requires critical CA:true across supported OpenSSL implementations. The [file-only correction](evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/ca-correction.json) on the three new rc12 roots preserves original certificates/seals, identical CA keys and leaf certificates, physical servers and all database data. Strict isolated browser trust remains enabled; no global trust store changes. Original production deadlines, workload/resource/acceptance definitions, 63/64 and 28/64 envelopes, required independent review/full release pipeline and both sequential 7200-second soaks remain unchanged. The first witness invocation failed before offered load. One directly authorized additional invocation then passed 18,000/18,000 outcomes over the original 600 seconds; both allowances are consumed. A subsequent comparison exposed backward VM clock corrections. The [scoped clock-owner repair](evidence/pro/2026-11-12T20-24-03.922Z-performance-pg17-comparison/clock-repair-report.md), receipt SHA-256 `a493fc15eefc5e809a3146ce17b64204f9e48db804ba0d592ceb2cbd51fd5790`, removes only CAP_SYS_TIME from the existing guest-agent while retaining NTP; no application age gate, SQL snapshot, physical target or numeric constraint changes. Both corrected-clock HTTP/1.1 comparisons subsequently pass, retaining their original topology. The [transport/admission repair](evidence/pro/2026-11-12T21-59-47.197Z-performance-pg17-stress/admission-module-report.md) follows two preserved stress failures; affected h2 loaded gates and final release qualification remain required.

### Bounded host preparation for the Mac PRO qualification profile

Before spawning any managed PRO test process, the existing runner requires at least 4 GiB estimated available host memory and no more than 5 MiB/s combined swap-in/out traffic for three complete five-second intervals. A separate preparation window is bounded to 60 seconds; it does not extend any application, SQL, ACK, provider, test or active-workload deadline. The Mac adapter reads bounded `memory_pressure -Q` and `vm_stat` output with a fixed locale, at most 16 KiB per command and at most one second per command within the remaining preparation window. Available bytes are a conservative integer estimate from the reported free percentage and physical memory; swap deltas retain exact uint64 counters and page geometry.

Both original observer commands remain owned until process exit and pipe closure, even if one fails or cancellation occurs. Missing, malformed, duplicate, unavailable, reset, late or aborted observations cannot establish readiness. Memory pressure or excess paging resets stability. Persist the fixed policy, bounded sanitized observations and readiness outcome before test startup. Ineligibility records a failed preflight/outcome and starts no test child, worker, generation or source connection. This read-only prerequisite changes no host, Docker, PostgreSQL, resource, durability or debt setting.

Every passing workload preserves its uninterrupted duration and all original offered-load, outcome, latency, memory, physical-cleanup and debt gates. An unexpected acceptance failure stops new offered traffic and retains the failed partial campaign/checkpoint; it never becomes a shorter passing run. Do not discard failures, restart a measurement clock or combine interrupted intervals because contention appears later. A quiet-host preparation pass is not sustainable-load acceptance or proof of a unique historical I/O cause. The [component checkpoint](implementation-status.md#latest-host-memory-readiness) records actual verification; complete frozen qualification and both original sequential two-hour profiles remain required.
