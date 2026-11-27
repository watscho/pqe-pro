# Drain, kill switches and rollback

Reference operations are local-only until the frozen candidate, deployment topology and operational exercises pass. This runbook authorizes no external action. The infrastructure owner supplies the exact immutable target manifest and approved traffic controller. Do not substitute arbitrary database URLs, process names or Docker container names.

## Readiness and liveness

Worker `/health/live` reports that its HTTP process can answer; `/health/ready` reports admission/source/authority readiness and returns 503 while draining or unhealthy. Controller/provider `/live` and `/ready` are separate private service paths. A ready process is not proof of zero durable debt; a live process is not permission to route queries. Metric authorization remains separate from public health probes.

Keep readiness removal and socket draining independent. Remove the instance from new-request routing, confirm propagation through the actual proxy/load balancer, then stop its application listener. On owned Nginx, a newly loaded header/config is insufficient: observe every owned old proxy worker exit before stopping its backend. In-flight streams retain their original protocol and transport owner.

## Planned worker shutdown

1. Record candidate hash, configuration hash, generation, immutable container/runtime identity, boot identity, physical-server allocations and current epoch. Verify the target is project-owned and in the approved run manifest. Snapshot private diagnostics without credentials/bodies.
2. Stop new traffic to that generation and confirm routing removal. Use the host/runtime's existing trusted lifecycle interface; there is no public administration/kill route.
3. Deliver SIGTERM to that exact owned process/container. The reference main entry point handles SIGTERM/SIGINT through one idempotent `close()` promise. `QueryServer.close()` drains admission/listeners first, permits the configured drain interval, then aborts unfinished accepted work and waits for their finally/cleanup paths. Repeated signal/retry must not create another shutdown owner.
4. Observe handler completion, original source promises, rollback, verified cancel transport, source/control probes and pool closure. A logical terminal/closed response does not prove settlement. The bounded hard cutoff may destroy sockets; it cannot clear source or generation reservations.
5. Record natural process exit and independently inspect original PostgreSQL backend identities and strict provider operation statuses. Trusted runtime fencing and positive source settlement are retirement prerequisites. A clean local counter or exited process alone cannot retire a generation.
6. Ask the trusted infrastructure owner to retire the exact generation transactionally under the current epoch. Release only allocations positively proven quiescent. Uncertain evidence leaves the allocation charged and admission closed.

The fixed `REFERENCE_WORKER_DRAIN_REQUIRES_TRUSTED_OWNER_RECOVERY` line means shutdown could not prove cleanup. Preserve the run, reservation and source identities. Do not force a success code, delete a journal or replace the generation to hide it. A short configured test cutoff and destructive cutoff need separate evidence; a graceful pass proves neither.

## Feature disable and emergency containment

`SourceAdapter.featureEnabled` and configured circuit breakers are trusted composition ports. The generic engine checks them before new dispatch; they do not replay business work or fabricate ready cells. The current reference JSON configuration does not expose a remotely mutable group switch. Implement/qualify host-owned switch wiring before promising an operator command for it. An optional-group change still needs its contract-prescribed terminal resolution.

If a tested targeted switch is unavailable, remove the affected route/generation from ingress and drain the owned process. For isolation/protocol/resource violations, stop new affected traffic immediately. An ordinary JSON B route uses the same authorization/loaders and does not bypass an isolation flaw or physical debt. Any transport-mode fallback is selected before a new fetch; never convert an active C stream, restart D's budget or merge executions.

## Rolling replacement and shared slot

The reference source envelope has three active generations plus one shared surge/debt slot. Each generation reserves 13 units (6 business + 6 cancel + 1 probe), including draining and orphan states. The physical server allocation is 63/64 after three controller probes and eight operational units. Control/provider allocations are separately compiled; their uncertain role slots also count.

Admit the replacement durably before allowing it to connect, only if the shared slot is free. Bind its generation and immutable runtime once, verify source/authority/TLS readiness, then route new requests. Drain the old generation and retire only after positive trusted proof. An orphan already occupying the fourth slot blocks another replacement. Never temporarily grow pools, launch an unmanaged worker, reuse a fenced control/provider role slot or treat heartbeat expiry as spare capacity.

## Rollback

Freeze the rollback target's exact package/image/configuration hashes and contract compatibility before rollout. Stop routing new requests to the defective candidate. Drain active requests under their existing version; route subsequent requests to the last independently qualified compatible artifact only after its own admission/readiness succeeds.

Keep protocol version, query schema version and package version separate. Strict unknown-key receivers may reject added fields, groups or enum variants. Validate both consumers and cursor key compatibility before rollback. Preserve prior signing verification keys for the approved cursor TTL; do not log cursor bodies or secrets. An application rollback never resets authority epochs, deletes debt, reverses business data/schema, broadens reader privileges or applies migrations automatically.

Stop rollback if capacity is blocked by unresolved orphan/role debt. Keep ingress closed and follow [recovery](recovery.md); losing availability is preferable to uncharged physical work. Record the incident, failed candidate, chosen rollback hash, routing observations, in-flight outcomes and independent final ownership. Reopening requires the corrected invariant and deployment-specific approval, not a successful health endpoint alone.
