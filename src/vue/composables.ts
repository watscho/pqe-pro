import { onBeforeUnmount, onMounted, shallowReadonly, shallowRef } from "vue";
import type { QueryStore } from "../browser/store.ts";
import type { Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";

/** Subscribes in component setup. The caller owns the store and its runs. */
export function useQueryStore<I, B extends Entity, S extends Schemas>(store: QueryStore<I, B, S>) {
  const snapshot = shallowRef(store.getSnapshot());
  let unsubscribe: (() => void) | undefined;

  onMounted(() => {
    const update = () => {
      snapshot.value = store.getSnapshot();
    };
    unsubscribe = store.subscribe(update);
    // Pick up a change made between setup and the first mounted subscription.
    update();
  });
  onBeforeUnmount(() => unsubscribe?.());

  return shallowReadonly(snapshot);
}

/** Creates one store per component. Mounting a hydrated snapshot does not fetch again. */
export function useOwnedQuery<I, B extends Entity, S extends Schemas>(
  create: () => QueryStore<I, B, S>,
) {
  const store = create();
  const snapshot = useQueryStore(store);
  let release: (() => void) | undefined;
  onMounted(() => {
    release = store.retainOwner();
  });
  onBeforeUnmount(() => release?.());
  return { store, snapshot };
}
