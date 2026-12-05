# Coordination

Coordination is the control-plane part of Query Execution. It decides which worker runtimes may hold capacity on which physical servers, records every physical source operation durably before it starts, and releases a reservation only on proof that the work has stopped. Read this page before changing `src/execution/infrastructure/coordination` or the contracts and ports it serves, and before reasoning about debt, fencing or retirement. Terms not explained here are in the [glossary](glossary.md).

## Purpose and scope

Coordination owns four decisions:

1. Which single control process may change the shared ledger (the authority).
2. Whether a worker runtime (a generation) is admitted, and how much capacity it reserves on each physical server.
3. What happened to each control command: committed, certainly not started, or uncertain.
4. When a generation's reservation may be released (retirement).

It does not own query execution or a worker's process-local leases and debt counters ([Query Execution](query-execution.md)), the PostgreSQL and HTTP source adapters ([execution adapters](execution-adapters.md)), the provider's own ledger ([delivery provider](delivery-provider.md)), or the tables and roles of the control database ([data model](data-model.md)). The local fleet profile (`src/execution/domain/fleet.ts`, `src/catalog/infrastructure/local-postgres-fleet.ts`) also speaks of generations, a journal and fencing, but it is a different, single-host mechanism and is not described here; see the [context map](README.md).

## Where the code is

| Path                                                                   | Layer            | Contents                                                                                                                 |
| ---------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `src/execution/domain/control-contracts.ts`                            | domain           | Strict schemas of the control wire: commands, receipts, resource identity, settlement report, outcome lookup             |
| `src/execution/domain/physical-budget.ts`                              | domain           | `compilePhysicalBudget` and the two compiled reference connection envelopes                                              |
| `src/execution/application/generic-contracts.ts`                       | application      | `OperationAuthority`, the port a worker uses to record intent, identity and settlement                                   |
| `src/execution/application/distributed-ports.ts`                       | application      | `AuthorityToken`, `RuntimeBinding`, `RuntimeReceipt`, `RuntimeFencer`, `SettlementProbe`                                 |
| `src/execution/application/coordination-service.ts`                    | application      | `CoordinationService` (election, renewal, dispatch), the `SharedControlStore` and `ControlEndpoint` contracts            |
| `src/execution/application/authority-error.ts`, `control-admission.ts` | application      | `AuthorityError` with its disposition and code; `isOwnershipBookkeeping`, which commands use the reserved admission lane |
| `src/execution/infrastructure/coordination/`                           | infrastructure   | Client, store, SQL function definitions, fencer, journal, receipt verifier, settlement probes, diagnostics               |
| `src/execution/presentation/node/control-server.ts`                    | presentation     | `ControlServer`, the HTTPS host of `/v1/control` and `/v1/lookup`                                                        |
| `src/reference-control/runtime.ts`                                     | composition root | Control process: store, service and server                                                                               |
| `src/reference/runtime.ts`                                             | composition root | Worker process: constructs the `AuthorityClient`                                                                         |
| `src/exports/coordination.ts`                                          | package facet    | Server-only export `progressive-query-engine/coordination`                                                               |

Three things are easy to miss. The operation functions are PL/pgSQL text held in TypeScript constants (`operation-functions.ts`, `registered-session-function.ts`, `outcome-lookup-function.ts`, `command-lock.ts`); an infrastructure owner installs them, and the runtime never runs DDL. The table definitions are not in `src` at all: they are in `tests/pro/control-schema.sql` and its migrations. And no composition root in `src` constructs the fencer or the settlement probes or calls `admit`, `configureBudget`, `transition` or `retire`; owner compositions exist only in test code under `tests/pro/`, chiefly the qualification fixture `tests/pro/application-fixture.ts`.

## Language

| Term                           | Meaning                                                                                                                                                                                                                      | Defined in                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Control store                  | The schema `pqe_control` in the control database: the shared, durable ledger. Workers reach it only through the control server                                                                                               | `PostgresCoordinationStore` in `postgres-store.ts`                                            |
| Authority, epoch, lease, token | The singleton row naming the one control process allowed to mutate, a counter that grows at each election, and the row's expiry time. The token `{ owner, epoch }` is passed to every store mutation and rechecked inside it | `elect`, `renew`, `resign` in `postgres-store.ts`; `AuthorityToken` in `distributed-ports.ts` |
| Generation                     | One admitted worker runtime incarnation: an ID, a runtime ID, a container ID, an artifact hash and a credential stored only as a hash                                                                                        | `GenerationAdmission` in `postgres-store.ts`                                                  |
| Budget, allocation, units      | The fixed capacity profile of one physical PostgreSQL server or HTTP provider, and the part of it one generation reserves                                                                                                    | `configureBudget`, `admit` in `postgres-store.ts`                                             |
| Boot binding, grant            | The worker's first command binds a random boot ID to its generation once and returns its allocations                                                                                                                         | `runtimeBootSchema`, `workerGrantSchema`                                                      |
| Operation, intent              | One physical call to one source. Its intent is the ledger row written before the resource is acquired                                                                                                                        | `operationIntentSchema`; `operation_begin_v8` in `operation-functions.ts`                     |
| Receipt                        | `{ generation, operationId, sourceId }`, the scope of an admitted intent                                                                                                                                                     | `OperationReceipt` in `generic-contracts.ts`                                                  |
| Resource identity              | A bounded record naming the physical resource: a PostgreSQL backend (`serverId`, `pid`, `backendStart`, …) or a provider operation                                                                                           | `resourceIdentitySchema`                                                                      |
| Unidentified acquisition       | An unsettled operation whose identity is NULL: nobody knows which resource it holds                                                                                                                                          | `retire` in `postgres-store.ts`                                                               |
| Debt                           | An operation settled as unconfirmed. It stays charged                                                                                                                                                                        | `settlementSchema`; `operation_settle_v8`                                                     |
| Command ID, command hash       | A UUID per command and a canonical SHA-256 of its kind and body. The stored outcome under that ID makes a repeat harmless                                                                                                    | `commandHash` in `command-hash.ts`                                                            |
| Outcome lookup                 | A read-only question to the control server: did this exact command commit?                                                                                                                                                   | `outcomeLookupSchema`; `outcome-lookup-function.ts`                                           |
| Disposition                    | `not_started` (certainly no mutation) or `uncertain` (a mutation may have committed)                                                                                                                                         | `AuthorityError` in `authority-error.ts`                                                      |
| Ownership bookkeeping          | Commands that only record or settle ownership that already exists: `acquired`, `settle`, and `begin` for internal cancel or probe intents                                                                                    | `isOwnershipBookkeeping`                                                                      |
| Settlement probe               | An independent check that a recorded resource no longer exists                                                                                                                                                               | `SettlementProbe`; `postgres-settlement.ts`, `source-settlement.ts`                           |

## Model

### Authority

`pqe_control.authority` holds one row: owner, epoch and `lease_until`. `elect` succeeds only when the lease has expired; it increments the epoch and sets a lease of `leaseMs`. `renew` extends the lease only for the same live owner and epoch. `resign` ends the lease and touches nothing else. Every mutation locks the row and then rereads owner, epoch and lease in a fresh statement, so a controller that lost its lease while waiting gets `STALE_AUTHORITY_EPOCH`. The lease is measured on the database clock (`clock_timestamp()`), because it is a fact shared between processes, not a local deadline.

`CoordinationService` holds the token. It renews on a timer and drops the token when a renewal fails, except when the renewal provably never reached SQL (`not_started` with `OVERLOADED`); without a token it answers every command `not_started`. Lease expiry therefore stops mutation and allows a new election. It changes no generation, allocation or operation.

### Generations and their states

| State      | Set by           | Worker may `begin`, `acquired` | Worker may `settle` | Reservation |
| ---------- | ---------------- | ------------------------------ | ------------------- | ----------- |
| `active`   | `admit`          | yes                            | yes                 | charged     |
| `draining` | `transition`     | no                             | yes                 | charged     |
| `orphan`   | `transition`     | no                             | yes                 | charged     |
| `fenced`   | no code in `src` | no                             | no                  | charged     |
| `retired`  | `retire`         | no                             | no                  | released    |

`transition` sets a generation that is `active`, `draining` or `orphan` to `draining` or `orphan`; nothing returns a generation to `active`. `retire` accepts a generation in any of those three states, so the order "draining, fence, orphan, retire" is the convention of the qualification fixture (`retire` in `tests/pro/application-fixture.ts`), not a rule the store enforces. Credentials of `fenced` and `retired` generations fail authentication.

### Admission of whole generations

A worker cannot do anything until an owner has admitted its generation, and admission is all or nothing. `admit` runs in one transaction under an exclusive authority lock. It refuses when four non-retired generations exist or three are active. For each requested server it locks the budget row and requires that the units equal the server's `generation_units` and that reserved units plus the new units plus `operations_reserve` plus `controller_units` do not exceed `max_units`. Only then does it insert the generation as `active` with all its allocations. Because at most three may be active, a fourth generation can exist only while another is draining or orphaned; the implementation plan calls this the shared surge and debt slot. A generation that cannot be retired keeps it occupied.

The worker then sends `boot`. The store requires the generation to be `active`, binds the boot ID once, checks runtime, container and artifact against the admitted row, and returns the grant. Until then `begin` and `begin_registered` are refused with `WORKER_BOOT_NOT_BOUND`.

### Budgets and reservations per physical server

A budget row is one physical server's profile: `max_units`, `operations_reserve`, `controller_units`, `generation_units`. Once written it cannot change (`BUDGET_PROFILE_IMMUTABLE`). "Reserved" is always computed as the sum of allocations of generations whose state is not `retired`; nothing subtracts for an idle, draining or dead worker. The qualification fixture configures the source server as 64 units with 8 reserve, 3 controller units and 13 per generation, so four generations fill it to 63.

`src/execution/domain/physical-budget.ts` holds a separate, static check of the same arithmetic in connections: `referenceSourceBudget` compiles to 63 of 64 (8 reserve, four generations of 6 business, 6 cancel and 1 probe connection, three controller probes) and `referenceControlBudget` to 28 of 64. The reference control and provider runtimes compile `referenceControlBudget` with their own server ID at startup and export the reserved units in their private metrics; `referenceSourceBudget` is only exported through the coordination facet. Neither reads the ledger.

### Operations

An operation row is keyed by generation and operation ID and moves through four phases.

| Phase       | Entered by                                                                             | Identity                                    |
| ----------- | -------------------------------------------------------------------------------------- | ------------------------------------------- |
| `acquiring` | `begin`                                                                                | The supplied intent, otherwise NULL         |
| `running`   | `acquired` from `acquiring`; or `begin_registered` directly                            | Recorded                                    |
| `debt`      | `settle` with state `debt`, from any unsettled phase                                   | Kept; a supplied identity fills a NULL only |
| `settled`   | `settle` with state `settled`, from any unsettled phase; or `retire` for all remaining | Kept                                        |

`begin` checks two limits: at most `maxOperationsPerSource` operations in any phase except `settled` per generation and source, and at most 1,000,000 operations per generation over its lifetime (the counter `operation_count` never decreases). An identity that names a server or a provider must name one the generation holds an allocation on; it must not name both, and must not name another generation. `settle` refuses an identity that conflicts with the recorded one.

### The authority client and its commands

`AuthorityClient` (`client.ts`) implements `OperationAuthority` in the worker. It talks HTTPS to the control server, authenticates with the generation credential, and tracks every operation it owns.

| Command            | Sent by                             | Deadline                   | Client admission lane                       | Effect in the store                                                                 |
| ------------------ | ----------------------------------- | -------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------- |
| `boot`             | `verify()`                          | 500 ms from the call       | ordinary                                    | Binds the boot ID, returns the grant                                                |
| `begin`            | `begin()`                           | the task deadline          | ordinary; reserved for cancel/probe intents | Inserts the operation as `acquiring`                                                |
| `begin_registered` | `beginRegistered()`, when enabled   | the task deadline          | ordinary                                    | Inserts the operation as `running` on a PostgreSQL session that is already recorded |
| `acquired`         | `acquired()`                        | 500 ms from the call       | reserved                                    | Records the identity, `acquiring` to `running`                                      |
| `settle`           | `settle()`                          | 500 ms from the call       | reserved                                    | Records `settled` or `debt`                                                         |
| lookup             | internally, after a failed dispatch | 250 ms, see "Bounds" below | the failed command's lease                  | None; reads the stored outcome                                                      |

`begin` uses the task deadline because it grants new work. `acquired` and `settle` have their own 500 ms because the resource they describe already exists and must be recorded even after the task has expired. When `begin` carried a `local_and_remote` provider intent, the identity is already committed and a matching `acquired` sends nothing. Each command is generated once with a UUIDv7 ID; the stored outcome under that ID turns any repeat into a read.

### What counts as uncertain

Every failure is classified, and the classification decides who keeps the capacity.

`not_started` requires proof that nothing was written: local admission failed or the deadline passed before dispatch; the HTTPS layer proves the request was never sent; the server replied `not_started`; the SQL function returned a rejection row with no mutation; the pool refused the checkout; or a statement failed in a way that provably left nothing behind. What counts as that last proof depends on the path:

- Worker operation commands (`begin`, `begin_registered`, `acquired`, `settle`) run as one autocommit call of an installed function (`#autocommitQuery` in `postgres-store.ts`). A driver error is `not_started` only when the server aborted the statement with one of four SQLSTATEs (`57014`, `55P03`, `40P01`, `40001`) and a `ROLLBACK` on the same connection then completed.
- Owner commands and election (`configureBudget`, `admit`, `transition`, `retire`, `bindBoot`, `elect`, `renew`, `resign`) run in an explicit transaction (`#transaction`). An error before `COMMIT` followed by a completed `ROLLBACK` is `not_started`.

Everything else is `uncertain`:

- In the client: a dispatched command that failed or timed out and was not recovered by a lookup that found it or by the original reply arriving inside the observation window; a reply saying `uncertain`; a receipt or identity that does not match what was sent.
- In the store: on the autocommit path any other driver error, a malformed result or a failed postcondition; on the transaction path a failed `COMMIT` or a failed `ROLLBACK`.
- In the service: any unclassified error after the store was called.
- In the ledger: an operation in `debt`, and an unidentified acquisition.

Uncertainty is sticky. The client counts it and never clears it: `healthy()` stays false, `verify()` refuses, and `close()` throws while ownership remains. The store fences its pool permanently. A lookup that answers "missing" proves nothing while the original response is still outstanding, and no business call is repeated to find out.

### Fencing and journals

Fencing means making an old owner unable to act. Three mechanisms carry the name: the epoch check inside every mutation; the permanent refusal of a pool after an uncertain result (`FencedPostgresPool`); and runtime fencing, which is the one retirement depends on.

`DockerRuntimeFencer.fence` accepts a binding (generation, runtime, container, artifact). It confirms the Docker daemon is the bound runtime, inspects the exact container and requires the trusted image for that artifact, the project labels and restart policy `no`. It then kills the container if it is running, runs `docker wait`, inspects again and requires that it is not running, has no PID and has a finish time (`RUNTIME_EXIT_UNCONFIRMED` otherwise); removes it; and signs the evidence with Ed25519. It journals each phase: `intent` before the kill, `exited` before the removal, `complete` with the receipt. A repeated call resumes from the records instead of starting over. Any failed Docker command is `DOCKER_FENCING_OPERATION_UNCONFIRMED`, and the fencer refuses to run when an ambient `DOCKER_*` variable could redirect it to another daemon.

`FileFencingJournal` stores those records under `<directory>/<generation>/<containerId>/<phase>.json`. Each is authenticated with an HMAC, written to a temporary file, synced and published by hard link, so an existing record is never overwritten; a different record at the same path is a conflict. On read, an unsigned record is accepted only in the older `complete` form, whose receipt the fencer then verifies cryptographically. Any unreadable, foreign, corrupt or unwritable record fences the journal instance for good. Nothing resets it.

`PublicRuntimeReceiptVerifier` checks a receipt with the public key only and accepts only the current `v2.` Ed25519 proof format. The control process and the provider construct only this verifier; the signing key stays with the owner composition. `DockerRuntimeFencer.verify` additionally accepts an older proof format authenticated with an HMAC under the fencer key.

### Retirement and its proofs

`PostgresCoordinationStore.retire(token, commandId, receipt)` is the only code that sets a generation to `retired`, and so the only code that releases a reservation. In order:

1. The receipt must verify: a valid signature over evidence whose binding and image match the trusted artifact map (`UNTRUSTED_RUNTIME_RECEIPT` otherwise).
2. The generation must have at most 128 unsettled operations and at most 65,536 recorded PostgreSQL resources (`SETTLEMENT_PROOF_BUDGET_EXHAUSTED` otherwise), and each unsettled operation must have an identity. One unidentified acquisition stops retirement (`UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED`).
3. The settlement probe must confirm every recorded PostgreSQL resource and every unsettled operation identity as gone (`SOURCE_SETTLEMENT_UNCONFIRMED` otherwise).
4. Inside one transaction, under the authority check and exclusive budget locks: the generation must not be `retired` or `fenced` (`GENERATION_FENCED`); the receipt's runtime, container and artifact must equal the generation's (`FOREIGN_RUNTIME_RECEIPT`); and the resources and unsettled operations must be exactly those that were probed (`RETIREMENT_RACED_RESOURCE_ACQUISITION`, `RETIREMENT_RACED_NEW_OPERATION`).
5. The remaining operations become `settled`, the generation becomes `retired`, and the receipt is stored as `fencing_evidence`.

Steps 1 to 3 run before the transaction and write nothing; a refusal there leaves the ledger as it was.

"Gone" is positive evidence. `PostgresSettlementProbe` connects read-only to the configured server, checks that its identity marker, database, role and major version match, and requires that no row of `pg_stat_activity` has the recorded PID together with the recorded backend start time. `SourceSettlementProbe` sends a cancel for each `local_and_remote` provider operation and then requires a terminal `settled` status with a matching receipt; the cancel acknowledgement alone is not enough. A `local_io` identity needs no remote check. A probe that fails or cannot answer returns false and the capacity stays charged.

### Debt and its recovery path

Debt has two faces. In the worker, `PhysicalOperations` and `SourceFacades` count it per process; those counters only grow, and a worker with debt reports itself not ready (see [Query Execution](query-execution.md)). In the ledger, debt is an unsettled operation row inside a generation whose whole reservation is still charged. A debt row also keeps occupying one of the generation's per-source operation slots.

There is one way out, and an infrastructure owner takes it explicitly: fence the generation's runtime and call `retire` with the receipt. The qualification fixture wraps this as mark `draining`, stop, fence, mark `orphan`, retire. The operator procedure is the [recovery runbook](../operations/recovery.md). Retirement requires the proofs listed above and refuses when the receipt is untrusted or belongs to another runtime, an acquisition is unidentified, the proof would exceed its bounds, a probe is unhealthy or negative, the ledger changed during the proof, or the authority token is stale.

Elapsed time releases nothing because no code computes a release from time: lease expiry only allows `elect`, and `elect`, `renew` and `resign` write only the authority row. A new authority token releases nothing because the token is a precondition of `retire`, not evidence; the evidence comes from the fencer and the probe. A dead worker releases nothing because reserved capacity is counted from rows, not from processes. The reason is the settlement invariant in [AGENTS.md](../../AGENTS.md): a missing heartbeat or a new owner says nothing about whether the old backend is still running a query.

The reference control process never calls `retire` (there is no wire command for it), and its `ownerOnlySettlement` probe confirms only an empty list, so it could not prove the settlement of any resource. Retirement with real probes belongs to a trusted owner composition. Debt retained on qualification stands is covered in [stands](../qualification/stands.md).

<a id="metadata-redispatch"></a>

## Metadata redispatch

Protocol v1 forbids retries. The one approved exception lets the authority client send one control command a second time. It concerns control metadata only and is implemented by `MetadataRedispatch` (`metadata-redispatch.ts`) and `AuthorityClient.#command` (`client.ts`).

- **Policy.** `metadataRedispatch` is `"disabled"` or `"once_after_not_started"`. The library default is `"disabled"`. Only the reference worker composition, `src/reference/runtime.ts`, selects `"once_after_not_started"`.
- **Commands.** `begin`, `begin_registered`, `acquired` and `settle`. Never `boot`.
- **Trigger.** A reply from the control server, received over the certificate-verified TLS connection, that passes the reply schema (`confirmedControlReply` in `control-response.ts`), carries the same command ID, and says `not_started` with code `OVERLOADED`. Nothing else qualifies. The control side answers `OVERLOADED` when its admission queues or the command's task budget refuse it (`ControlServer`, `assertControlDispatchOpen`), when the write coalescer or the store pool is full, or when `begin` meets the per-source or lifetime operation limit; every one of these is proven to have written nothing.
- **Count.** One additional dispatch per command, sent after the first, never in parallel. The reply to the second dispatch is final, including a second `OVERLOADED`. If the second dispatch itself fails in transport or times out, the ordinary lookup and uncertainty rules above apply to it.
- **Same command.** With the policy enabled the client takes a frozen copy of the command before the first dispatch (bounded to 16,384 bytes), so both dispatches carry the same command ID and body and therefore the same hash. If both were to arrive, the stored outcome makes the second a replay.
- **Same deadline and ownership.** The second dispatch runs under the original absolute deadline (the task deadline, or the 500 ms bookkeeping deadline) and inside the admission lease the command already holds. There is no backoff delay and no new deadline: for `begin` and `begin_registered` the second response gets its own expiry timer, armed for the same absolute deadline and the same observation cutoff. The two-socket bound is unchanged.
- **Preconditions.** The client checks, both before and after it closes the first response, that it is not draining and that the deadline has not passed; for `begin` and `begin_registered` it also requires that the task is not aborted and that the client is healthy. The second dispatch starts only after the first response is closed. If a check fails, the first `not_started` reply stands.
- **Accounting.** `metadataDispatches()` returns the policy and saturating counters of control attempts, lookup attempts and redispatches.

It never covers: a command that failed local admission or expired before dispatch; a request that was not sent; a transport error or timeout; a malformed reply or one for another command ID; an `uncertain` reply; `not_started` with any other code; a lookup result; or any source business call, loader or authorizer. Those keep the lookup and uncertainty rules above. Tests: `tests/pro-authority-redispatch.test.ts` (fast suite) and the redispatch cases in `tests/pro/http.test.ts`. Specification: section 10.5.

## Invariants

"Enforced at" names the code that refuses a violation. Files without a directory are in `src/execution/infrastructure/coordination/`. `tests/*.test.ts` belong to the fast suite; files under `tests/pro/` and `tests/qualification/` belong to other suites, described in [testing](../engineering/testing.md).

| #   | Invariant                                                                                                                                                                   | Enforced at                                                                  | Covered by                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1   | One authority. Election needs an expired lease and increments the epoch; every mutation rechecks owner, epoch and lease after its lock wait                                 | `elect`, `#fence` in `postgres-store.ts`; `operation_context_v8`             | `tests/pro-control-command-lock.test.ts`, `tests/pro/coordination.test.ts`                  |
| 2   | A change of owner or epoch conflicts with in-flight mutations, and a lease renewal does not                                                                                 | `authority-epoch-fence.ts`, attested by `PostgresCoordinationStore.verify`   | `tests/qualification/authority-lease-fence.test.mjs`                                        |
| 3   | A mutation takes the per-command advisory lock before any authority, generation, budget or operation lock                                                                   | `command-lock.ts`; `#command`; `operation_context_v8`                        | `tests/pro-control-command-lock.test.ts`                                                    |
| 4   | At most four non-retired generations, at most three active. A generation reserves exactly `generation_units` on each server, within the server's budget, or is not admitted | `admit`; literals in `coordinationConfigSchema`                              | `tests/pro/coordination.test.ts`; no test asserts `SOURCE_BUDGET_EXHAUSTED` by name         |
| 5   | A reservation is charged in every state except `retired`, and only `retire` releases it                                                                                     | `admit`, `retire`                                                            | `tests/pro/control-runtime.test.ts`                                                         |
| 6   | `begin` commits the intent row, within the per-source limit, before the caller acquires the resource                                                                        | `operation_begin_v8`; call order in `PhysicalOperations` and `SourceFacades` | `tests/pro-control-autocommit-ownership.test.ts`, `tests/pro-authenticated-control.test.ts` |
| 7   | An identity names an allocated server or provider of its own generation, never both a server and a provider                                                                 | `resourceIdentitySchema`; `identityChecks` in `operation-functions.ts`       | `tests/pro-resource-identity-discriminator.test.ts`, `tests/pro/coordination.test.ts`       |
| 8   | A repeated command ID with the same hash returns the stored outcome without mutation; a different hash is a conflict                                                        | `operation_context_v8`; `#command`                                           | `tests/pro-authenticated-control.test.ts`, `tests/pro/coordination.test.ts`                 |
| 9   | A store error is `not_started` only with proof that nothing committed (see "What counts as uncertain"); otherwise it is `uncertain` and the pool is fenced                  | `#autocommitQuery`, `#transaction`                                           | `tests/pro-control-autocommit-ownership.test.ts`                                            |
| 10  | Client uncertainty is permanent, and the client owns at most 32 operations                                                                                                  | `#command`, `#claimOperation`, `close` in `client.ts`                        | `tests/pro-authority-ownership.test.ts`                                                     |
| 11  | A missing lookup does not disprove an outstanding original response, and nothing is accepted after the cutoff                                                               | `ownControlResponse`; `#command`                                             | `tests/pro-control-response.test.ts`, `tests/pro-authority-ownership.test.ts`               |
| 12  | Redispatch happens at most once and only as described above                                                                                                                 | `MetadataRedispatch`; `#command`                                             | `tests/pro-authority-redispatch.test.ts`                                                    |
| 13  | Retirement needs a verified receipt, identified operations, a positive probe and an unchanged ledger                                                                        | `retire`                                                                     | `tests/pro/coordination.test.ts`; the probe and race refusals are not asserted by name      |
| 14  | Fencing records are immutable, and any journal uncertainty fences the journal permanently                                                                                   | `FileFencingJournal`                                                         | `tests/pro-fencing-journal-binding-order.test.ts`                                           |

## Ports and adapters

| Port                     | Declared in                                         | Adapter                                                        | Talks to                                            |
| ------------------------ | --------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------- |
| `OperationAuthority`     | `src/execution/application/generic-contracts.ts`    | `AuthorityClient`                                              | Control server over HTTPS                           |
| `ControlEndpoint`        | `src/execution/application/coordination-service.ts` | `CoordinationService` (application), hosted by `ControlServer` | Workers                                             |
| `SharedControlStore`     | `src/execution/application/coordination-service.ts` | `PostgresCoordinationStore`                                    | Control PostgreSQL, pool of two connections         |
| `RuntimeFencer`          | `src/execution/application/distributed-ports.ts`    | `DockerRuntimeFencer`                                          | Docker CLI; `FileFencingJournal` on the file system |
| `RuntimeReceiptVerifier` | `src/execution/application/distributed-ports.ts`    | `PublicRuntimeReceiptVerifier`, `DockerRuntimeFencer`          | Nothing; cryptographic check                        |
| `SettlementProbe`        | `src/execution/application/distributed-ports.ts`    | `PostgresSettlementProbe`, `SourceSettlementProbe`             | Source PostgreSQL (read-only); provider over HTTPS  |

Beyond the port, the store exposes owner-only methods with no wire command: `configureBudget`, `admit`, `transition`, `retire`. At startup `PostgresCoordinationStore.verify` checks the database identity, isolation level, role attributes, server version, durability settings and the exact installed function definitions, and fences the pool if any differ. The store may combine two worker commands issued under the same authority token into one statement (`control-write-coalescer.ts`, `control-write-pair.ts`); each keeps its own credential check, lock, outcome and replay decision.

## Dependencies

- Enforced by `scripts/check-architecture.mjs`: domain and application files import no Node, adapter or presentation code, and nothing under `src/execution` imports Catalog, Work Items or the reference directories.
- Convention: the coordination adapters import the sibling `infrastructure/http` and `infrastructure/postgres` helpers and `src/shared`. They are imported by the two composition roots above, `src/reference-provider/runtime.ts` (receipt verifier and `commandHash`), `src/reference/metrics-summary.ts` and `src/exports/coordination.ts`.

## Bounds, deadlines and ownership

| Bound                                                   | Value                                                                                     | Set by                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Bookkeeping acknowledgement                             | 500 ms                                                                                    | `ownershipBookkeepingMs` in `client.ts`; a literal for `boot`              |
| Observation of a `begin` or `begin_registered` response | task deadline + 250 ms                                                                    | `controlOutcomeObservationMs` in `control-response.ts`                     |
| Lookup                                                  | 250 ms from its start, never past the observation deadline                                | `AuthorityClient.#command`                                                 |
| Client admission and sockets                            | 2 active, 32 queued, 1 reserved for bookkeeping; 2 sockets                                | `FairAdmission` and `Agent` in the `AuthorityClient` constructor           |
| Operations owned by one client                          | 32                                                                                        | `#claimOperation`                                                          |
| Command body, reply and stored outcome                  | 16,384 bytes                                                                              | `commandHash`; `#command` in both client and store                         |
| Resource identity                                       | 4,096 bytes                                                                               | `postgres-store.ts`                                                        |
| Authority lease and renewal                             | Lease 500 to 5,000 ms; renewal every 100 ms or more (the reference control uses 1,000 ms) | `leaseMs` in `coordinationConfigSchema`; `CoordinationService` constructor |
| Generations and allocations                             | 4 non-retired, 3 active; 1 to 8 servers per admission, 1 to 64 units each                 | `maxGenerations`, `maxActiveGenerations`; `GenerationAdmission`            |
| Unsettled operations per generation and source          | 1 to 6                                                                                    | `maxOperationsPerSource`                                                   |
| Store pool                                              | 2 connections; statement 250 ms, query 500 ms, transaction 1,000 ms                       | `PostgresCoordinationStore` constructor                                    |
| Coalesced writes                                        | 64 owned, pairs of 2, 1 ms wait                                                           | `control-write-coalescer.ts`                                               |
| Retirement proof                                        | 128 unsettled operations, 65,536 resources                                                | `retire`                                                                   |
| Fencer and journal                                      | 8 pending fences; 15 s per Docker command; records of at most 8,192 bytes                 | `docker-fencer.ts`, `fencing-journal.ts`                                   |
| PostgreSQL probe                                        | 1 connection per server; statement 200 ms; batches of 512                                 | `postgres-settlement.ts`                                                   |

The client measures its deadlines on the injected `Clock` (`systemClock` is `performance.now()`); `PostgresSettlementProbe` uses `systemClock` directly. `AuthorityClient.#command` releases its admission lease in a `finally` block after it has aborted the lookup, closed the owned response and awaited both. The general ownership rules are in [resource ownership](../engineering/resource-ownership.md).

## How to change it

| Change                                     | Read first                                                                                                                 | Tests                                                                                                                                                                                    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client deadlines, ownership, lookup        | `client.ts`, `control-response.ts`, `authority-error.ts`; specification 8.2 and 9.5                                        | `tests/pro-authority-ownership.test.ts`, `tests/pro-authority-admission.test.ts`, `tests/pro-control-response.test.ts`                                                                   |
| Redispatch policy                          | The section above; specification 10.5. It is an approved exception: widening it is a human decision                        | `tests/pro-authority-redispatch.test.ts`                                                                                                                                                 |
| SQL operation functions                    | `operation-functions.ts`, `function-attestation.ts`, [the functions runbook](../operations/control-operation-functions.md) | `tests/qualification/authority-lease-fence.test.mjs`, `control-outcome-lookup.test.mjs`, `registered-session.test.mjs`; `tests/pro/function-attestation-native.ts`                       |
| Store failure classification               | `#autocommitQuery` and `#transaction` in `postgres-store.ts`; `FencedPostgresPool`                                         | `tests/pro-control-autocommit-ownership.test.ts`, `tests/pro-database-diagnostic.test.ts`                                                                                                |
| Admission, budgets, transition, retirement | `admit`, `configureBudget`, `transition`, `retire`; the owner flow in `tests/pro/application-fixture.ts`                   | `tests/pro/coordination.test.ts`, `tests/pro/control-runtime.test.ts`, `tests/pro/fleet-control.test.ts`                                                                                 |
| Fencer, journal, receipts, probes          | `docker-fencer.ts`, `fencing-journal.ts`, `runtime-receipt.ts`, `postgres-settlement.ts`, `source-settlement.ts`           | `tests/pro-docker-target.test.ts`, `tests/pro-fencing-journal-binding-order.test.ts`, `tests/pro-resource-identity-discriminator.test.ts`, `tests/pro/control-lookup-settlement.test.ts` |

Installed function versions are immutable. A behaviour change is a new version beside the old ones, with its own digest and installation record; at startup the store attests the exact versions it calls. Budgets, slot counts, deadlines and limits on this page are definitions in the sense of [the qualification process](../qualification/process.md) and change only by human decision.

## Specification sections

In `docs/Progressive-Query-Engine-Production-Design.md`: 7.5 (the coordination package facet), 8.2 (task deadlines, bookkeeping, command IDs), 9.5 (physical capacity, lookup window), 10.5 (metadata redispatch), 10.6 (ownership), 15.1 and 15.3 (capacity scope and provider settlement), 24.2 (fleet budget arithmetic), the subsection "Owner-installed coordination operation functions" of section 28, and Appendix A. Admission, the three-plus-one slot model and the retirement rule are stated in `docs/PQE-PRO-Implementation-Plan.md`, section C.

## Known divergences and open questions

- **No normative section and no `src` composition for the owner path.** The specification does not define `admit`, `retire`, the fencer or the fencing journal; the rules above come from the code and from section C of the implementation plan. Admission, budget configuration, fencing and retirement with real probes are wired only in the qualification fixture.
- **`quiescent` receipts cannot retire anything.** `RuntimeReceipt.action` allows `"fenced"` or `"quiescent"` and the implementation plan allows retirement after "irreversible quiescence", but both verifiers accept only evidence whose action is `"fenced"`, and nothing in `src` produces a quiescent receipt.
- **The `fenced` generation state is never written by `src`.** The table constraint, authentication, the SQL functions and metrics know it, and tests seed it directly, but no store method sets it. `retire` would refuse a generation in that state.
- **Section 14.10 describes a different recovery.** "Explicit debt recovery" there is a process-local `reconcile()` of a local adapter, which matches the lab executor `src/catalog/infrastructure/postgres-executor.ts`. The coordination recovery path is retirement.
- **Owner-command errors are classified by message text.** `#transaction` maps a thrown message containing `EXHAUSTED`, `GENERATION` or `BOOT_BINDING` to an `AuthorityError` code, unlike the typed map used for operation rejections. As a result `admit` reports `GENERATION_SLOTS_EXHAUSTED` and `SOURCE_BUDGET_EXHAUSTED` as `not_started` with code `OVERLOADED`.
- **A debt row can be settled later without proof.** `operation_settle_v8` accepts `settle` for any operation that is not `settled`, including one in `debt`, so a second `settle` with state `settled` would clear a debt row on the worker's word. No worker path reviewed sends one (`PhysicalOperations.run` and `SourceFacades` each settle an operation once, and the client forgets the receipt after a committed `settle`), and the generation's reservation stays charged until `retire` either way. Whether the function should refuse `debt` to `settled` is an open question for the owner.
- **Redispatch timer wording.** Section 10.5 says no new timer is created. The client creates no delay timer, but a redispatched `begin` or `begin_registered` arms a fresh response-expiry timer for the original absolute deadline (`ownControlResponse`). The deadline is unchanged; only the wording differs.
- **Uneven test coverage of refusals.** `SOURCE_BUDGET_EXHAUSTED`, `BUDGET_PROFILE_IMMUTABLE`, `SETTLEMENT_PROOF_BUDGET_EXHAUSTED`, `SOURCE_SETTLEMENT_UNCONFIRMED`, `FOREIGN_RUNTIME_RECEIPT`, `RETIREMENT_RACED_*` and `RUNTIME_EXIT_UNCONFIRMED` appear in no test by name.
