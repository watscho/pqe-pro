# Generic HTTPS writer and paused-query qualification

Date: 26 October 2026. Status: **authored native tests; not executed by this track**. The only maintained changes are `tests/pro/backpressure.test.ts` and this document. File-scoped lint/format checks pass and the read-only server TypeScript program reports zero diagnostics for the new file. No native, Docker, PostgreSQL, browser, full build/check, signal/fault or network operation was run during authoring. The parent owns registration, frozen candidate selection and the shared native execution queue.

## Separate the two claims

A paused small query normally fits inside application, TLS, TCP or proxy buffers. It can prove disconnect/ownership cleanup but does not prove saturation of those buffers. A previous pure fake-response test validates observer isolation, and the historical legacy writer probe targets a different utility. Neither is execution evidence for the generic `QueryServer.writeBounded` utility under real TLS/TCP backpressure.

The new file authors two distinct tests:

1. A private bounded padded HTTPS writer component using the **unmodified generic `writeBounded`** against a genuinely paused TLS reader, in idle-timeout and disconnect modes.
2. A normal production-capped compiled Catalog NDJSON request through verified HTTPS/Nginx, paused and deliberately aborted while an independently observed strict provider operation is running; original source/handler/provider/durable cleanup is then checked.

No production route, protocol schema, event limit, source configuration, deadline, response cap or package graph is changed. The component route exists only on the ephemeral owned loopback test server and is never added to `QueryServer` or its reference image.

## Padded writer component

The probe first guards the selected project-owned PG17 profile and reads its existing private server certificate/key and public CA. It binds a new HTTPS server to an ephemeral `127.0.0.1` port, negotiates verified TLS with hostname `localhost` and the project CA, and limits concurrent connections to two. The client completes TLS, reads a bounded first1MiB, then pauses. This positively establishes earlier real drains before testing a stalled write; it does not assume a minimum opaque macOS TCP receive window. No insecure certificate option is used.

The server has a deliberate1024-byte Node response high-water mark. It repeatedly passes the same65536-byte padding chunk to the generic utility, at most512times: a32MiB **component-only** transfer budget. Every individual utility call stays below its existing524288-byte write bound. No compression is introduced. The cumulative padded response is explicitly outside the production query envelope; it does not qualify an accepted32MiB query, a larger event, throughput or browser performance.

A subclass of the real Node `ServerResponse` delegates the original `write` overloads to `super.write` and records the actual boolean return. It does not fabricate drain, change bytes, intercept a production response or alter the utility. Success requires all of these positive observations before the harness acts:

- More than one actual `write(false)` return and at least one earlier real `drain` event.
- At least1MiB offered through the real response to distinguish the low Node high-water mark from merely starting a small paused response.
- The original write remains pending for at least50ms with the utility's drain listener still attached (in addition to the probe's own drain observer).
- The TLS peer remains paused; its observed transport byte/readable-buffer counts are recorded without interpreting them as protocol progress or browser consumption.

The50ms threshold is an observation predicate, not a sleep-based proof. The probe polls the actual pending write, boolean-return history and listener state. Actual Node/TLS/TCP buffering is exercised together; the test does not attribute a precise byte count to opaque kernel versus OpenSSL buffers.

Parent integration retained the first failed native attempt: pausing before any response read stalled below the required1MiB offered witness on this host, so the original predicate could not be established. The corrected setup reads the first1MiB and then pauses; the1MiB/50ms witness,32MiB maximum,250ms writer idle bound and3000ms watchdog are unchanged. The failed run is `docs/evidence/pro/2026-10-26T19-52-34.137Z-backpressure/`; its separate small-query cleanup test passed.

The unchanged frozen reference idle bound is asserted to be250ms. In timeout mode the peer stays paused until the utility rejects `WRITE_FAILED`; the failed original write must have waited at least that idle bound. In disconnect mode the client is destroyed **only after** the above stalled-write witness, and the original pending utility call must reject `WRITE_FAILED`. Exhausting all512chunks is failure, not saturation evidence. Peak observed `writableLength` is bounded by the64KiB chunk plus8KiB framing allowance; only one utility write is outstanding at a time.

The independent harness watchdog is a separate fixed3000ms timer, not the utility's250ms timer and not a success path. It owns only this probe's client/server connections and closes them if the test misbehaves. It is in the harness process; it is not an out-of-process crash watchdog or proof against a blocked Node event loop. The enclosing15-second test bound remains a final failure guard. A watchdog firing fails qualification.

The original handler promise is tracked outside the handler and awaited. The probe's drain listener is removed before asserting that the utility left zero drain/close/error listeners. Finally the client and every accepted socket are destroyed/positively closed, every original handler settles, the server closes, the watchdog is cleared and owned listeners are removed. These checks qualify the component's bounded ownership; they do not release a database reservation or claim remote source cancellation.

## Normal small query through Nginx

The second scenario uses `applicationFixture("pg17", { compiledControl: true })`, one admitted compiled worker, the compiled coordinator and the compiled durable provider. It uses the existing Nginx fixture with verified upstream TLS and verifies the public proxy certificate using its own CA and hostname. Candidate/image/source ownership remains enforced by the existing guarded fixtures and parent-selected qualification set.

A normal18-row Catalog request selects reviews and delivery. Its NDJSON body and public event/response budgets are unchanged. On response headers, the client pauses both the actual `IncomingMessage` and its TLS socket. It requires200, the Nginx witness header, the NDJSON media type, a valid request ID and an incomplete HTTP response. It never interprets that pause as OS/TLS-buffer saturation or validated browser first-useful-page timing.

Before disconnecting, the scenario positively observes the worker generation's running delivery intent, extracts only its bounded operation identity, and independently calls the real provider's operation-status endpoint. Provider status must be running while private worker metrics still show owned execution and active delivery. A separately observed PostgreSQL reader backend identity (PID/start tuple) must exist for the original generation without an idle transaction. No lock, source barrier, simulator, SIGSTOP or database fault is introduced.

It then destroys the owned client response/request and waits for both close acknowledgements. Cleanup requires the **same original request ID's** terminal-finally record to report logical cancelled, transport interrupted and cleanup released, together with zero worker ownership/memory/quarantine/active/queued/source/physical debt; strict provider status must be positively settled; all observed durable operations for the generation must be settled with zero unknown remote outcomes. It independently verifies idle/no-transaction PostgreSQL state, provider ledger/local active/unknown/debt zero and healthy readiness. A later trusted worker retirement must prove zero original generation source backends.

The private provider metrics endpoint is independent of worker counters and uses its own bearer/CA. No raw bodies, credentials, SQL text or private domain context are saved. Output records only bounded mode/count/timing/listener fields, explicit scope and original source identity tuples.

The small-query watchdog is a fixed3000ms client-owner bound; firing fails the scenario. Its source observation window is500ms and post-disconnect cleanup window1500ms. Poll delays only limit observation frequency. There is no arbitrary wait used to claim source startup or completion. The reference provider's existing600ms computation setting is unchanged. On an excessively delayed host the original operation may finish before a running/cancelled witness can be established: that is a failed preflight/campaign to preserve, not permission to relabel full completion as cancellation or expand deadlines.

Nginx is stopped and its owned exit awaited before normal application retirement. Teardown attempts guarded fixture cleanup even if proxy cleanup fails; unconfirmed debt remains charged by the existing owner. No journal, outcome, role slot or reservation is cleared by this file.

## Parent integration and evidence

Register the new file as an explicit guarded serial native selector (for example `backpressure`) in the parent-owned `tests/pro/run.mjs`; preserve its shared lock, source hashes and unique English evidence directory. Do not invoke it in parallel with preview, other database/browser/fault suites or a frozen measurement interval. Final qualification must use the parent's selected current package/production images and `candidate-20261026` owned profiles; historical component or old failed-server debt remains separate and unchanged.

Required next steps are parent full quality/build verification, candidate/image freeze, execution of this selector and inspection of both component outcomes plus the small-query original cleanup witnesses. Keep failures and distinguish authored checks from executed native proof. The probes' maximum bytes, timers, source predicates, observed sample counts and exact environment/hash versions belong in the resulting report; do not relax them after a failed run.

This checkpoint does not qualify browser rendering, slow uploads, HTTP/2/3/CDN behavior, arbitrary proxy configuration, unlimited slow clients, fleet capacity, PG18 repetition, destructive shutdown or the two long soaks. No new dependency, shared fixture, source implementation, script/configuration, database privilege or production endpoint was changed by this track. Editing is stopped at this checkpoint so the parent can integrate and freeze it.
