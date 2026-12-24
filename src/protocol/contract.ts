import {
  limitsSchema,
  identifier,
  groupIdentifier,
  referenceLimits,
  validatePublicationBudget,
  type Schema,
  type Entity,
  type QueryLimits,
} from "../execution/domain/query-model.ts";
import { limitsForMode, type QueryMode } from "../execution/domain/query-modes.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
interface ContractFields<I, B extends Entity, S extends Schemas> {
  readonly id: string;
  readonly input: Schema<I>;
  readonly base: Schema<B>;
  readonly groups: S;
}
/**
 * With a mode, `limits` replaces single limits and the byte budgets follow from the rest. Without
 * one it states every limit and defaults to `referenceLimits`.
 */
export type ContractOptions<I, B extends Entity, S extends Schemas> = ContractFields<I, B, S> &
  (
    | { readonly mode?: undefined; readonly limits?: QueryLimits }
    | { readonly mode: QueryMode; readonly limits?: Readonly<Partial<QueryLimits>> }
  );
export function defineContract<I, B extends Entity, S extends Schemas>(
  options: ContractOptions<I, B, S>,
): PublicContract<I, B, S> {
  identifier.parse(options.id);
  const names = Object.keys(options.groups);
  names.forEach((name) => groupIdentifier.parse(name));
  const { mode } = options;
  const limits = Object.freeze(
    mode === undefined
      ? limitsSchema.parse(options.limits ?? referenceLimits)
      : limitsForMode(mode, names.length, options.limits),
  );
  if (names.length > limits.maxGroups) {
    throw new Error("TOO_MANY_GROUPS");
  }
  validatePublicationBudget(limits, names.length);
  return Object.freeze({
    id: options.id,
    input: options.input,
    base: options.base,
    groups: Object.freeze({ ...options.groups }),
    limits,
    ...(mode === undefined ? {} : { mode }),
  });
}
