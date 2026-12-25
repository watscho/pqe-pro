# ADR 015: a source for GraphQL services

Date: 25 December 2026. Status: **accepted**, implemented, part of 0.9.0. [Changes during the implementation](#changes-during-the-implementation) lists where the result differs from the approved text.

## Context

A loader can already call a GraphQL service through `RestSource` with a `POST` route. The request works. The answer does not, because GraphQL reports failures in the body and not in the HTTP status.

Measured on 25 December 2026 with `RestSource` from `main` against an HTTPS service on loopback that sends the answers of the [specification](https://spec.graphql.org/draft/#sec-Response) and its [HTTP part](https://graphql.github.io/graphql-over-http/draft/). "Counts" means that the failure counts for the breaker.

| Answer of the service                                  | Today                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| Complete                                               | Works                                                             |
| Status 200, the price could not be loaded              | **The product appears without a price, as if it had none**        |
| The same with status 294, which the HTTP draft advises | The whole group fails; the host is told that its request is wrong |
| Status 200, throttled, no data                         | `INVALID_RESULT`; does not count, and `onError` gets every one    |
| Status 200, the query names a field that is gone       | `INVALID_RESULT` without a reason                                 |
| Status 422, the same                                   | `HTTP 422` without a place in the query                           |
| Status 200, access denied, `data` is `null`            | `INVALID_RESULT` without a reason                                 |

The second row breaks an invariant of PQE: failed data never means empty. The loader can only avoid it by reading `errors` itself, and nothing reminds it to.

Services really answer like this. [Shopify](https://shopify.dev/docs/api/usage/response-codes) reports throttling with status 200 and the code `THROTTLED`, and [GitHub](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) reports an exceeded limit with status 200.

## Decision

`@pqe-pro/source-http` gets a third source, `GraphqlSource`. It shares the connections, limits, defaults, `profile: "scarce"`, token and settlement of `RestSource`. There is no new package and no new dependency for applications.

```ts
new GraphqlSource(
  {
    id: "shop",
    url: "https://shop.example.com/graphql",
    token: () => currentToken(),
    operations: {
      product: `query Product($id: ID!) { product(id: $id) { title price } }`,
      prices: `query Prices($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { price } } }`,
    },
  },
  host,
);
```

**1. Operations are registered at startup.** A loader names one and passes `variables`; it cannot send query text, so no value from the browser can change a query. Each text holds exactly one operation, and it is a `query`. A mutation, a subscription, two operations or unbalanced brackets stop the start. A small scanner decides this without the `graphql` package. The service still validates the query.

**2. An error fails the call.** Without further settings the loader receives `data` only when the answer has no `errors`. The schema of the loader describes `data`, without the envelope.

```ts
const { product } = await context.call("shop", { operation: "product", variables: { id } }, schema);
```

**3. `partial: true` keeps what did arrive.** A list of 18 products should not lose 17 prices because one failed. The loader then receives `data` together with the place and code of every error, and decides for each row:

```ts
const { data, errors } = await context.call(
  "shop",
  { operation: "prices", variables: { ids }, partial: true },
  graphqlPartial(z.object({ nodes: z.array(price.nullable()) })),
);
return ids.map((id, index) => {
  const value = data.nodes[index];
  if (graphqlErrorAt(errors, "nodes", index)) {
    return { id, result: { status: "error", code: "UPSTREAM_ERROR" } };
  }
  return { id, result: value ? { status: "ready", value } : { status: "unavailable", reason: "not_found" } };
});
```

In the prototype, a page of 18 rows with one failed price had 0 prices without `partial` and 17 with it. A loader that mixes the two forms up gets `INVALID_RESULT` and never wrong data, because the two answers have different shapes. An answer without any `data` fails in both forms.

**4. The code of an error says whose fault it is.** The client always sees `UPSTREAM_ERROR`.

| The answer                                                                                                                                                               | Counts for the breaker | `onError`                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | --------------------------------------------------------------------------------------- |
| Every error is the service's: `INTERNAL_SERVER_ERROR`, `SERVICE_UNAVAILABLE`, `THROTTLED`, `RATE_LIMITED`, a code from `serviceErrors`, or a failed field without a code | Yes                    | No, like HTTP 500 today                                                                 |
| The query was refused before it ran                                                                                                                                      | No                     | `GRAPHQL_REQUEST_REFUSED: product 1:47 GRAPHQL_VALIDATION_FAILED`, with line and column |
| A field failed with any other code, such as `FORBIDDEN` or `NOT_FOUND`                                                                                                   | No                     | `GRAPHQL_FIELD_FAILED: product product.price FORBIDDEN`                                 |
| HTTP 408, 429 and 5xx                                                                                                                                                    | Yes                    | No                                                                                      |
| Another HTTP status without a GraphQL answer, also 404                                                                                                                   | No                     | `HTTP 401: product`                                                                     |
| JSON that is no GraphQL answer                                                                                                                                           | No                     | `NOT_A_GRAPHQL_RESPONSE`                                                                |

- The code comes from `extensions.code`, or from `type`, where GitHub puts it. `serviceErrors` adds the codes of other servers.
- **The message of the service is never passed on.** It can quote variables, for example `got invalid value "42"`. The place and the code hold no values and are enough to find the mistake.
- `NOT_FOUND` as an error is not translated into missing data. With `partial` the loader sees the code and can do it.

**5. HTTP follows the draft.** The source sends `POST` with `application/json` and accepts `application/graphql-response+json` and `application/json`. Every 2xx is read, 294 included. A 4xx is read only with the GraphQL media type; otherwise it may come from a proxy.

**6. The limits stay:** 16 KiB per request, 64 KiB, 4,096 keys and 16,384 values per answer, 200 elements per list, one call per group, no retry, no redirect. A query text above 12 KiB stops the start, so that at least 4 KiB remain for variables.

## What the owner approved

1. **Failing by default**, with `partial: true` as the exception (points 2 and 3).
2. **Queries only**, no mutations (point 1).
3. **Two development dependencies**: `graphql` 17.1.0 and `graphql-http` 1.23.3, the reference server of the GraphQL Foundation. Both are MIT and have no dependencies of their own. The tests then run against a real GraphQL server instead of written answers.
4. **One check by hand** with Apollo Server 6 and GraphQL Yoga 6, installed from npm into a throwaway folder outside the repository.

The feature is additive. `RestSource`, `HttpSource`, protocol v1 and all defaults stay as they are.

## Changes during the implementation

- **`RATE_LIMIT` is a code of the service too.** Public reports of 2026 quote GitHub's answer to an exceeded limit with `"type": "RATE_LIMIT"`; its older answers have `RATE_LIMITED`.
- **`partial` does not hide an outage.** If every root field is `null` and every error is the service's, the call fails and counts for the breaker. Otherwise a service that throttles with `{ "data": { "nodes": null } }` would never open it.
- **Codes and paths are checked before they are passed on.** A code has at most 64 letters, digits, `_`, `.` or `-`, and a path only GraphQL names and positions. Anything else counts as missing, because a careless service could put a value there.

## Results

The tests run against `graphql-http`. Written answers remain only for what it never sends: throttling, status 294, GitHub's `type` and the answers of a proxy. On 25 December 2026 the source also met Apollo Server 6.0.1 and GraphQL Yoga 6.2.1 with `graphql` 17.1.0 over HTTPS on loopback, in a folder outside the repository. 13 calls to each covered complete answers, failed fields with and without a code, a failed root field, throttling, an unknown field, wrong syntax, and missing and wrong variables, four of them with `partial`. All 26 were classified as in point 4. Both servers used the GraphQL media type, status 200 after execution and 400 before it; neither sent 294.

## Risks

- **The table of codes is a judgement.** GraphQL standardises no codes. An outage with an unknown code is reported to `onError` and does not open the breaker until the host adds the code to `serviceErrors`.
- **Apollo gives `INTERNAL_SERVER_ERROR` to every error without a code**, so a service that throws "not found" carelessly can open the breaker. A REST service that answers 500 for it does the same today.
- **Status 294 is a draft.** The source treats every 2xx alike and does not depend on it.
- **GitHub, Shopify and Hasura were not called.** That GitHub puts its codes into `type` is known from quoted answers, not from the page cited above.

## Not covered

- **Services without a list field.** One request can ask for several rows with aliases (`a: product(id: $a) …`), but servers often limit aliases, and the text would depend on the number of rows. It can be added later without changing the above.
- **Persisted documents** (`documentId`). They are still a proposal, and PQE could not see whether the document is a mutation. Apollo's automatic form needs a second request, which PQE does not send.
- **Subscriptions, `@defer` and `@stream`.** PQE streams groups itself. `GET` requests for shared caches are left out as well.
- **Types from the GraphQL schema.** The loader describes its data with `zod`, as for every source.
- **The token of the user**, as in [ADR 011](011-simpler-sources.md#not-covered).

## Alternatives

| Alternative                                        | Why not                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Only describe `RestSource` with GraphQL            | Status 294 and 422 stay unusable, throttling never opens the breaker, and every loader must remember `errors` |
| Always pass `errors` to the loader                 | A loader that ignores them shows failed data as missing                                                       |
| An option `graphql: true` in `RestSource`          | Routes, path values and "404 is `null`" make no sense there, so half of its options would be invalid          |
| A package of its own                               | One more installation and publisher for a source without a driver                                             |
| Use `graphql` to check the queries at startup      | A dependency for every application to answer one question; the service validates anyway                       |
| Fail only the rows with errors, without the loader | The source cannot know which place in the answer belongs to which row                                         |

## Implementation plan

1. Move what both sources share out of `rest-source.ts`; its tests stay unchanged.
2. Let the HTTPS reader accept the media types and statuses of point 5, without a change for its other callers.
3. `GraphqlSource`, `graphqlPartial` and `graphqlErrorAt`. Tests with a real server for every row of the two tables, including the breaker, `onError`, cancellation and the release of connections.
4. The check by hand with Apollo Server and GraphQL Yoga.
5. A section in the package guide, the reference, the table of reasons, the domain page, the specification and the changelog. The consumer tests load the new exports.
6. All checks and CI on the branch. The merge into `main` and a release need the owner.
