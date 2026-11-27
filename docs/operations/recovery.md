# Ownership-preserving recovery

Only a trusted infrastructure owner can perform the retirement/fencing operations described here. Worker endpoints accept execution metadata, not owner retirement commands. Preserve every failed run and durable outcome. Recovery is not a background retry, business retry or debt timer. This runbook targets only the exact project-owned profiles and runtimes identified in an approved manifest.

## Cancellation debt

1. Remove affected admission/routing; inspect readiness and source/authority health. Keep original request, operation, generation, boot/runtime identity, server ID and command hash in protected evidence. Do not attach tenant context, JWTs, SQL arguments or provider bodies.
2. Distinguish logical completion, local transport cleanup, cancellation acknowledgement, source physical settlement and durable settlement acknowledgement. Any missing boundary keeps its appropriate owner charged. For `local_io`, fetch abort may free proven local resources while the remote outcome remains unknown; it cannot assert remote shutdown. Strict `local_and_remote` requires positive durable status/settlement proof.
3. Identify every original PostgreSQL backend tuple, including server/cluster, database/role, PID and backend start identity; do not inspect a reused PID alone. Observe read-only activity from an independently budgeted probe. A missing backend at one instant is insufficient when acquisition/dispatch identity is unknown or the old runtime can resume.
4. Coalesce owner reconciliation; acquire the same authority/budget transaction guards as normal mutations. Require irreversible source quiescence or a trusted runtime receipt binding the immutable container/runtime/boot/artifact identity, then positive source settlement. Unknown acquisition, incomplete fencing or an unavailable probe remains charged. Never infer settlement from a read-timeout rejection, cancel socket close, heartbeat, object deletion or age.
5. Submit idempotent owner retirement only with the current epoch and exact proofs. Independently confirm the intended allocation change and original source absence. Do not retire unrelated generations, clear a whole Map, truncate tables or reset metadata/journals.
6. Restore traffic only after readiness, budgets, source ownership and a fresh independently authorized tenant-isolation request pass. Keep rejected/uncertain outcomes visible in evidence.

## Coordinator failure and stale authority

Lease expiry permits election, not resource release. Preserve existing generations, operation intents, budgets, committed outcomes and fencing evidence. Verify the previous controller's immutable runtime and uncertain control-role slots. Elect the successor through the transactional epoch store using an admitted role allocation; do not reuse a poisoned pool or assume the old role's connections disappeared because its heartbeat stopped.

The new epoch fences mutations transactionally while locking affected budget rows. Test a stale epoch rejection before trusting takeover. A worker may resume with its existing generation/boot binding and durable operation ownership; it must not bind the same generation to another runtime. If a command acknowledgement was lost, look up the committed outcome using the exact original command ID/hash/generation. Missing or unavailable lookup is uncertainty; never replay root/group business work to discover what happened.

A new controller cannot retire worker reservations just because it inherited no local counters. If the fourth shared surge/debt slot is occupied, stop replacements until owner-controlled fencing and positive settlement permit release. Record both the elected epoch and unchanged allocations across takeover.

## Provider restart or lost acknowledgement

A strict provider owns durable operation identity, input hash, owner generation and terminal result/status. After dispatch/cancel acknowledgement loss, use the declared status/settlement contract; cancel acknowledgement alone cannot release capacity. The cooperative reference provider requires trusted recovery evidence before reconciling its previous owner. Never manufacture a provider settlement receipt from worker timeout or current absence.

Provider restart must not execute already-committed business work again. Status unavailable, foreign receipt, wrong artifact/runtime, unknown input hash or failed source proof keeps debt and readiness closed. Keep local-only unknown remote outcomes separate from strict provider debt; do not sum them into a fictitious active remote count.

Preserve historical unknown-outcome counters after successful owner recovery. A counter is not permission to release capacity: the exact operation must have a known strict remote identity, a matching settled provider row and positively retired provider owner, followed by trusted worker fencing and positive source settlement. The native retired-history validator reads these facts without mutation and accepts only the exact reviewed historical worker artifact or current verified artifact. Missing/foreign/nonterminal proof and unidentified acquisition remain charged. A failed workload remains failed even when its explicitly scoped cleanup succeeds.

## Pool exhaustion

Inspect occupied business operations, queued tasks, root reserve, source lease identity, cancel/probe pools, transaction state, server connection envelope and poisoned control/provider pools. Distinguish offered overload from leaked ownership. Bound new work through admission; do not raise PostgreSQL max connections, pool size, task deadline or tenant quota as an incident shortcut.

A permanent control/provider pool fence rejects queued and subsequent work and does not reconnect. Destroying its local sockets is not proof that every original remote session settled. Replacement processes/role slots require separate compiled budget and positive old-session proof. Never mass-terminate PostgreSQL sessions or target foreign databases/roles.

## Memory growth

Correlate RSS, sampled heap, retained execution memory, queued/active requests, slow readers, materialized rows, writer buffers, quarantine and physical debt. Remove new admission and drain the affected owned worker when safe; preserve bounded metrics/time-series and the exact source/artifact freeze. Do not force GC during active qualification traffic or label a quiescent retained-heap observation as sampled active heap.

The reference gates remain RSS ≤768 MiB, sampled heap ≤384 MiB and final quiescent retained-heap growth ≤16 MiB. A failed bound remains a failed run; no post-run threshold relaxation, discarded samples, silent cancellation-as-success or restart that erases evidence. Heap snapshots may contain secrets; do not save them in the public evidence bundle.

## Isolation, protocol or buffering incident

For suspected isolation disclosure, stop affected ingress immediately, preserve minimal protected evidence and notify the deployment's explicitly authorized incident channel through its human operator. No automated external messaging is configured here. Review trusted identity provenance, independent D authorization, cursor scope, FORCE RLS and transaction-local settings. Reopen only after repair, native isolation qualification and independent review.

For protocol faults, freeze query/protocol/SDK/config versions and pause rollout. Never loosen schemas, accept duplicate IDs, skip sequence validation or merge streams. For data arriving only at the end, reproduce with a controlled latch through every real proxy hop. Compare enqueue/write/parse observations without subtracting unrelated host clocks. Use a new request on a preselected qualified transport only after the cause is known.

## Protected targets

The historical local PostgreSQL target remains `127.0.0.1:55432/pqe_local_test` under `.runtime/postgres/`. New Docker PG17, PG18 and control profiles are separate, guarded project-owned identities. Guard each immutable container/image/run/cluster/database marker before any fault. Use only the runner's scoped bootstrap and exclusive run lock. Never substitute an external `DATABASE_URL`, delete an owner journal, reset existing test data, disable RLS or broaden business-reader privileges to make recovery pass.
