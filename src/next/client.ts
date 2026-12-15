import { createContext, createElement, useContext, type ReactNode } from "react";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import type { Entity } from "../execution/domain/query-model.ts";
import { createPqeClient } from "../browser/client.ts";
import { useOwnedQuery } from "../react/hooks.ts";
import type { NextQuerySeed } from "./server.ts";

export interface NextQueryBoundaryProps {
  readonly seed: NextQuerySeed;
  readonly endpoint: string;
  readonly clientBudgetMs: number;
  /** Keep the completed page available during explicit refreshes within this boundary. */
  readonly previousData?: boolean;
  readonly children?: ReactNode;
}

const context = createContext<Required<Omit<NextQueryBoundaryProps, "children">> | null>(null);

/** A new server request remounts its owners, disposing active reads from the prior page. */
export function NextQueryBoundary({
  seed,
  endpoint,
  clientBudgetMs,
  previousData = false,
  children,
}: NextQueryBoundaryProps) {
  if (!seed.snapshot.initial || seed.snapshot.phase !== "complete") {
    throw new Error("INVALID_NEXT_SNAPSHOT");
  }
  if (!/^\/(?!\/)[A-Za-z0-9/_-]+$/u.test(endpoint) || endpoint.length > 2048) {
    throw new Error("INVALID_QUERY_ENDPOINT");
  }
  const key = JSON.stringify([
    seed.snapshot.initial.requestId,
    seed.snapshot.initial.query,
    endpoint,
    clientBudgetMs,
    previousData,
  ]);
  return createElement(
    context.Provider,
    { key, value: { seed, endpoint, clientBudgetMs, previousData } },
    children,
  );
}

export function useNextQuery<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
) {
  const props = useContext(context);
  if (!props) {
    throw new Error("MISSING_NEXT_QUERY_BOUNDARY");
  }
  const { seed, endpoint, clientBudgetMs, previousData } = props;
  if (seed.snapshot.initial?.query !== contract.id) {
    throw new Error("INVALID_NEXT_CONTRACT");
  }
  return useOwnedQuery(() => {
    const groups = seed.groups.map((name) => {
      if (!Object.hasOwn(contract.groups, name)) {
        throw new Error("INVALID_REQUESTED_GROUPS");
      }
      return name as Extract<keyof S, string>;
    });
    return createPqeClient({ endpoint, format: "ndjson" }).createStore({
      contract,
      groups,
      clientBudgetMs,
      previousData,
      initialSnapshot: seed.snapshot,
    });
  });
}
