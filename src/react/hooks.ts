import { useEffect, useState, useSyncExternalStore } from "react";
import type { Entity } from "../execution/domain/query-model.ts";
import type { Schemas } from "../execution/application/generic-contracts.ts";
import type { QueryStore } from "../browser/store.ts";
/** Subscription only: the caller retains run/cancel/dispose ownership. */
export function useQueryStore<I, B extends Entity, S extends Schemas>(store: QueryStore<I, B, S>) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
}
/** The factory is pure; ownership begins in the effect. Completed SSR snapshots never refetch automatically. */
export function useOwnedQuery<I, B extends Entity, S extends Schemas>(
  create: () => QueryStore<I, B, S>,
) {
  const [store] = useState(create);
  useEffect(() => store.retainOwner(), [store]);
  return { store, snapshot: useQueryStore(store) };
}
