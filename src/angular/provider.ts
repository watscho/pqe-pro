import { inject, InjectionToken, type ValueProvider } from "@angular/core";
import type { PqeClient } from "../browser/client.ts";

const clientToken = new InjectionToken<PqeClient>("PQE client");

export function providePqeClient(client: PqeClient): ValueProvider {
  return { provide: clientToken, useValue: client };
}

export function injectPqeClient(): PqeClient {
  const client = inject(clientToken, { optional: true });
  if (client === null) {
    throw new Error("MISSING_PQE_PROVIDER");
  }
  return client;
}
