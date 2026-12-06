import type { Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { fetchTransport, type FetchTransportOptions } from "./fetch-transport.ts";
import { createQueryStore, type QueryStore, type StoreOptions } from "./store.ts";

export interface PqeClient {
  createStore<I, B extends Entity, S extends Schemas>(
    query: Omit<StoreOptions<I, B, S>, "transport">,
  ): QueryStore<I, B, S>;
}

/** Shares fetch configuration. Each call to createStore owns a separate query store. */
export function createPqeClient(options: FetchTransportOptions): PqeClient {
  const transportOptions = Object.freeze({ ...options });
  return Object.freeze({
    createStore<I, B extends Entity, S extends Schemas>(
      query: Omit<StoreOptions<I, B, S>, "transport">,
    ): QueryStore<I, B, S> {
      return createQueryStore({
        ...query,
        transport: fetchTransport(query.contract, transportOptions),
      });
    },
  });
}
