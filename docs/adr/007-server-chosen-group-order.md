# ADR 007: let the server choose the start order of groups

Date: 24 December 2026. Status: **proposed**. Nothing is implemented; the owner's approval is needed because the default behaviour changes for some hosts.

## Context

A request names its optional groups in `defer`. The engine starts them in that order, at most `maxConcurrentGroups` at a time (reference: two). All group deadlines count from the moment the root is ready, so waiting for a turn uses up a group's own `timeoutMs`.

Two slow groups of 850 ms and one of 10 ms, two at once:

| Client sends     | Timeout of the fast group | Fast group arrives after            |
| ---------------- | ------------------------: | ----------------------------------- |
| fast group last  |                    900 ms | 860 ms                              |
| fast group last  |                    100 ms | never: `GROUP_TIMEOUT`, not started |
| fast group first |                       any | 10 ms                               |

The second row is worse than a delay. A host that gives a fast group a short timeout, as [specification §9](../Progressive-Query-Engine-Production-Design.md) does with `reviews` (250 ms) and `delivery` (900 ms), loses the group because of the order in which a client wrote a list.

The specification already forbids this influence: clients cannot supply priorities, "server registry and trusted middleware own these decisions" (§6.1), and "array order does not determine completion order".

**Fewer groups may run at once than configured.** Every group reserves buffer space for its largest possible patch before it starts. With the reference sizes that is 62 KB at 50 rows, and only one fits: the groups run one after another, whatever `maxConcurrentGroups` says. At 18 rows five fit.

## Decision

**1. The shortest timeout starts first.** The engine sorts the requested groups by `timeoutMs`. Groups with equal timeouts keep the client's order. There is no switch.

This gives a guarantee that no order based on averages can give. With `w` groups really running at once, the group at position `n` of the sorted list starts at the latest when the timeout at position `n − w` ends, because by then enough earlier groups have finished or timed out. A group therefore never loses its budget to waiting for groups with longer timeouts. Sources already order waiting calls of a tenant the same way, earliest deadline first.

**2. A query may name the groups that start first.** `QueryDefinition.groupOrder?: readonly GroupName[]`:

```ts
groups: { price, stock, reviews, advice },
groupOrder: ["price"],
```

The listed groups start first, in this order; the others follow by rule 1. An unknown or repeated name fails in `defineQuery` with `INVALID_GROUP_ORDER`. The list is for two cases that timeouts cannot express: a group that is usually fast but needs a long timeout for slow moments, and a long group that needs nearly its whole budget. The guarantee of rule 1 does not cover groups that wait behind a listed one.

**3. Only the start changes.** `pendingGroups`, the groups passed to `authorize`, the answer of an enrichment request and the closing event keep the client's order. Deadlines, parallelism, the protocol and its schemas stay as they are. Streams, aggregate answers and enrichment use the same rule.

## Who sees a change

- Hosts whose groups all have the same timeout, as in the package readme, the examples and both reference queries: nothing changes until they set `groupOrder`.
- Hosts with different timeouts: patches can arrive in another order, and a client can no longer push a long group ahead of shorter ones. The host does that with `groupOrder`.

## Evidence

The real engine with in-memory sources and virtual time. A card with four groups that take 15, 60, 300 and 600 ms on average (±40 %), every one of the 24 client orders equally often. Each cell shows the 95th percentile of the arrival after the root, then the share of requests in which the group was lost.

| Setup                                        | Price       | Stock        | Reviews      | Advice       |
| -------------------------------------------- | ----------- | ------------ | ------------ | ------------ |
| Timeouts 150 / 300 / 700 / 900, today        | 88 ms, 33 % | 272 ms, 24 % | 436 ms, 0 %  | 840 ms, 0 %  |
| The same, shortest timeout first             | 20 ms, 0 %  | 80 ms, 0 %   | 419 ms, 0 %  | 874 ms, 0 %  |
| All timeouts 900, today                      | 410 ms, 0 % | 438 ms, 0 %  | 435 ms, 0 %  | 823 ms, 1 %  |
| All timeouts 900, with a list                | 20 ms, 0 %  | 80 ms, 0 %   | 419 ms, 0 %  | 874 ms, 0 %  |
| 50 rows (one at a time), own timeouts, today | 75 ms, 67 % | 272 ms, 61 % | 667 ms, 43 % | 875 ms, 26 % |
| The same, shortest timeout first             | 20 ms, 0 %  | 94 ms, 0 %   | 485 ms, 0 %  | 893 ms, 63 % |

- **The cost.** The longest group starts later, here by about 30 ms. That matters when it needs nearly its whole budget: with groups of 100, 150 and 780 ms and a timeout of 900 ms for the last, it is lost in 32 % of the requests instead of 11 %. `groupOrder` with that group first, or three groups at once, gives 0 %.
- **Occasional slowness.** A 15 ms group that needs 500 ms in every tenth request: with a timeout of 150 ms it is lost in 10 %. With 900 ms and a place in the list it is not lost, and arrives after 15 ms in the median instead of 62 ms.
- **Load.** At 5 and 15 requests per second on sources with 12 slots the differences stay the same.
- **The bound.** A prototype of both rules kept the bound in 3,000 random requests with hanging groups. Today's code breaks it in 264 of 300 requests with four groups, two at once. All 1,442 fast tests pass on the prototype without a change.

## Not covered

- **Too much work for the time.** In the 50-row case the groups need 975 ms one after another and have 900. No order fixes that; smaller declared values (`maxGroupValueBytes`) do, because more patches then fit in the buffer. The planned `explain()` should report how many groups can really run at once.
- **A client that reads slowly.** Unread patches occupy the buffer and delay the start of the next group.
- **A busy source.** A group that waits for a source slot keeps its turn. Its own timeout limits that.

## Alternatives

| Alternative                                    | Why not                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run all groups at once                         | The best answer where it fits: at 18 rows no order loses a group, and at 15 requests per second only 1 % of the longest one. It is already available as `maxConcurrentGroups: 4`. As a default it would double the source slots that one request can hold, and at 50 rows of the reference size the buffer still allows one |
| Order by measured duration                     | As good as a list while sources are steady. It adds hidden state per process, reacts late, gives no bound, and two workers could answer the same request differently                                                                                                                                                        |
| Only the explicit list                         | Hosts with different timeouts would keep losing groups until they learn why                                                                                                                                                                                                                                                 |
| Only the timeouts                              | Does nothing for equal timeouts, which is what the readme shows, and forces a choice between an early start and tolerance for slow moments                                                                                                                                                                                  |
| The order in which groups are declared         | Invisible: moving a line in the source would change behaviour                                                                                                                                                                                                                                                               |
| Start a group's deadline when it starts        | Contradicts §9.3, "no clock restart", and a request could no longer say when its groups end                                                                                                                                                                                                                                 |
| Keep today's order by default and add a switch | The switch would protect an influence that the specification forbids                                                                                                                                                                                                                                                        |

## Implementation plan

1. **Tests first**, `tests/pro-group-order.test.ts`: both rules, equal timeouts in the client's order, the bound with random hanging groups, refused lists, `pendingGroups` and the enrichment answer in the client's order, one group at a time at 50 rows.
2. **Core**: `groupOrder` in `generic-contracts.ts`, validation and ranks in `query-definition.ts`, the sorted start in both loops of `execution-owner.ts`.
3. **Real boundary**: over HTTPS, a request that names two slow groups first receives the fast patch first.
4. **Documents**: specification §6.1, §9.3 and Appendix A; [query execution](../domains/query-execution.md); the package readme with the advice on timeouts, the list and parallelism; the site reference and the changelog.

Checks: `npm run check`, `npm test`, `npm run check:spec`, then CI.
