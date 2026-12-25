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
  /** How long the browser store lets an input rest before it sends it, unless a run says otherwise. */
  readonly restMs: number;
}
const rowShape = { maxBaseItemBytes: 1024, maxGroupValueBytes: 768 };
/** Two groups always run, and two more while their source has a free place. */
const rowPolicy = Object.freeze({ ...referencePolicy, extraGroups: 2 });
const cardShape = Object.freeze({
  maxPageSize: 1,
  maxBaseItemBytes: 8192,
  maxGroupValueBytes: 24576,
});
export type QueryMode = "page" | "card" | "enrich" | "search" | "patient";
export const queryModes: Readonly<Record<QueryMode, QueryModeDefinition>> = Object.freeze({
  /** A list with slow details. */
  page: Object.freeze({
    shape: Object.freeze({ maxPageSize: 18, ...rowShape }),
    policy: rowPolicy,
    restMs: 0,
  }),
  /** One entity with widgets from several systems. */
  card: Object.freeze({
    shape: cardShape,
    policy: Object.freeze({ ...referencePolicy, maxConcurrentGroups: 4 }),
    restMs: 0,
  }),
  /** Details for IDs that the caller already has. */
  enrich: Object.freeze({
    shape: Object.freeze({ maxPageSize: 50, ...rowShape }),
    policy: rowPolicy,
    restMs: 0,
  }),
  /** Suggestions or a filter that follows typing. Longer than the usual pause between two keys. */
  search: Object.freeze({
    shape: Object.freeze({ maxPageSize: 10, ...rowShape }),
    policy: rowPolicy,
    restMs: 300,
  }),
  /** A card with a widget that takes seconds, such as an AI summary. The page stays fast. */
  patient: Object.freeze({
    shape: cardShape,
    policy: Object.freeze({
      ...referencePolicy,
      maxConcurrentGroups: 4,
      maxDurationMs: 20_000,
    }),
    restMs: 0,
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

/** The rest of the mode, or none without one. */
export function restForMode(mode: QueryMode | undefined): number {
  return mode === undefined ? 0 : definitionOf(mode).restMs;
}

/**
 * The policy of the mode, or the reference policy without one; `changes` win. A host that sets
 * `maxConcurrentGroups` gets exactly that number, unless it sets `extraGroups` as well.
 */
export function policyForMode(
  mode: QueryMode | undefined,
  changes: Readonly<Partial<ExecutionPolicy>> = {},
): ExecutionPolicy {
  const policy = mode === undefined ? referencePolicy : definitionOf(mode).policy;
  const exact = changes.maxConcurrentGroups === undefined ? {} : { extraGroups: 0 };
  return policySchema.parse({ ...policy, ...exact, ...changes });
}
