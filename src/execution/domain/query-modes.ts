import {
  initialByteBudget,
  limitsSchema,
  patchByteBudget,
  policySchema,
  referenceLimits,
  referencePolicy,
  type ExecutionPolicy,
  type QueryLimits,
} from "./query-model.ts";

/** What a mode states about a screen. Every other limit follows from it or keeps its reference value. */
export type QueryShape = Pick<
  QueryLimits,
  "maxPageSize" | "maxBaseItemBytes" | "maxGroupValueBytes"
>;
export interface QueryModeDefinition {
  readonly shape: Readonly<QueryShape>;
  readonly policy: Readonly<ExecutionPolicy>;
}
const rowShape = { maxBaseItemBytes: 1024, maxGroupValueBytes: 768 };
export type QueryMode = "page" | "card" | "enrich";
export const queryModes: Readonly<Record<QueryMode, QueryModeDefinition>> = Object.freeze({
  /** A list with slow details. */
  page: Object.freeze({
    shape: Object.freeze({ maxPageSize: 18, ...rowShape }),
    policy: referencePolicy,
  }),
  /** One entity with widgets from several systems. */
  card: Object.freeze({
    shape: Object.freeze({ maxPageSize: 1, maxBaseItemBytes: 8192, maxGroupValueBytes: 24576 }),
    policy: Object.freeze({ ...referencePolicy, maxConcurrentGroups: 4 }),
  }),
  /** Details for IDs that the caller already has. */
  enrich: Object.freeze({
    shape: Object.freeze({ maxPageSize: 50, ...rowShape }),
    policy: referencePolicy,
  }),
});

function definitionOf(mode: QueryMode): QueryModeDefinition {
  if (!Object.hasOwn(queryModes, mode)) {
    throw new Error("UNKNOWN_QUERY_MODE");
  }
  return queryModes[mode];
}

/** The smallest byte budgets that hold the largest page with all its groups; `changes` win. */
export function limitsForMode(
  mode: QueryMode,
  groupCount: number,
  changes: Readonly<Partial<QueryLimits>> = {},
): QueryLimits {
  const shape = {
    ...referenceLimits,
    maxGroups: groupCount,
    ...definitionOf(mode).shape,
    ...changes,
  };
  const reserve = shape.terminalReserveBytes;
  const initial = initialByteBudget(shape);
  const patch = groupCount ? patchByteBudget(shape, shape.maxPageSize) : 0;
  const publication = initial + groupCount * patch;
  // The schema also bounds a group value and the reserve by the event, even without any group.
  const maxEventBytes = Math.max(initial, patch, reserve + 1, shape.maxGroupValueBytes);
  // More than the whole answer never waits in the buffer, and the reference value is its ceiling.
  const maxBufferedBytes = Math.min(
    referenceLimits.maxBufferedBytes,
    Math.max(maxEventBytes, publication) + reserve,
  );

  return limitsSchema.parse({
    ...shape,
    maxEventBytes,
    maxBufferedBytes,
    maxResponseBytes: Math.max(maxBufferedBytes, publication + reserve),
    maxMaterializedBytes: publication + shape.maxAuthorizedContextBytes,
    ...changes,
  });
}

/** The policy of the mode, or the reference policy without one; `changes` win. */
export function policyForMode(
  mode: QueryMode | undefined,
  changes: Readonly<Partial<ExecutionPolicy>> = {},
): ExecutionPolicy {
  const policy = mode === undefined ? referencePolicy : definitionOf(mode).policy;
  return policySchema.parse({ ...policy, ...changes });
}
