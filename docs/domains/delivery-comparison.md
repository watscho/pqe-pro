# Delivery comparison

The local comparison runs a registered catalog query through the same engine, HTTP handler, transports and protocol reducer as the reference application. Everything specific to the comparison lives under `tests/`. For the removed server, wire format and client, see the [0.7.0 historical description](https://github.com/watscho/pqe-pro/blob/v0.7.0/docs/domains/legacy-lab.md).

## Running the comparison

Use `npm run dev:fixture` for the in-memory catalog or `npm run dev` for an existing project-owned PostgreSQL 17 database. Open <http://127.0.0.1:9080>. Both commands use Nginx. The [suite reference](../engineering/testing.md) covers the run lock, database, browser and proxy requirements.

| Variant | Transport                                                         | What the first visible cards establish                                                                 |
| ------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| B       | `fetchTransport` with `/v1/query/json`                            | The complete public snapshot was received and validated.                                               |
| C       | `fetchTransport` with `/v1/query/ndjson`                          | The initial page arrived. Delivery can still be pending.                                               |
| D       | `twoRequestTransport` with `/v1/query/json` then `/v1/enrichment` | The root-only snapshot arrived. The second request authorizes all IDs again before one delivery batch. |

The browser checks the Nginx marker. Each transport verifies the protocol version and request ID. The JSON snapshot carries `completion`. An enrichment request carries the original query, input, deferred groups and IDs. A malformed batch can produce a single patch of error cells. No value from that batch becomes ready. All variants render the same rows and record DOM commit time.

## Ownership

- [The test server](../../tests/delivery/server.ts) serves static assets, health and loopback-only controls under `/__test/`. It checks Host and Origin and delegates queries to [QueryRequestHandler](../../src/execution/presentation/node/query-server.ts). The public TLS server exposes none of these controls.
- [The test registration](../../tests/delivery/engine.ts) uses `GenericQueryEngine`, `QueryRegistry` and `defineQuery`. It restricts the [catalog contract](catalog.md) to the newest 18 chairs and the delivery group. The server selects a fixed identity. The test process tracks local operations in memory. It provides no durable coordination or production authentication.
- [The PostgreSQL reader](../../tests/postgres/reader.ts) owns the direct loopback pool, cancellation and settlement probes for [the test database](data-model.md#the-local-test-database). A broken connection can leave a retained lease. The engine's settlement promise then waits for explicit reconciliation to confirm that the original backend is absent. Neither connection loss nor a timer releases that lease.
- [The batch client](../../tests/delivery/batch-client.ts) accounts for local HTTP I/O only. The simulator can remain active after a disconnect. The diagnostic counters separate unknown remote outcomes from local work.
- The [fleet journal](../../tests/fleet/journal.ts), [owner checks](../../tests/fleet/ownership.ts) and [connection budget](../../tests/fleet/budget.ts) belong to the single-host recovery tests. They are separate from [distributed coordination](coordination.md).

## Limits and checks

The comparison admits 32 preparations and 128 executions without queueing, with up to 20 local catalog operations by default and 16 concurrent delivery calls. Fleet workers supply their own catalog capacity. A full delivery source skips optional cells immediately. The application uses the reference policy with a 700 ms root timeout and a 900 ms delivery timeout.

The local logical memory budget is the sum of 32 times the larger preparation charge and 128 times the execution charge for an 18-item aggregate with one group. The calculation uses the same planner as `engine.memoryPlan()` and the default materialization factor of four. It stays below 1.8 GiB. Logical reservations are accounting units. Measure actual memory separately. The package default remains 128 MiB.

| Check                                                                                                     | Coverage                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                                                                                | Publication, invalid batches, immutable authorization, deadlines, cancellation, quarantine and memory accounting                            |
| `node --test tests/delivery/http.test.ts`                                                                 | Real loopback HTTP, the three v1 routes, a short drain, admission at 16 delivery calls and independent authorization with a fixture catalog |
| `npm run test:postgres`                                                                                   | Real PostgreSQL, tenant isolation, cancellation, debt and independent HTTP authorization                                                    |
| `npm run test:accessibility`                                                                              | Keyboard, layout, interruption and contrast with a fixture catalog and proxy marker in Chromium and WebKit                                  |
| `npm run test:e2e`, `npm run benchmark`                                                                   | Browser and proxy ordering, rejection paths, and comparative timings                                                                        |
| `npm run test:resilience`, `npm run test:fleet`, `npm run test:coordinator-recovery`, `npm run test:soak` | Overload, disconnects, loss of a database, worker or coordinator, and sustained mixed traffic                                               |

Standalone reports go under `artifacts/delivery/`. Historical qualification records stay in place.
