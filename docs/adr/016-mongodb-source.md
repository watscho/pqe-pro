# ADR 016: a source for MongoDB

Date: 25 December 2026. Status: **accepted**, implemented, part of 0.9.0. [Changes during the implementation](#changes-during-the-implementation) lists where the result differs from the approved text.

## Context

[Roadmap item 17](../roadmap.md#source-adapters) asks for tenant-scoped documents with bounded cursors and connections during cancellation. A loader could call the official driver itself, but three of its habits break rules of PQE:

- **It has no limit for an answer.** Version 7.10.1 [collects a whole message](https://github.com/mongodb/node-mongodb-native/blob/v7.10.1/src/cmap/connection.ts) before it returns anything, and a server may send 48 MB.
- **It repeats reads** once after a network error, unless `retryReads` is off. PQE never retries.
- **It works in the background.** Monitoring connections run beside the pool, and an aborted call closes its connection without proof that the server stopped.

A prototype with its own small client measured what MongoDB does. It ran on GitHub Actions on 25 December 2026 against the official images 7.0.50, 8.0.40, 8.3.18 and 9.0.9, over TLS, with users that may only read (runs 51750199594, 51750410019, 51751399983 and 51752480256). Client and server shared one machine, so real networks add their round trips.

| Question                                       | Measured                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What does a connection cost?                   | 5–7.4 ms with sign-in, 2.9–4.2 ms with the derived key kept in memory. A query takes 0.2–0.4 ms                                                                                      |
| Can a reader stop its own query?               | Yes, with the role `read` alone. From the decision to the final answer `Interrupted`: 3–25 ms, and the connection stays usable. Another tenant is refused (13)                       |
| Does closing the connection stop it?           | Late: after 303–309 ms on 8.0 and later. On 7.0 one long expression runs to its end                                                                                                  |
| Is there an exception?                         | **7.0 does not interrupt one long expression.** It ran to its end, about 760 ms, and answered `ok` despite `killOp` and `maxTimeMS`. A long sort needed up to 225 ms to stop, on 9.0 |
| What does an answer of 16 MB cost?             | 16 KB were read. The first 4 bytes give the length, and the client closed the connection                                                                                             |
| Does the server see an idle connection?        | 7.0 and 8.0 list it, 8.3 and 9.0 do not. A missing connection therefore proves nothing                                                                                               |
| What happens to a query at a planned shutdown? | It gets its final answer: 15 seconds of normal work, then `InterruptedAtShutdown`                                                                                                    |
| And when a member dies?                        | The connection closes without an answer. Another member became primary after 9–10 s                                                                                                  |
| What does a misspelled collection answer?      | **`ok` with no rows**, like an empty collection                                                                                                                                      |
| Can tenants share one collection?              | Yes, with one view per tenant. The reader is refused on the collection itself, also through `$lookup`                                                                                |

## Decision

A new package `@pqe-pro/source-mongodb` with `MongodbSource`. It follows `MysqlSource`: registered queries, one user per tenant, `capacityScope: "local_and_remote"`, the same limits and defaults.

```ts
new MongodbSource(
  {
    id: "shop",
    hosts: ["m1.example.com:27017", "m2.example.com:27017", "m3.example.com:27017"],
    replicaSet: "rs0",
    tenants: [{ tenantId: "acme", user: "pqe_acme", password, database: "acme" }],
  },
  [
    {
      id: "prices",
      collection: "prices",
      find: { productId: { $in: param("ids", "objectId") } },
      project: { productId: 1, amount: 1, currency: 1 },
      parameters: z.strictObject({ ids: z.array(z.string()).max(50) }),
      row: z.strictObject({ _id: z.string(), productId: z.string(), amount: z.string(), currency: z.string() }),
      maxRows: 50,
      maxBytes: 16384,
    },
  ],
);

const rows = await context.call("shop", { variant: "prices", parameters: { ids } }, schema);
```

**1. An own small client instead of the driver.** It speaks one message type (`OP_MSG`) over TLS and one sign-in (SCRAM-SHA-256). `RedisSource` works the same way. The client reads the length of an answer first and refuses a large one before it arrives. The only new dependency is `bson` 7.4.0, the encoder of the MongoDB company: Apache-2.0, no dependencies, Node from 20.19.

**2. Queries are registered at startup**, as `find` or `aggregate` with fixed text. `param(name)` marks the place of a value, and only a scalar or a list of scalars may go there. An object from the browser, such as `{ "$ne": null }`, can therefore never become an operator. `$out`, `$merge`, `$where`, `$function`, `$accumulator` and `$changeStream` stop the start, at any depth. The database refuses writes anyway.

**3. The database separates the tenants.** Each tenant has a user of its own, and a connection never changes its user. Two layouts work:

- **One database per tenant**, with the role `read` on it.
- **One shared collection**, with a view per tenant and a role that may only `find` in that view. `views: { orders: "orders_acme" }` in the tenant's settings maps the name in the query to the view.

The source reads the privileges of the user once per connection (0.5–0.8 ms). It refuses a user that can write, read another database, or read a whole database that two tenants share. Whether a view filters correctly remains the task of the owner of the database.

**4. The final answer is the proof.** One connection carries one command at a time, so the slot is free once the answer to that command begins to arrive. Everything else is not proof:

| Event                                      | What the source does                                                                                                                                                                                                        | Result                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Cancellation or timeout                    | Opens a second connection of the same user to the same server process, finds the command by the ID of the working connection, sends `killOp`, and waits for the final answer on the working connection, at most `cleanupMs` | Settled with the answer, otherwise debt                      |
| Answer above 64 KiB                        | Closes the connection, because the command has ended. A cursor that may remain is ended with `killSessions` for the own session                                                                                             | Settled, `RESPONSE_LIMIT`                                    |
| Connection lost after the command was sent | Looks for the command from a second connection to the same server process                                                                                                                                                   | Settled if it was seen running and then gone, otherwise debt |

**5. No open cursors.** Each command asks for at most `maxRows + 1` documents with a larger `batchSize`, so the server closes the cursor with the first answer. There is never a second fetch. Every command carries `maxTimeMS` with the time that is left.

**6. Connections are kept and bounded.** At most `capacity` working connections exist per process, for all tenants together. One is reused only by its own tenant and only after a complete answer, and it closes after 10 seconds without work. Cancelling opens a second one for a moment, so the upper bound is twice the capacity: 12 by default, as with MySQL.

**7. Replica sets.** The source asks the hosts from its settings who is primary, and never connects to a name that a server suggests. `read: "secondary"` reads from a secondary. During an election the calls fail and the breaker opens; nothing waits and nothing is repeated.

**8. Values become plain JSON.** `ObjectId` and UUID become text, a date becomes ISO text, `Decimal128` and 64-bit integers become text, as numbers from MySQL do. Other binary data, `NaN` and infinity fail the call instead of changing silently.

**9. A misspelled collection is reported.** When a query first returns nothing for a tenant, the source asks once whether the collection exists. If not, the call fails with `MONGODB_COLLECTION_MISSING` in `onError`. Failed data never means empty.

**10. The code says whose fault it is.** The client always sees `UPSTREAM_ERROR` or `UPSTREAM_TIMEOUT`.

| Answer of the server                                                                                               | Counts for the breaker | `onError`                                 |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------- | ----------------------------------------- |
| `MaxTimeMSExpired`, not primary, shutting down, any unknown code                                                   | Yes                    | No                                        |
| `Unauthorized`, `AuthenticationFailed`, a wrong query, a wrong certificate, a privilege that is too wide (point 3) | No                     | `MONGODB_REFUSED: prices 13 Unauthorized` |

The message of the server is never passed on, because it quotes the query with its values.

**11. The limits are those of `MysqlSource`:** capacity 1 to 6, 50 rows, 64 KiB per answer, 16 KiB for parameters, 1,500 ms per call, 1,000 ms for the cleanup, 128 tenants.

## What was approved

1. **The own client with `bson` 7.4.0** instead of the official driver (point 1). It is a new runtime dependency, but only of the new package.
2. **A new package**, `@pqe-pro/source-mongodb`, the 16th. Its entry in npm and its Trusted Publisher are set up with the release and need a separate approval then.
3. **Supported servers:** MongoDB 7.0, 8.0, 8.3 and 9.0, as a replica set or a single server. Support for 7.0 ends with the vendor's on 31 August 2027.
4. **A CI job on every push** with the official Docker images of these four versions on the runners of GitHub, one after another in a matrix of short jobs.

The change is additive. Existing sources, protocol v1 and all defaults stay as they are. `SourceAdapter.kind` gets the new value `mongodb`.

## The weight of the dependency

Measured with Node 24.13.0 in an empty folder with `npm install` and one `import`:

| Package                              | Packages | On disk | Loading | Memory after loading |
| ------------------------------------ | -------: | ------: | ------: | -------------------: |
| `bson` 7.4.0                         |        1 |  2.3 MB |    8 ms |               0.8 MB |
| The official driver `mongodb` 7.10.1 |       12 |  8.0 MB |   50 ms |               7.7 MB |
| For comparison: `mysql2` 3.26.1      |       11 |  5.3 MB |   30 ms |               3.4 MB |

`bson` is the encoder inside the official driver, from the same company. Of its 2.3 MB one file of 185 KB is loaded; the rest are other builds and source maps. Only applications that install `@pqe-pro/source-mongodb` receive it.

## Changes during the implementation

- **The list of stages is closed** instead of a list of forbidden ones. A stage that a future version adds is refused until it was checked. `$changeStream`, `$currentOp` and the like are therefore refused too.
- **Values in expressions are wrapped in `$literal`.** Point 2 kept objects out, but a text such as `$salary` would have been read as the name of a field.
- **Collections are checked before the first query** of a tenant, not after an empty answer. This also finds a misspelled name in `$lookup` and `$unionWith`, where the answer is not empty. It costs one short command per tenant and query.
- **A parameter that the query does not use fails the call**, because it usually is a misspelled filter.
- **A failure before the query leaves no debt.** If connecting or signing in fails, no query exists that could still run. Otherwise every election would close the engine. `MysqlSource` is stricter here.
- **An open cursor counts as work.** MongoDB may end an answer early when documents are large. The source ends the cursor with `killSessions`, and without a confirmation it reports debt.
- **More settings:** `authDatabase` (default `admin`), `read`, `views` and `cleanupMs`.
- **Every command to a secondary carries a read preference.** The first run in CI showed that a secondary otherwise refuses the list of collections and of running commands, so a cancellation there would have left debt.

## Results

The same test ran against replica sets of 7.0.50, 8.0.40, 8.3.18 and 9.0.9 in CI run 51756650241, on 25 December 2026. It passed with all four:

- A cancelled query was free after 7 to 18 ms, including the search for the command. Six at once left nothing on the server.
- After a step-down the first call succeeded within 60 to 64 ms after the command had returned. No call left debt.
- During a planned stop of the primary, 51 to 54 calls in a row ended with an answer of the server and without debt.
- A member killed during a query left one debt, and the source refused further calls.

One long expression on 7.0, which cannot be interrupted, is known from the prototype and not repeated in this test.

## Risks

- **An own client is code to maintain.** The prototype needs 99 lines for messages, sign-in and a small BSON, and it worked unchanged with four versions. The real client also needs every limit and failure path. A sign-in other than SCRAM-SHA-256 would be new work.
- **7.0 can leave debt.** One expression that computes longer than the deadline plus `cleanupMs` cannot be interrupted there. The slot then stays occupied, and by default the engine closes, as with an unproven MySQL query. `failureScope: "source"` limits this to the source. Normal queries work document by document and stop at once.
- **A member that dies during a query leaves debt**, because nobody can prove what happened there. MySQL has the same rule. A planned restart does not: the server answers every query first.
- **MongoDB creates a collection with its first document.** An application must create its collections explicitly, or point 9 reports a new tenant as an error.
- **MongoDB Atlas was not tested.** Its documentation says that clusters from M10 allow `$currentOp` and that its certificates come from public authorities, which Node accepts. A test needs an account of the owner.

## Not covered

- **Sharded clusters.** There a reader may not list its own operations, so cancellation has no proof. The source recognises such a server and refuses it.
- **Atlas Free and Flex**, which have no `$currentOp`, and databases that imitate MongoDB, such as Amazon DocumentDB.
- **Writes, transactions, change streams, text and vector search of Atlas**, and more than 50 rows per call.
- **`mongodb+srv` addresses.** The hosts are listed in the settings. Reading them from DNS can be added later.
- **Other sign-ins:** SCRAM-SHA-1, X.509, OpenID Connect and AWS.

## Alternatives

| Alternative                                            | Why not                                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The official driver 7.10.1 with careful settings       | `retryReads: false` and `killOp` would work. But a 48 MB answer still arrives in memory in full, and monitoring connections still run in the background |
| The official driver 8.0.0                              | The same, and it needs Node 22.24, while PQE supports 22.12                                                                                             |
| An own BSON decoder as well                            | More own code for a format that `bson` already reads correctly, including `Decimal128`                                                                  |
| One shared user, with the tenant added to every filter | One forgotten filter shows the data of another tenant. Today the database decides this for PostgreSQL and MySQL                                         |
| One view for all tenants, filtered by the user's role  | It works, but 7.0 and 8.0 did not use the index: about 6 ms instead of 0.4 ms among 20,000 documents                                                    |
| `local_io`, without proof                              | Simpler, but a cancelled query then continues unseen, and 6 slots could mean many more running queries                                                  |
| A new connection for every call, as with MySQL         | 3 to 7 ms and several round trips for a query of 0.4 ms                                                                                                 |

## Implementation plan

1. The client: messages, sign-in and limits. Tests with a scripted TLS server for broken, slow and oversized answers.
2. `param`, the check of the queries, and the conversion of values. Tests for every refused operator and every type.
3. `MongodbSource`: connections, replica set, privileges, proof, debt and the table of codes.
4. The package with its manifest, notices, consumer test and reference.
5. The CI job with real servers: tenants in both layouts, limits, cancellation, a lost connection, an election and a planned shutdown.
6. The package guide, the domain page, security, the specification, the roadmap and the changelog.
7. All checks and CI on the branch. The merge into `main` and a release need the owner.
