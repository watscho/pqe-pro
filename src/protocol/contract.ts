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
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
export function defineContract<I, B extends Entity, S extends Schemas>(options: {
  readonly id: string;
  readonly input: Schema<I>;
  readonly base: Schema<B>;
  readonly groups: S;
  readonly limits?: QueryLimits;
}): PublicContract<I, B, S> {
  identifier.parse(options.id);
  const names = Object.keys(options.groups);
  names.forEach((name) => groupIdentifier.parse(name));
  const limits = Object.freeze(limitsSchema.parse(options.limits ?? referenceLimits));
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
  });
}
