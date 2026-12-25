import { streamedTogether, type ExecutionPolicy, type QueryLimits } from "../domain/query-model.ts";
import type { QueryMode } from "../domain/query-modes.ts";
import type { RuntimeQuery } from "./generic-contracts.ts";
import type { GenericQueryEngine } from "./generic-engine.ts";

export interface QueryExplanation {
  readonly query: string;
  readonly mode: QueryMode | null;
  readonly limits: Readonly<QueryLimits>;
  readonly policy: Readonly<ExecutionPolicy>;
  readonly root: NonNullable<RuntimeQuery["root"]> | null;
  readonly groups: RuntimeQuery["groups"];
  /** How many groups of the largest page can always run at once; null for a query without a root. */
  readonly streamedTogether: number | null;
  /** How many requests for the largest page with all groups fit in memory at once. */
  readonly requestsInMemory: number;
}

/** The effective settings of every query. Plain data without secrets, safe to log. */
export function explainQueries(engine: GenericQueryEngine): readonly QueryExplanation[] {
  return Object.freeze(
    engine.options.registry.values().map((query) => {
      const { limits, mode } = query.contract;
      const names = Object.keys(query.groups);
      const plan = engine.memoryPlan({
        query: query.id,
        pageSize: limits.maxPageSize,
        defer: names,
      });
      return Object.freeze({
        query: query.id,
        mode: mode ?? null,
        limits,
        policy: query.policy,
        root: query.root ?? null,
        groups: query.groups,
        streamedTogether: query.root ? streamedTogether(limits, query.policy, names.length) : null,
        requestsInMemory: plan.maxExecutions,
      });
    }),
  );
}
