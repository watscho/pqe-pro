import type { CallContext, SourceAdapter } from "../../execution/application/generic-contracts.ts";

/** Trusted host containment applies only to optional business grants; cleanup and required work remain eligible. */
export function optionalSourcePolicy(
  adapter: SourceAdapter,
  optionalGroupsEnabled: () => boolean,
  optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]> = adapter.optionalAdmission ??
    "queue",
): SourceAdapter {
  return Object.freeze({
    id: adapter.id,
    kind: adapter.kind,
    capacity: adapter.capacity,
    rootReserve: adapter.rootReserve,
    maxQueuedTasks: adapter.maxQueuedTasks,
    ...(adapter.preparationCapacity === undefined
      ? {}
      : { preparationCapacity: adapter.preparationCapacity }),
    ...(adapter.tenantCapacity === undefined ? {} : { tenantCapacity: adapter.tenantCapacity }),
    optionalAdmission,
    ...(adapter.failureScope === undefined ? {} : { failureScope: adapter.failureScope }),
    maxBatchSize: adapter.maxBatchSize,
    maxDurationMs: adapter.maxDurationMs,
    capacityScope: adapter.capacityScope,
    ...(adapter.remoteSettlement
      ? { remoteSettlement: Object.freeze({ ...adapter.remoteSettlement }) }
      : {}),
    ...(adapter.breaker ? { breaker: Object.freeze({ ...adapter.breaker }) } : {}),
    ...(adapter.intentIdentity ? { intentIdentity: adapter.intentIdentity.bind(adapter) } : {}),
    ...(adapter.healthy ? { healthy: adapter.healthy.bind(adapter) } : {}),
    ...(adapter.reserve ? { reserve: adapter.reserve.bind(adapter) } : {}),
    featureEnabled: (kind: CallContext["kind"]) =>
      (adapter.featureEnabled?.(kind) ?? true) && (kind !== "group" || optionalGroupsEnabled()),
    start: adapter.start.bind(adapter),
  });
}
