# ADR 006: limit the active requests of one tenant

Date: 24 December 2026. Status: **proposed**. Nothing is implemented; the owner's approval is needed because the change adds limits and a new outcome.

## Context

One busy customer can take the whole process away from the others. Today a tenant only affects the order of waiting work: queues are served tenant by tenant. Nothing counts what a tenant already holds, and the resource that runs out first, memory, has no queue at all.

Simulated on the real engine with virtual time: five small tenants send 2 requests per second each, one large tenant sends 100. Each request reads 18 rows, authorization, root and reviews from one database (20 slots) and delivery from a small service (6 slots). Values are averages of three seeds.

| Small tenants' requests that return the full page | 128 MiB (10 requests fit) | 512 MiB (41 fit) |
| ------------------------------------------------- | ------------------------: | ---------------: |
| Without the large tenant                          |                     100 % |            100 % |
| Today, with the large tenant                      |                      26 % |             37 % |
| At most 8 active requests per tenant              |                      58 % |            100 % |
| At most 4 active requests per tenant              |                      95 % |            100 % |

The large tenant gains too. At 512 MiB it completes 867 full pages in 45 simulated seconds with a limit of 8 and 95 today, because the engine no longer starts requests whose groups then find no free slot.

The specification already asks for this: "trusted tenant/principal quotas" (§10.1), applied after the identity is verified (§10.2), with the answer 429 `RATE_LIMITED` (§13). The code is in the public list, but nothing produces it.

## Decision

**1. Two optional engine limits.** Both default to absent, which is today's behaviour.

| Field in `EngineLimits` | Counts active requests of          | For                                              |
| ----------------------- | ---------------------------------- | ------------------------------------------------ |
| `tenantRequests`        | one verified tenant                | A large customer crowding out small ones         |
| `principalRequests`     | one verified principal in a tenant | One user or AI assistant crowding out colleagues |

The second limit is needed because the first one alone moves the problem inside the tenant. An assistant sends 20 requests at once every second while four colleagues work normally (128 MiB): the colleagues get 93 % full pages today, 86 % with 8 per tenant, and 98 % with 8 per tenant and 3 per principal.

- A request takes its place right after its identity is verified and before authorization, so a refused request costs no authorization, root or group call.
- It keeps the place until the execution is released: also while a cancelled request is still being cleaned up, and while it is quarantined. Sending and cancelling quickly therefore does not get around the limit.
- A request above the limit is refused at once with 429 `RATE_LIMITED`. It does not wait, because a waiting request would hold a preparation slot and memory that other tenants need. There is no `Retry-After`: the engine cannot know when a place will be free. The packaged clients do not retry.
- Streams, JSON answers and enrichment count alike.
- A request without a principal (`principalId: null`) counts only towards its tenant.

**2. An optional share of a source.** `SourceAdapter.tenantCapacity`, from 1 to `capacity`, also in the configuration of the packaged sources. A request limit does not protect a source that has fewer slots than the limit. With delivery calls of 500 ms on 6 slots without a queue, a large tenant at 60 requests per second and small ones at 1:

| Setting                                                  | Small tenants' full pages |
| -------------------------------------------------------- | ------------------------: |
| Today                                                    |                      15 % |
| 8 requests per tenant                                    |                      38 % |
| 8 requests per tenant, 10 of 20 and 3 of 6 slots at most |                      79 % |
| Without the large tenant                                 |                      98 % |

The share behaves like a smaller copy of the source, so one number is enough:

- the tenant holds at most `tenantCapacity` leases of all classes together;
- the root reserve scales with it, rounded up, but at least one lease stays usable for other work. Without this a tenant's slow groups delay its own pages: with groups of 600 ms the 95th percentile of its first pages was 191 ms instead of 99;
- its waiting calls may fill the same share of the queue, so one tenant cannot fill it;
- a call waiting only for its own tenant's share does not block other tenants, including calls that never wait (`optionalAdmission: "reject_if_busy"`).

Refused calls keep their existing outcomes: groups are `skipped / overloaded`, a refused root is 503.

**3. Identity calls are outside both limits.** The tenant is not known yet. They stay bounded by the preparation limits. The implementation must mark them explicitly, because today they all carry the placeholder tenant `preparation` and would share one tenant's slots.

**4. Tenant names stay out of telemetry.** The telemetry reasons gain `rate_limited`. A new `engine.scopes.snapshot()` returns counts only: active tenants and principals, and refusals by each limit. The host knows who received a 429 from its own access log.

## Choosing the number

`engine.memoryPlan()` returns `maxExecutions`, the number of such requests that fit in memory. A useful limit is at most

`maxExecutions / (tenants expected to be busy at the same time + 1)`.

| Memory, busy tenants | Rule gives | Measured full pages of small tenants                 |
| -------------------- | ---------: | ---------------------------------------------------- |
| 128 MiB, one         |          5 | 95 % with 4, 58 % with 8, 26 % with 12 (no effect)   |
| 512 MiB, three       |         10 | 99 % with 4, 100 % with 8, 82 % with 12 (32 % today) |

The price is unused capacity when only one tenant is active. A tenant alone at 30 requests per second gets 91 % full pages today, 92 % with a limit of 12, 77 % with 8 and 43 % with 4. That is why the raw API sets no default. The planned high-level API can calculate one from `memoryBytes` and show it in `explain()`.

## Why the invariants hold

- _Settlement needs proof._ A place is returned only together with the execution, on the same proof.
- _Everything is owned and bounded._ The execution owner owns the place and releases it once. The counters exist only for tenants with active requests, so their number cannot exceed that of the requests.
- _Identity is server-side._ Only the verified identity is counted, never a header or a field of the request.
- _Protocol v1 is fixed._ `RATE_LIMITED` and `skipped / overloaded` already exist. No new event, status or code.

## Not covered

- **Several processes.** Each process counts for itself, so a tenant can reach the limit once per process. A fleet-wide limit would need a coordination call for every request.
- **Floods before the identity is known.** Each such request briefly holds a preparation slot and up to 10 MiB. Of 20 requests sent at the same moment into 128 MiB, most got 503 before the limit could apply. A rate limit in the gateway or host remains necessary.
- **Requests per minute.** This limits concurrency, not a rate or a commercial quota.

## Alternatives

| Alternative                                            | Why not                                                                                                                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only a share per source                                | Requests then wait while holding memory: 15 % instead of 26 % at 128 MiB, at 512 MiB 79 %, less than a request limit gives                                                                      |
| A soft limit: more is allowed while the engine is idle | Measured with 4, and more below 12 in total: 92 % for a tenant alone and 98 % for small tenants beside three large ones. It needs a second number per limit. It can be added later as an option |
| Let requests above the limit wait 25 ms                | They would hold preparation slots and memory taken from other tenants, and a place rarely frees that quickly                                                                                    |
| 503 instead of 429                                     | The operator could not tell a busy tenant from an overloaded server                                                                                                                             |
| Leave it to the host                                   | A limiter in front of the engine does not see late cleanup, so it would count cancelled and quarantined requests as finished                                                                    |

## Implementation plan

Each step ends with its tests green. Steps 1 to 3 are one commit.

1. **Tests first**, `tests/pro-tenant-limit.test.ts`: refusal with 429 before any source call; the place held through cancellation, cleanup and quarantine and returned exactly once on every exit; tenant and principal limits together; the same principal name in two tenants; `null` principal; enrichment; unchanged behaviour without the settings. For the share: lease and queue bounds, scaled reserve, no obstruction of other tenants with and without a queue, identity calls outside it, and a randomized check that no slot stays idle while a call could use it.
2. **Core**: `engineLimitsSchema` and the counters in `generic-engine.ts`; the place in `execution-owner.ts`; the share in `admission.ts`; `tenantCapacity` in `generic-contracts.ts` and `source-facade.ts`.
3. **Outcomes**: 429 in `problem.ts`, the reason in `telemetryReasons`, the snapshot.
4. **Adapters**: optional `tenantCapacity` in the five configurations and in `optionalSourcePolicy`.
5. **Real boundary**: over HTTPS with real sources, a large tenant is refused with 429 while another receives full pages; the PostgreSQL case checks the number of running statements per tenant.
6. **Documents**: specification §10.1 to §10.3, §13 and test U-20; [query execution](../domains/query-execution.md); [execution adapters](../domains/execution-adapters.md), which says that nothing maps to `RATE_LIMITED`; the package readme with the rule above; the changelog.

Checks: `npm run check`, `npm test`, `npm run check:spec`, then the PostgreSQL suites in CI.

## Evidence so far

A prototype outside the repository, on commit `86fe7d3`, implements the two limits and the source share, without the exemption of identity calls, the 429 mapping, telemetry and adapters. The server program type-checks. Of 1,264 existing `tests/pro-*.test.ts` cases 1,263 pass; the other one reads `ops/`, which the copy does not contain. A randomized check of 80,000 states of the source gate found no broken bound and no idle slot that a waiting call could have used. The load numbers above use in-memory sources and virtual time, so they compare settings and do not predict the throughput of a real installation.
