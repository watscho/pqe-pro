/** A negative transaction acknowledgement cannot create remote business debt. */
export class ProviderStoreError extends Error {
  readonly disposition: "not_started" | "uncertain";
  constructor(disposition: ProviderStoreError["disposition"], options?: ErrorOptions) {
    super("PROVIDER_STORE_REJECTED", options);
    this.disposition = disposition;
  }
}
