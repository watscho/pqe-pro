import { createContext, createElement, useContext, type ReactNode } from "react";
import type { PqeClient } from "../browser/client.ts";

const clientContext = createContext<PqeClient | null>(null);

export interface PqeProviderProps {
  readonly client: PqeClient;
  readonly children?: ReactNode;
}

export function PqeProvider({ client, children }: PqeProviderProps) {
  return createElement(clientContext.Provider, { value: client }, children);
}

export function usePqeClient(): PqeClient {
  const client = useContext(clientContext);
  if (!client) {
    throw new Error("MISSING_PQE_PROVIDER");
  }
  return client;
}
