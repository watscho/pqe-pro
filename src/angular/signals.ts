import { afterNextRender, DestroyRef, inject, signal } from "@angular/core";
import type { QueryStore } from "../browser/store.ts";
import type { Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";

function connectStore<I, B extends Entity, S extends Schemas>(
  store: QueryStore<I, B, S>,
  owned: boolean,
) {
  const destroyRef = inject(DestroyRef);
  const snapshot = signal(store.getSnapshot());

  afterNextRender({
    read() {
      if (owned) {
        destroyRef.onDestroy(store.retainOwner());
      }
      const update = () => snapshot.set(store.getSnapshot());
      destroyRef.onDestroy(store.subscribe(update));
      update();
    },
  });

  return snapshot.asReadonly();
}

/** Subscribe while the Angular view is mounted. The caller retains ownership of the store. */
export function injectQuerySignal<I, B extends Entity, S extends Schemas>(
  store: QueryStore<I, B, S>,
) {
  return connectStore(store, false);
}

/** Create one store per caller. Server rendering uses the seed before any ownership is retained. */
export function injectOwnedQuery<I, B extends Entity, S extends Schemas>(
  create: () => QueryStore<I, B, S>,
) {
  const store = create();
  return { store, snapshot: connectStore(store, true) };
}
